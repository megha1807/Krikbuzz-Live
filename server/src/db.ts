import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import {
  scorePrediction,
  type BallEvent,
  type ChatMessage,
  type InningsAiSummary,
  type LeaderboardEntry,
  type MatchInfo,
  type PredictionBucket,
  type PredictionRecord,
  type PublicUser,
  type UserRole,
} from "@krikbuzz/shared";

export interface StoredUser extends PublicUser {
  passwordHash: string;
}

export class AppDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('fan', 'admin')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        team_a TEXT NOT NULL,
        team_b TEXT NOT NULL,
        short_a TEXT NOT NULL,
        short_b TEXT NOT NULL,
        format TEXT NOT NULL,
        venue TEXT NOT NULL,
        overs_per_innings INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('live', 'completed', 'upcoming')),
        current_seq INTEGER NOT NULL DEFAULT 0,
        current_game_no INTEGER NOT NULL DEFAULT 1,
        current_innings INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS balls (
        match_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        game_no INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        over_num INTEGER NOT NULL,
        ball_num INTEGER NOT NULL,
        batter TEXT NOT NULL,
        non_striker TEXT NOT NULL,
        bowler TEXT NOT NULL,
        batting_team TEXT NOT NULL,
        bowling_team TEXT NOT NULL,
        runs_bat INTEGER NOT NULL,
        extras INTEGER NOT NULL,
        extra_type TEXT NOT NULL,
        wicket INTEGER NOT NULL,
        wicket_type TEXT,
        dismissed_batter TEXT,
        total_runs INTEGER NOT NULL,
        is_legal INTEGER NOT NULL,
        commentary TEXT,
        timestamp TEXT NOT NULL,
        PRIMARY KEY (match_id, seq),
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_balls_match_game
        ON balls (match_id, game_no, seq);

      CREATE TABLE IF NOT EXISTS predictions (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        game_no INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        over_num INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        bucket TEXT NOT NULL CHECK(bucket IN ('0-5', '6-10', '11+')),
        actual_runs INTEGER,
        actual_bucket TEXT,
        points INTEGER,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (match_id, game_no, innings, over_num, user_id),
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_chat_match_time
        ON chat_messages (match_id, created_at);

      CREATE TABLE IF NOT EXISTS innings_summaries (
        match_id TEXT NOT NULL,
        game_no INTEGER NOT NULL,
        innings INTEGER NOT NULL,
        title TEXT NOT NULL,
        highlights_json TEXT NOT NULL,
        generated_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (match_id, game_no, innings)
      );
    `);
  }

  seedDefaults(adminEmail: string, adminPassword: string): void {
    const now = new Date().toISOString();

    // Seed demo match (always-live, loops forever)
    const demoExists = this.getMatch("demo");
    if (!demoExists) {
      this.db
        .prepare(
          `INSERT INTO matches (
            id, title, team_a, team_b, short_a, short_b, format, venue,
            overs_per_innings, status, current_seq, current_game_no, current_innings, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?)`
        )
        .run(
          "demo",
          "India vs Australia · Live Demo",
          "India",
          "Australia",
          "IND",
          "AUS",
          "T5 Demo",
          "Wankhede Stadium, Mumbai",
          5,
          "live",
          now
        );
    }

    // Seed a second match for list richness (admin-simulatable)
    const iplExists = this.getMatch("ipl-clasico");
    if (!iplExists) {
      this.db
        .prepare(
          `INSERT INTO matches (
            id, title, team_a, team_b, short_a, short_b, format, venue,
            overs_per_innings, status, current_seq, current_game_no, current_innings, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?)`
        )
        .run(
          "ipl-clasico",
          "Mumbai Indians vs CSK",
          "Mumbai Indians",
          "Chennai Super Kings",
          "MI",
          "CSK",
          "T20",
          "M. A. Chidambaram Stadium, Chennai",
          5,
          "upcoming",
          now
        );
    }

    // Seed admin account only when explicitly configured via env vars
    if (adminEmail && adminPassword) {
      const existingAdmin = this.getUserByEmail(adminEmail);
      if (!existingAdmin) {
        const hash = bcrypt.hashSync(adminPassword, 10);
        this.createUser({
          email: adminEmail,
          name: "Match Admin",
          passwordHash: hash,
          role: "admin",
        });
      }
    }
  }

  // ---- Users ----

  createUser(input: {
    email: string;
    name: string;
    passwordHash: string;
    role?: UserRole;
  }): PublicUser {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const role: UserRole = input.role ?? "fan";
    this.db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.email.toLowerCase(), input.name, input.passwordHash, role, createdAt);
    return { id, email: input.email.toLowerCase(), name: input.name, role, createdAt };
  }

  getUserByEmail(email: string): StoredUser | undefined {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE email = ?`)
      .get(email.toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      email: String(row.email),
      name: String(row.name),
      passwordHash: String(row.password_hash),
      role: row.role as UserRole,
      createdAt: String(row.created_at),
    };
  }

  getUserById(id: string): PublicUser | undefined {
    const row = this.db
      .prepare(`SELECT id, email, name, role, created_at FROM users WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      email: String(row.email),
      name: String(row.name),
      role: row.role as UserRole,
      createdAt: String(row.created_at),
    };
  }

  // ---- Matches ----

  private mapMatch(row: Record<string, unknown>): MatchInfo {
    return {
      id: String(row.id),
      title: String(row.title),
      teamA: String(row.team_a),
      teamB: String(row.team_b),
      shortA: String(row.short_a),
      shortB: String(row.short_b),
      format: String(row.format),
      venue: String(row.venue),
      oversPerInnings: Number(row.overs_per_innings),
      status: row.status as MatchInfo["status"],
      currentSeq: Number(row.current_seq),
      currentGameNo: Number(row.current_game_no),
      currentInnings: Number(row.current_innings) as 1 | 2,
      updatedAt: String(row.updated_at),
    };
  }

  listMatches(): MatchInfo[] {
    const rows = this.db
      .prepare(`SELECT * FROM matches ORDER BY id = 'demo' DESC, id ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapMatch(r));
  }

  getMatch(id: string): MatchInfo | undefined {
    const row = this.db
      .prepare(`SELECT * FROM matches WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMatch(row) : undefined;
  }

  updateMatchCursor(
    matchId: string,
    seq: number,
    gameNo: number,
    innings: 1 | 2,
    status: MatchInfo["status"] = "live"
  ): void {
    this.db
      .prepare(
        `UPDATE matches
         SET current_seq = ?, current_game_no = ?, current_innings = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(seq, gameNo, innings, status, new Date().toISOString(), matchId);
  }

  // ---- Balls ----

  private mapBall(row: Record<string, unknown>): BallEvent {
    return {
      matchId: String(row.match_id),
      seq: Number(row.seq),
      gameNo: Number(row.game_no),
      innings: Number(row.innings) as 1 | 2,
      over: Number(row.over_num),
      ball: Number(row.ball_num),
      batter: String(row.batter),
      nonStriker: String(row.non_striker),
      bowler: String(row.bowler),
      battingTeam: String(row.batting_team),
      bowlingTeam: String(row.bowling_team),
      runsBat: Number(row.runs_bat),
      extras: Number(row.extras),
      extraType: row.extra_type as BallEvent["extraType"],
      wicket: Boolean(row.wicket),
      wicketType: row.wicket_type
        ? (row.wicket_type as BallEvent["wicketType"])
        : undefined,
      dismissedBatter: row.dismissed_batter
        ? String(row.dismissed_batter)
        : undefined,
      totalRuns: Number(row.total_runs),
      isLegal: Boolean(row.is_legal),
      commentary: row.commentary ? String(row.commentary) : undefined,
      timestamp: String(row.timestamp),
    };
  }

  insertBall(ball: BallEvent): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO balls (
            match_id, seq, game_no, innings, over_num, ball_num,
            batter, non_striker, bowler, batting_team, bowling_team,
            runs_bat, extras, extra_type, wicket, wicket_type, dismissed_batter,
            total_runs, is_legal, commentary, timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ball.matchId,
          ball.seq,
          ball.gameNo,
          ball.innings,
          ball.over,
          ball.ball,
          ball.batter,
          ball.nonStriker,
          ball.bowler,
          ball.battingTeam,
          ball.bowlingTeam,
          ball.runsBat,
          ball.extras,
          ball.extraType,
          ball.wicket ? 1 : 0,
          ball.wicketType ?? null,
          ball.dismissedBatter ?? null,
          ball.totalRuns,
          ball.isLegal ? 1 : 0,
          ball.commentary ?? null,
          ball.timestamp
        );
      this.updateMatchCursor(ball.matchId, ball.seq, ball.gameNo, ball.innings, "live");
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  updateBallCommentary(matchId: string, seq: number, commentary: string): void {
    this.db
      .prepare(`UPDATE balls SET commentary = ? WHERE match_id = ? AND seq = ?`)
      .run(commentary, matchId, seq);
  }

  getBallsSince(matchId: string, sinceSeq: number, limit = 500): BallEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM balls
         WHERE match_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(matchId, sinceSeq, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapBall(r));
  }

  getGameBalls(matchId: string, gameNo: number): BallEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM balls
         WHERE match_id = ? AND game_no = ?
         ORDER BY seq ASC`
      )
      .all(matchId, gameNo) as Record<string, unknown>[];
    return rows.map((r) => this.mapBall(r));
  }

  getLatestSeq(matchId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?`)
      .get(matchId) as { max_seq: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  // ---- Predictions ----

  createPrediction(input: {
    matchId: string;
    gameNo: number;
    innings: 1 | 2;
    over: number;
    userId: string;
    userName: string;
    bucket: PredictionBucket;
  }): PredictionRecord {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO predictions (
          id, match_id, game_no, innings, over_num, user_id, user_name, bucket, settled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        id,
        input.matchId,
        input.gameNo,
        input.innings,
        input.over,
        input.userId,
        input.userName,
        input.bucket,
        createdAt
      );
    return {
      id,
      matchId: input.matchId,
      gameNo: input.gameNo,
      innings: input.innings,
      over: input.over,
      userId: input.userId,
      userName: input.userName,
      bucket: input.bucket,
      settled: false,
      createdAt,
    };
  }

  getUserPredictions(matchId: string, userId: string): PredictionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM predictions
         WHERE match_id = ? AND user_id = ?
         ORDER BY created_at DESC
         LIMIT 50`
      )
      .all(matchId, userId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      matchId: String(r.match_id),
      gameNo: Number(r.game_no),
      innings: Number(r.innings) as 1 | 2,
      over: Number(r.over_num),
      userId: String(r.user_id),
      userName: String(r.user_name),
      bucket: r.bucket as PredictionBucket,
      actualRuns: r.actual_runs !== null ? Number(r.actual_runs) : undefined,
      actualBucket: r.actual_bucket
        ? (r.actual_bucket as PredictionBucket)
        : undefined,
      points: r.points !== null ? Number(r.points) : undefined,
      settled: Boolean(r.settled),
      createdAt: String(r.created_at),
    }));
  }

  settlePredictionsForOver(
    matchId: string,
    gameNo: number,
    innings: 1 | 2,
    over: number,
    actualRuns: number
  ): number {
    const pending = this.db
      .prepare(
        `SELECT id, bucket FROM predictions
         WHERE match_id = ? AND game_no = ? AND innings = ? AND over_num = ? AND settled = 0`
      )
      .all(matchId, gameNo, innings, over) as Array<{ id: string; bucket: PredictionBucket }>;

    if (pending.length === 0) return 0;

    const stmt = this.db.prepare(
      `UPDATE predictions
       SET actual_runs = ?, actual_bucket = ?, points = ?, settled = 1
       WHERE id = ?`
    );

    this.db.exec("BEGIN");
    try {
      for (const row of pending) {
        const result = scorePrediction(row.bucket, actualRuns);
        stmt.run(actualRuns, result.actualBucket, result.points, row.id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return pending.length;
  }

  getLeaderboard(matchId: string): LeaderboardEntry[] {
    const rows = this.db
      .prepare(
        `SELECT
           user_id,
           user_name,
           COALESCE(SUM(points), 0) AS points,
           COUNT(*) AS predictions,
           COALESCE(SUM(CASE WHEN points = 10 THEN 1 ELSE 0 END), 0) AS exact_hits,
           COALESCE(SUM(CASE WHEN points = 3 THEN 1 ELSE 0 END), 0) AS adjacent_hits
         FROM predictions
         WHERE match_id = ? AND settled = 1
         GROUP BY user_id, user_name
         ORDER BY points DESC, exact_hits DESC, predictions ASC, user_name ASC
         LIMIT 50`
      )
      .all(matchId) as Record<string, unknown>[];

    return rows.map((row, idx) => ({
      rank: idx + 1,
      userId: String(row.user_id),
      userName: String(row.user_name),
      points: Number(row.points),
      predictions: Number(row.predictions),
      exactHits: Number(row.exact_hits),
      adjacentHits: Number(row.adjacent_hits),
    }));
  }

  // ---- Chat ----

  insertChatMessage(input: {
    matchId: string;
    userId: string;
    userName: string;
    role: UserRole;
    text: string;
  }): ChatMessage {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO chat_messages (id, match_id, user_id, user_name, role, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.matchId, input.userId, input.userName, input.role, input.text, createdAt);
    return {
      id,
      matchId: input.matchId,
      userId: input.userId,
      userName: input.userName,
      role: input.role,
      text: input.text,
      createdAt,
    };
  }

  getRecentChat(matchId: string, limit = 60): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM chat_messages
           WHERE match_id = ?
           ORDER BY created_at DESC
           LIMIT ?
         ) sub ORDER BY created_at ASC`
      )
      .all(matchId, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      matchId: String(r.match_id),
      userId: String(r.user_id),
      userName: String(r.user_name),
      role: r.role as UserRole,
      text: String(r.text),
      createdAt: String(r.created_at),
    }));
  }

  // ---- AI Innings Summaries (G2) ----

  saveInningsSummary(summary: InningsAiSummary): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO innings_summaries (
          match_id, game_no, innings, title, highlights_json, generated_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        summary.matchId,
        summary.gameNo,
        summary.innings,
        summary.title,
        JSON.stringify(summary.highlights),
        summary.generatedBy,
        summary.createdAt
      );
  }

  getInningsSummaries(matchId: string, gameNo?: number): InningsAiSummary[] {
    const rows = (
      gameNo !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM innings_summaries WHERE match_id = ? AND game_no = ? ORDER BY innings ASC`
            )
            .all(matchId, gameNo)
        : this.db
            .prepare(
              `SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY game_no DESC, innings ASC LIMIT 10`
            )
            .all(matchId)
    ) as Record<string, unknown>[];

    return rows.map((r) => ({
      matchId: String(r.match_id),
      gameNo: Number(r.game_no),
      innings: Number(r.innings) as 1 | 2,
      title: String(r.title),
      highlights: JSON.parse(String(r.highlights_json)) as string[],
      generatedBy: r.generated_by as "llm" | "template",
      createdAt: String(r.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
