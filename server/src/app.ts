import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { computeScorecard, isValidBucket } from "@krikbuzz/shared";
import type { AppDatabase } from "./db.js";
import type { MatchWsHub } from "./wsHub.js";
import type { BallSimulator } from "./simulator.js";
import { requireAdmin, requireAuth, signAuthToken } from "./auth.js";
import { SlidingWindowRateLimiter } from "./rateLimit.js";
import { askTheMatch, moderateChatMessage } from "./ai.js";
import { env } from "./env.js";

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6, "Password must be at least 6 characters"),
  name: z.string().trim().min(1, "Name is required").max(60),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const predictionSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(0),
  bucket: z.string().refine(isValidBucket, {
    message: "bucket must be one of '0-5', '6-10', or '11+'",
  }),
});

const chatSchema = z.object({
  text: z.string().trim().min(1, "Message cannot be empty").max(400),
});

const askSchema = z.object({
  question: z.string().trim().min(1, "Question cannot be empty").max(300),
});

export interface AppDependencies {
  db: AppDatabase;
  wsHub: MatchWsHub;
  simulator: BallSimulator;
}

export function createApp({ db, wsHub, simulator }: AppDependencies): express.Express {
  const app = express();
  const chatLimiter = new SlidingWindowRateLimiter(5, 10_000);

  app.use(
    cors({
      origin: env.corsOrigin === "*" ? true : env.corsOrigin.split(","),
      credentials: true,
    })
  );
  app.use(express.json({ limit: "256kb" }));

  // ---- Health ----
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      wsClients: wsHub.getClientCount(),
      timestamp: new Date().toISOString(),
    });
  });

  // ---- Auth ----
  app.post("/api/auth/signup", (req, res) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
      return;
    }

    const { email, password, name } = parsed.data;
    if (db.getUserByEmail(email)) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    // Role is always 'fan' on public signup (never trust client-sent role).
    const user = db.createUser({ email, name, passwordHash, role: "fan" });
    const token = signAuthToken(user);
    res.status(201).json({ token, user });
  });

  app.post("/api/auth/login", (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Email and password are required" });
      return;
    }

    const stored = db.getUserByEmail(parsed.data.email);
    if (!stored || !bcrypt.compareSync(parsed.data.password, stored.passwordHash)) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    const { passwordHash: _ignored, ...user } = stored;
    const token = signAuthToken(user);
    res.json({ token, user });
  });

  app.get("/api/auth/me", requireAuth, (req, res) => {
    const user = db.getUserById(req.user!.sub);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    res.json({ user });
  });

  // ---- Matches & Balls ----
  app.get("/api/matches", (_req, res) => {
    const matches = db.listMatches();
    res.json({ matches });
  });

  app.get("/api/matches/:id", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const gameBalls = db.getGameBalls(match.id, match.currentGameNo);
    const scorecard = computeScorecard(match.id, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo: match.currentGameNo,
    });
    res.json({ match, scorecard });
  });

  app.get("/api/matches/:id/balls", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const sinceParam = req.query.since;
    const since =
      typeof sinceParam === "string" && sinceParam.trim() !== ""
        ? Math.max(0, Number.parseInt(sinceParam, 10) || 0)
        : 0;
    const limit = Math.min(
      1000,
      Math.max(1, Number.parseInt(String(req.query.limit ?? "500"), 10) || 500)
    );
    const balls = db.getBallsSince(match.id, since, limit);
    res.json({ balls, latestSeq: db.getLatestSeq(match.id) });
  });

  app.get("/api/matches/:id/scorecard", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const gameBalls = db.getGameBalls(match.id, match.currentGameNo);
    const scorecard = computeScorecard(match.id, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo: match.currentGameNo,
    });
    res.json({ scorecard });
  });

  // ---- Predictions & Leaderboard ----
  app.get("/api/matches/:id/predictions", requireAuth, (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const predictions = db.getUserPredictions(match.id, req.user!.sub);
    const gameBalls = db.getGameBalls(match.id, match.currentGameNo);
    const scorecard = computeScorecard(match.id, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo: match.currentGameNo,
    });

    const openInnings =
      scorecard.currentInnings === 1 && scorecard.innings1?.completed
        ? (2 as const)
        : scorecard.currentInnings;
    const innBalls = gameBalls.filter((b) => b.innings === openInnings);
    const startedOvers = new Set(innBalls.map((b) => b.over));
    const nextOver =
      innBalls.length === 0
        ? 0
        : Math.max(...Array.from(startedOvers)) + 1;
    const canPredict = nextOver < match.oversPerInnings;

    res.json({
      predictions,
      currentGameNo: match.currentGameNo,
      openTarget: canPredict ? { innings: openInnings, over: nextOver } : null,
    });
  });

  app.post("/api/matches/:id/predictions", requireAuth, (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const parsed = predictionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid prediction" });
      return;
    }

    const { innings, over, bucket } = parsed.data;
    if (over >= match.oversPerInnings) {
      res.status(400).json({
        error: `Over must be between 0 and ${match.oversPerInnings - 1} for this match`,
      });
      return;
    }

    // Enforce lock: predictions are rejected once the target over has started.
    const gameBalls = db.getGameBalls(match.id, match.currentGameNo);
    const alreadyStarted = gameBalls.some(
      (b) => b.innings === innings && b.over >= over
    );
    const alreadyPastInnings = innings < match.currentInnings;
    if (alreadyStarted || alreadyPastInnings) {
      res.status(409).json({
        error: `Predictions are locked for innings ${innings}, over ${over + 1} because it has already started.`,
      });
      return;
    }

    try {
      const prediction = db.createPrediction({
        matchId: match.id,
        gameNo: match.currentGameNo,
        innings,
        over,
        userId: req.user!.sub,
        userName: req.user!.name,
        bucket,
      });
      res.status(201).json({ prediction });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("UNIQUE")) {
        res.status(409).json({
          error: "You have already submitted a prediction for this over.",
        });
        return;
      }
      throw err;
    }
  });

  app.get("/api/matches/:id/leaderboard", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const leaderboard = db.getLeaderboard(match.id);
    res.json({ leaderboard });
  });

  // ---- Chat (rate limit 5/10s + AI moderation returning HTTP 422) ----
  app.get("/api/matches/:id/chat", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const messages = db.getRecentChat(match.id, 60);
    res.json({ messages });
  });

  app.post("/api/matches/:id/chat", requireAuth, async (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid message" });
      return;
    }

    const rate = chatLimiter.check(`${match.id}:${req.user!.sub}`);
    if (!rate.allowed) {
      res.status(429).json({
        error: "Rate limit exceeded: max 5 messages per 10 seconds.",
        retryAfterMs: rate.retryAfterMs,
      });
      return;
    }

    const moderation = await moderateChatMessage(parsed.data.text);
    if (!moderation.allowed) {
      res.status(422).json({
        error: moderation.reason ?? "Message blocked by moderation.",
      });
      return;
    }

    const message = db.insertChatMessage({
      matchId: match.id,
      userId: req.user!.sub,
      userName: req.user!.name,
      role: req.user!.role,
      text: parsed.data.text,
    });

    wsHub.broadcast(match.id, { type: "chat", message });
    res.status(201).json({ message });
  });

  // ---- Ask the Match (grounded AI Q&A) ----
  app.post("/api/matches/:id/ask", async (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid question" });
      return;
    }

    const gameBalls = db.getGameBalls(match.id, match.currentGameNo);
    const scorecard = computeScorecard(match.id, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo: match.currentGameNo,
    });

    const result = await askTheMatch(parsed.data.question, scorecard, gameBalls);
    res.json(result);
  });

  // ---- AI Innings Summaries (G2) ----
  app.get("/api/matches/:id/summaries", (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const summaries = db.getInningsSummaries(match.id, match.currentGameNo);
    res.json({ summaries });
  });

  // ---- Admin simulate endpoint ----
  app.post("/api/matches/:id/simulate", requireAdmin, (req, res) => {
    const match = db.getMatch(String(req.params.id));
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const ball = simulator.step(match.id);
    const gameBalls = db.getGameBalls(match.id, ball.gameNo);
    const scorecard = computeScorecard(match.id, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo: ball.gameNo,
    });
    res.status(201).json({ ball, scorecard });
  });

  // Serve built web app in production (single-service deploy e.g. Railway)
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir = path.resolve(__dirname, "../../web/dist");
  if (fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/ws")) {
        next();
        return;
      }
      res.sendFile(path.join(webDistDir, "index.html"));
    });
  }

  // Fallback error handler
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      console.error("[server] unhandled error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  );

  return app;
}
