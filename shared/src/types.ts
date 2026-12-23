export type UserRole = "fan" | "admin";

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: string;
}

export type ExtraType = "none" | "wide" | "noball" | "bye" | "legbye";

export type WicketType =
  | "none"
  | "bowled"
  | "caught"
  | "lbw"
  | "runout"
  | "stumped";

export interface BallEvent {
  matchId: string;
  seq: number;
  gameNo: number;
  innings: 1 | 2;
  over: number; // 0-indexed over number (0 = 1st over)
  ball: number; // 1-indexed delivery within the over (for legal balls; repeats index on extras)
  batter: string;
  nonStriker: string;
  bowler: string;
  battingTeam: string;
  bowlingTeam: string;
  runsBat: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType?: WicketType;
  dismissedBatter?: string;
  totalRuns: number; // runsBat + extras
  isLegal: boolean; // false for wide and noball
  timestamp: string;
  commentary?: string;
}

export interface MatchInfo {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  shortA: string;
  shortB: string;
  format: string;
  venue: string;
  oversPerInnings: number;
  status: "live" | "completed" | "upcoming";
  currentSeq: number;
  currentGameNo: number;
  currentInnings: 1 | 2;
  updatedAt: string;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  out: boolean;
  dismissal?: string;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: number;
}

export interface InningsSummary {
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  extras: number;
  fours: number;
  sixes: number;
  completed: boolean;
}

export interface Scorecard {
  matchId: string;
  gameNo: number;
  currentInnings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target?: number;
  runsRequired?: number;
  ballsRemaining?: number;
  requiredRunRate?: number;
  currentOver: number;
  currentOverBalls: BallEvent[];
  innings1?: InningsSummary;
  innings2?: InningsSummary;
  recentBalls: BallEvent[];
  striker?: BatterStats;
  nonStriker?: BatterStats;
  currentBowler?: BowlerStats;
  result?: string;
}

export type PredictionBucket = "0-5" | "6-10" | "11+";

export interface PredictionRecord {
  id: string;
  matchId: string;
  gameNo: number;
  innings: 1 | 2;
  over: number;
  userId: string;
  userName: string;
  bucket: PredictionBucket;
  actualRuns?: number;
  actualBucket?: PredictionBucket;
  points?: number;
  settled: boolean;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  userName: string;
  points: number;
  predictions: number;
  exactHits: number;
  adjacentHits: number;
}

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  role: UserRole;
  text: string;
  createdAt: string;
}

export interface InningsAiSummary {
  matchId: string;
  gameNo: number;
  innings: 1 | 2;
  title: string;
  highlights: string[];
  generatedBy: "llm" | "template";
  createdAt: string;
}

export type WsServerMessage =
  | {
      type: "connected";
      matchId: string;
      latestSeq: number;
      replaying: boolean;
    }
  | {
      type: "ball";
      seq: number;
      ball: BallEvent;
      scorecard: Scorecard;
    }
  | {
      type: "commentary";
      matchId: string;
      seq: number;
      commentary: string;
      source: "llm" | "template";
    }
  | {
      type: "replay_complete";
      matchId: string;
      replayedCount: number;
      latestSeq: number;
    }
  | {
      type: "chat";
      message: ChatMessage;
    }
  | {
      type: "prediction_update";
      matchId: string;
      gameNo: number;
      innings: 1 | 2;
      over: number;
      leaderboard: LeaderboardEntry[];
    }
  | {
      type: "innings_summary";
      summary: InningsAiSummary;
    }
  | {
      type: "pong";
      ts: number;
    }
  | {
      type: "error";
      message: string;
    };
