import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { WebSocket } from "ws";
import { AppDatabase } from "./db.js";
import { MatchWsHub } from "./wsHub.js";
import { BallSimulator } from "./simulator.js";
import { createApp } from "./app.js";
import type { WsServerMessage } from "@krikbuzz/shared";

import { env } from "./env.js";

const TEST_ADMIN_EMAIL = "test-admin@example.invalid";
const TEST_ADMIN_PASSWORD = crypto.randomUUID();

let server: http.Server;
let db: AppDatabase;
let wsHub: MatchWsHub;
let simulator: BallSimulator;
let baseUrl: string;
let wsUrl: string;

before(async () => {
  env.jwtSecret = crypto.randomUUID() + crypto.randomUUID();
  db = new AppDatabase(":memory:");
  db.seedDefaults(TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  server = http.createServer();
  wsHub = new MatchWsHub(server, db);
  simulator = new BallSimulator(db, wsHub);
  const app = createApp({ db, wsHub, simulator });
  server.on("request", app);

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
});

after(async () => {
  simulator.stopAll();
  wsHub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

async function jsonReq(path: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

describe("Krikbuzz Live contract tests", () => {
  let fanToken = "";
  let adminToken = "";

  it("GET /api/health returns ok", async () => {
    const { status, body } = await jsonReq("/api/health");
    assert.equal(status, 200);
    assert.equal(body.status, "ok");
  });

  it("signup and login work and enforce fan/admin roles", async () => {
    const signup = await jsonReq("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({
        email: "fan1@example.com",
        password: "password123",
        name: "Aarav",
        role: "admin", // should be ignored by server
      }),
    });
    assert.equal(signup.status, 201);
    assert.equal(signup.body.user.role, "fan");
    fanToken = signup.body.token;

    const adminLogin = await jsonReq("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: TEST_ADMIN_EMAIL,
        password: TEST_ADMIN_PASSWORD,
      }),
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.body.user.role, "admin");
    adminToken = adminLogin.body.token;

    const unauthSim = await jsonReq("/api/matches/demo/simulate", { method: "POST" });
    assert.equal(unauthSim.status, 401);

    const fanSim = await jsonReq("/api/matches/demo/simulate", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(fanSim.status, 403);
  });

  it("predictions lock, prevent duplicates, and score on over completion", async () => {
    // Predict over 0 before any ball is bowled
    const pred1 = await jsonReq("/api/matches/demo/predictions", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: "6-10" }),
    });
    assert.equal(pred1.status, 201);

    // Duplicate prediction rejected
    const dup = await jsonReq("/api/matches/demo/predictions", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: "0-5" }),
    });
    assert.equal(dup.status, 409);

    // Admin simulates 1st ball → over 0 is now locked
    const sim1 = await jsonReq("/api/matches/demo/simulate", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(sim1.status, 201);
    assert.equal(sim1.body.ball.seq, 1);

    // Another user cannot predict over 0 after it started
    const fan2 = await jsonReq("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({
        email: "fan2@example.com",
        password: "password123",
        name: "Diya",
      }),
    });
    const locked = await jsonReq("/api/matches/demo/predictions", {
      method: "POST",
      headers: { Authorization: `Bearer ${fan2.body.token}` },
      body: JSON.stringify({ innings: 1, over: 0, bucket: "0-5" }),
    });
    assert.equal(locked.status, 409);

    // Simulate until at least over 0 completes
    for (let i = 0; i < 12; i++) {
      const lb = await jsonReq("/api/matches/demo/leaderboard");
      if (lb.body.leaderboard.length > 0) break;
      await jsonReq("/api/matches/demo/simulate", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
    }
    const lb = await jsonReq("/api/matches/demo/leaderboard");
    assert.equal(lb.status, 200);
    assert.equal(lb.body.leaderboard[0].userName, "Aarav");
  });

  it("GET /api/matches/:id/balls?since=<seq> replays missed balls in order", async () => {
    const res = await jsonReq("/api/matches/demo/balls?since=1");
    assert.equal(res.status, 200);
    assert(res.body.balls.length > 0);
    assert(res.body.balls[0].seq === 2);
    for (let i = 1; i < res.body.balls.length; i++) {
      assert(res.body.balls[i].seq > res.body.balls[i - 1].seq);
    }
  });

  it("WebSocket /ws replays missed balls in order before live balls", async () => {
    const receivedSeqs: number[] = [];
    const replayDone = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}?matchId=demo&since=1`);
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        if (msg.type === "ball") {
          receivedSeqs.push(msg.seq);
        }
        if (msg.type === "replay_complete") {
          ws.close();
          resolve();
        }
      });
    });

    await replayDone;
    assert(receivedSeqs.length > 0);
    assert.equal(receivedSeqs[0], 2);
    for (let i = 1; i < receivedSeqs.length; i++) {
      assert.equal(receivedSeqs[i], receivedSeqs[i - 1] + 1);
    }
  });

  it("chat moderates English and Hinglish abuse (422) and enforces rate limit (429)", async () => {
    const abuse = await jsonReq("/api/matches/demo/chat", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: "you are a total idiot" }),
    });
    assert.equal(abuse.status, 422);

    const hinglishAbuse = await jsonReq("/api/matches/demo/chat", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: "kya bakwas khel raha hai bewakoof" }),
    });
    assert.equal(hinglishAbuse.status, 422);

    // Rate limit counts all attempts synchronously BEFORE moderation
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await jsonReq("/api/matches/demo/chat", {
        method: "POST",
        headers: { Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ text: `Contract cheer ${i}` }),
      });
      statuses.push(r.status);
    }
    assert.deepEqual(statuses.slice(0, 3), [201, 201, 201]);
    assert.equal(statuses[3], 429);
  });

  it("chat burst rate limit blocks 6th simultaneous harmless message before moderation", async () => {
    const burstFan = await jsonReq("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({
        email: "burstfan@example.com",
        password: "password123",
        name: "BurstFan",
      }),
    });
    assert.equal(burstFan.status, 201);

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        jsonReq("/api/matches/demo/chat", {
          method: "POST",
          headers: { Authorization: `Bearer ${burstFan.body.token}` },
          body: JSON.stringify({ text: `Contract cheer ${i}` }),
        })
      )
    );
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  });

  it("ask the match answers grounded stats and refuses out-of-scope questions", async () => {
    const scorer = await jsonReq("/api/matches/demo/ask", {
      method: "POST",
      body: JSON.stringify({ question: "who is the top scorer?" }),
    });
    assert.equal(scorer.status, 200);
    assert.equal(scorer.body.grounded, true);
    assert.equal(scorer.body.intent, "top_scorer");
    assert(scorer.body.answer.length > 5);

    const weather = await jsonReq("/api/matches/demo/ask", {
      method: "POST",
      body: JSON.stringify({ question: "what is the weather forecast tomorrow?" }),
    });
    assert.equal(weather.status, 200);
    assert.equal(weather.body.intent, "out_of_scope");
    assert(weather.body.answer.toLowerCase().includes("can't answer"));
  });

  it("prediction scoring awards 10 (exact), 3 (adjacent), and 0 (miss) and ranks leaderboard", async () => {
    const testDb = new AppDatabase(":memory:");
    testDb.seedDefaults(TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);

    const exactUser = testDb.createUser({
      email: "exact@example.com",
      name: "ExactPick",
      passwordHash: "hash",
      role: "fan",
    });
    const adjUser = testDb.createUser({
      email: "adj@example.com",
      name: "AdjPick",
      passwordHash: "hash",
      role: "fan",
    });
    const missUser = testDb.createUser({
      email: "miss@example.com",
      name: "MissPick",
      passwordHash: "hash",
      role: "fan",
    });

    // All three predict for game 1, innings 1, over 0
    testDb.createPrediction({
      matchId: "demo",
      gameNo: 1,
      innings: 1,
      over: 0,
      userId: exactUser.id,
      userName: exactUser.name,
      bucket: "0-5",
    });
    testDb.createPrediction({
      matchId: "demo",
      gameNo: 1,
      innings: 1,
      over: 0,
      userId: adjUser.id,
      userName: adjUser.name,
      bucket: "6-10",
    });
    testDb.createPrediction({
      matchId: "demo",
      gameNo: 1,
      innings: 1,
      over: 0,
      userId: missUser.id,
      userName: missUser.name,
      bucket: "11+",
    });

    // Settle over with 4 actual runs -> bucket '0-5'
    const settled = testDb.settlePredictionsForOver("demo", 1, 1, 0, 4);
    assert.equal(settled, 3);

    const exactPred = testDb.getUserPredictions("demo", exactUser.id)[0];
    const adjPred = testDb.getUserPredictions("demo", adjUser.id)[0];
    const missPred = testDb.getUserPredictions("demo", missUser.id)[0];

    assert.equal(exactPred.settled, true);
    assert.equal(exactPred.actualBucket, "0-5");
    assert.equal(exactPred.points, 10);

    assert.equal(adjPred.settled, true);
    assert.equal(adjPred.actualBucket, "0-5");
    assert.equal(adjPred.points, 3);

    assert.equal(missPred.settled, true);
    assert.equal(missPred.actualBucket, "0-5");
    assert.equal(missPred.points, 0);

    const lb = testDb.getLeaderboard("demo");
    assert.equal(lb.length, 3);
    assert.equal(lb[0].userName, "ExactPick");
    assert.equal(lb[0].points, 10);
    assert.equal(lb[0].exactHits, 1);
    assert.equal(lb[0].rank, 1);

    assert.equal(lb[1].userName, "AdjPick");
    assert.equal(lb[1].points, 3);
    assert.equal(lb[1].adjacentHits, 1);
    assert.equal(lb[1].rank, 2);

    assert.equal(lb[2].userName, "MissPick");
    assert.equal(lb[2].points, 0);
    assert.equal(lb[2].exactHits, 0);
    assert.equal(lb[2].adjacentHits, 0);
    assert.equal(lb[2].rank, 3);

    // Settling again is idempotent (already settled rows skipped)
    assert.equal(testDb.settlePredictionsForOver("demo", 1, 1, 0, 12), 0);
    testDb.close();
  });

  it("ask the match handles reworded English, Hinglish, player_stats, ambiguity, unknown player, and predictions with Gemini off", async () => {
    const prevKey = env.geminiApiKey;
    env.geminiApiKey = "";
    try {
      const reworded = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "who's scoring the most?" }),
      });
      assert.equal(reworded.status, 200);
      assert.equal(reworded.body.intent, "top_scorer");
      assert.equal(reworded.body.grounded, true);

      const hinglishTop = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "sabse zyada run kisne banaye?" }),
      });
      assert.equal(hinglishTop.status, 200);
      assert.equal(hinglishTop.body.intent, "top_scorer");
      assert.equal(hinglishTop.body.grounded, true);

      const kohli = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "how many runs has Kohli made?" }),
      });
      assert.equal(kohli.status, 200);
      assert.equal(kohli.body.intent, "player_stats");
      assert.equal(kohli.body.grounded, true);

      const bumrah = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "Bumrah ne kitne wicket liye?" }),
      });
      assert.equal(bumrah.status, 200);
      assert.equal(bumrah.body.intent, "player_stats");
      assert.equal(bumrah.body.grounded, true);

      const unknown = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "how many runs has Tendulkar made?" }),
      });
      assert.equal(unknown.status, 200);
      assert.equal(unknown.body.intent, "player_stats");
      assert(unknown.body.answer.toLowerCase().includes("haven't batted"));

      const predPlayer = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "what will Kohli score?" }),
      });
      assert.equal(predPlayer.status, 200);
      assert.equal(predPlayer.body.intent, "out_of_scope");

      const predWin = await jsonReq("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: "who will win?" }),
      });
      assert.equal(predWin.status, 200);
      assert.equal(predWin.body.intent, "out_of_scope");
    } finally {
      env.geminiApiKey = prevKey;
    }
  });

  it("ask the match says no wickets have fallen to a bowler yet when all bowlers have 0 wickets", async () => {
    const prevKey = env.geminiApiKey;
    env.geminiApiKey = "";
    try {
      const { askTheMatch } = await import("./ai.js");
      const sc = {
        matchId: "demo",
        gameNo: 1,
        currentInnings: 1 as const,
        battingTeam: "India",
        bowlingTeam: "Australia",
        runs: 12,
        wickets: 0,
        legalBalls: 6,
        overs: "1.0",
        runRate: 12,
        currentOver: 1,
        currentOverBalls: [],
        recentBalls: [],
        innings1: {
          innings: 1 as const,
          battingTeam: "India",
          bowlingTeam: "Australia",
          runs: 12,
          wickets: 0,
          legalBalls: 6,
          overs: "1.0",
          runRate: 12,
          batters: [],
          bowlers: [
            {
              name: "M. Starc",
              legalBalls: 6,
              overs: "1.0",
              runsConceded: 12,
              wickets: 0,
              economy: 12,
            },
          ],
          extras: 0,
          fours: 1,
          sixes: 1,
          completed: false,
        },
      };
      const fakeBall = {
        matchId: "demo",
        seq: 1,
        gameNo: 1,
        innings: 1 as const,
        over: 0,
        ball: 1,
        batter: "V. Kohli",
        nonStriker: "R. Sharma",
        bowler: "M. Starc",
        battingTeam: "India",
        bowlingTeam: "Australia",
        runsBat: 4,
        extras: 0,
        extraType: "none" as const,
        wicket: false,
        totalRuns: 4,
        isLegal: true,
        timestamp: new Date().toISOString(),
      };
      const res = await askTheMatch("which bowler has the most wickets?", sc, [fakeBall]);
      assert.equal(res.intent, "top_bowler");
      assert.equal(res.grounded, true);
      assert.equal(res.answer, "No wickets have fallen to a bowler yet.");
    } finally {
      env.geminiApiKey = prevKey;
    }
  });

  it("innings summary uses grounded template with zero Gemini calls when idle", async () => {
    const prevKey = env.geminiApiKey;
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    env.geminiApiKey = "fake-key-for-idle-test";
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("Should not call fetch when hasViewers is false");
    }) as typeof fetch;

    try {
      const { generateInningsSummary } = await import("./ai.js");
      const summary = await generateInningsSummary(
        "demo",
        1,
        1,
        {
          innings: 1,
          battingTeam: "India",
          bowlingTeam: "Australia",
          runs: 48,
          wickets: 2,
          legalBalls: 30,
          overs: "5.0",
          runRate: 9.6,
          batters: [
            {
              name: "V. Kohli",
              runs: 28,
              balls: 14,
              fours: 3,
              sixes: 1,
              strikeRate: 200,
              out: false,
            },
          ],
          bowlers: [
            {
              name: "M. Starc",
              legalBalls: 12,
              overs: "2.0",
              runsConceded: 16,
              wickets: 1,
              economy: 8,
            },
          ],
          extras: 2,
          fours: 4,
          sixes: 2,
          completed: true,
        },
        { hasViewers: false }
      );
      assert.equal(fetchCalls, 0);
      assert.equal(summary.generatedBy, "template");
      assert.equal(summary.highlights.length, 3);
      assert(summary.highlights[0].includes("48/2"));
    } finally {
      globalThis.fetch = prevFetch;
      env.geminiApiKey = prevKey;
    }
  });
});
