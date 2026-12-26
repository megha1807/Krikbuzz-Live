import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import type { WsServerMessage } from "@krikbuzz/shared";
import { AppDatabase } from "./db.js";
import { MatchWsHub, type PubSubAdapter } from "./wsHub.js";

class InMemoryClusterBus {
  private readonly emitter = new EventEmitter();

  createAdapter(): PubSubAdapter {
    return {
      publish: (matchId, message) => {
        const encoded = JSON.stringify({ matchId, message });
        this.emitter.emit("msg", encoded);
      },
      subscribe: (handler) => {
        this.emitter.on("msg", (raw: string) => {
          const parsed = JSON.parse(raw) as { matchId: string; message: WsServerMessage };
          handler(parsed.matchId, parsed.message);
        });
      },
    };
  }
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, () => {
      const addr = server.address();
      assert(addr && typeof addr === "object");
      resolve(addr.port);
    });
  });
}

describe("Multi-instance PubSubAdapter fan-out (G1)", () => {
  it("delivers ball, chat, and prediction_update from instance 1 to client on instance 2", async () => {
    const bus = new InMemoryClusterBus();

    const db1 = new AppDatabase(":memory:");
    db1.seedDefaults("admin@example.invalid", "testpass123");
    const srv1 = http.createServer();
    const hub1 = new MatchWsHub(srv1, db1, bus.createAdapter());
    await listen(srv1);

    const db2 = new AppDatabase(":memory:");
    db2.seedDefaults("admin@example.invalid", "testpass123");
    const srv2 = http.createServer();
    const hub2 = new MatchWsHub(srv2, db2, bus.createAdapter());
    const port2 = await listen(srv2);

    const received: WsServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws?matchId=demo`);

    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        received.push(msg);
        if (msg.type === "replay_complete") resolve();
      });
    });

    const waitForTypes = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for pub/sub fan-out")), 3000);
      ws.on("message", () => {
        const types = new Set(received.map((m) => m.type));
        if (types.has("ball") && types.has("chat") && types.has("prediction_update")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    // Publish all three event types on instance 1
    hub1.broadcast("demo", {
      type: "ball",
      seq: 1,
      ball: {
        matchId: "demo",
        seq: 1,
        gameNo: 1,
        innings: 1,
        over: 0,
        ball: 1,
        batter: "V. Kohli",
        nonStriker: "R. Sharma",
        bowler: "M. Starc",
        battingTeam: "India",
        bowlingTeam: "Australia",
        runsBat: 4,
        extras: 0,
        extraType: "none",
        wicket: false,
        totalRuns: 4,
        isLegal: true,
        timestamp: new Date().toISOString(),
      },
      scorecard: {
        matchId: "demo",
        gameNo: 1,
        currentInnings: 1,
        battingTeam: "India",
        bowlingTeam: "Australia",
        runs: 4,
        wickets: 0,
        legalBalls: 1,
        overs: "0.1",
        runRate: 24,
        currentOver: 0,
        currentOverBalls: [],
        recentBalls: [],
      },
    });

    hub1.broadcast("demo", {
      type: "chat",
      message: {
        id: "c1",
        matchId: "demo",
        userId: "u1",
        userName: "FanOne",
        role: "fan",
        text: "What a cover drive!",
        createdAt: new Date().toISOString(),
      },
    });

    hub1.broadcast("demo", {
      type: "prediction_update",
      matchId: "demo",
      gameNo: 1,
      innings: 1,
      over: 0,
      leaderboard: [
        {
          rank: 1,
          userId: "u1",
          userName: "FanOne",
          points: 10,
          predictions: 1,
          exactHits: 1,
          adjacentHits: 0,
        },
      ],
    });

    await waitForTypes;
    const types = new Set(received.map((m) => m.type));
    assert(types.has("ball"));
    assert(types.has("chat"));
    assert(types.has("prediction_update"));

    ws.close();
    hub1.close();
    hub2.close();
    await new Promise<void>((r) => srv1.close(() => r()));
    await new Promise<void>((r) => srv2.close(() => r()));
    db1.close();
    db2.close();
  });
});
