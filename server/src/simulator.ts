import {
  computeScorecard,
  type BallEvent,
  type ExtraType,
  type WicketType,
} from "@krikbuzz/shared";
import type { AppDatabase } from "./db.js";
import type { MatchWsHub } from "./wsHub.js";
import {
  generateBatchedCommentary,
  generateInningsSummary,
  templateCommentary,
} from "./ai.js";

const ROSTERS: Record<string, { batters: string[]; bowlers: string[] }> = {
  India: {
    batters: [
      "R. Sharma",
      "V. Kohli",
      "S. Yadav",
      "H. Pandya",
      "R. Pant",
      "R. Jadeja",
      "A. Patel",
      "J. Bumrah",
      "M. Siraj",
      "K. Yadav",
      "A. Singh",
    ],
    bowlers: ["J. Bumrah", "M. Siraj", "H. Pandya", "A. Singh", "K. Yadav"],
  },
  Australia: {
    batters: [
      "D. Warner",
      "T. Head",
      "M. Marsh",
      "G. Maxwell",
      "M. Stoinis",
      "T. David",
      "M. Wade",
      "P. Cummins",
      "M. Starc",
      "A. Zampa",
      "J. Hazlewood",
    ],
    bowlers: ["M. Starc", "P. Cummins", "J. Hazlewood", "A. Zampa", "G. Maxwell"],
  },
  "Mumbai Indians": {
    batters: [
      "R. Sharma",
      "I. Kishan",
      "S. Yadav",
      "T. Varma",
      "H. Pandya",
      "T. David",
      "M. Nabi",
      "P. Chawla",
      "G. Coetzee",
      "J. Bumrah",
      "A. Madhwal",
    ],
    bowlers: ["J. Bumrah", "G. Coetzee", "H. Pandya", "P. Chawla", "A. Madhwal"],
  },
  "Chennai Super Kings": {
    batters: [
      "R. Gaikwad",
      "R. Ravindra",
      "A. Rahane",
      "S. Dube",
      "D. Mitchell",
      "R. Jadeja",
      "MS Dhoni",
      "D. Chahar",
      "M. Pathirana",
      "R. Hangargekar",
      "T. Deshpande",
    ],
    bowlers: ["D. Chahar", "M. Pathirana", "R. Jadeja", "T. Deshpande", "S. Thakur"],
  },
};

function getRoster(team: string): { batters: string[]; bowlers: string[] } {
  return (
    ROSTERS[team] ?? {
      batters: [
        "Batter 1",
        "Batter 2",
        "Batter 3",
        "Batter 4",
        "Batter 5",
        "Batter 6",
        "Batter 7",
        "Batter 8",
        "Batter 9",
        "Batter 10",
        "Batter 11",
      ],
      bowlers: ["Bowler 1", "Bowler 2", "Bowler 3", "Bowler 4", "Bowler 5"],
    }
  );
}

interface DeliveryOutcome {
  runsBat: number;
  extras: number;
  extraType: ExtraType;
  wicket: boolean;
  wicketType: WicketType;
}

function rollOutcome(): DeliveryOutcome {
  const r = Math.random();
  if (r < 0.055) {
    const types: WicketType[] = ["caught", "bowled", "lbw", "caught", "stumped", "runout"];
    return {
      runsBat: 0,
      extras: 0,
      extraType: "none",
      wicket: true,
      wicketType: types[Math.floor(Math.random() * types.length)],
    };
  }
  if (r < 0.095) {
    return { runsBat: 0, extras: 1, extraType: "wide", wicket: false, wicketType: "none" };
  }
  if (r < 0.115) {
    return { runsBat: 1, extras: 1, extraType: "noball", wicket: false, wicketType: "none" };
  }
  if (r < 0.13) {
    return { runsBat: 0, extras: 1, extraType: "legbye", wicket: false, wicketType: "none" };
  }
  if (r < 0.36) {
    return { runsBat: 0, extras: 0, extraType: "none", wicket: false, wicketType: "none" };
  }
  if (r < 0.65) {
    return { runsBat: 1, extras: 0, extraType: "none", wicket: false, wicketType: "none" };
  }
  if (r < 0.78) {
    return { runsBat: 2, extras: 0, extraType: "none", wicket: false, wicketType: "none" };
  }
  if (r < 0.91) {
    return { runsBat: 4, extras: 0, extraType: "none", wicket: false, wicketType: "none" };
  }
  return { runsBat: 6, extras: 0, extraType: "none", wicket: false, wicketType: "none" };
}

export class BallSimulator {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly commentaryQueues = new Map<
    string,
    Array<{ ball: BallEvent; scorecard: ReturnType<typeof computeScorecard> }>
  >();
  private readonly commentaryBatchSize = 5;

  constructor(
    private readonly db: AppDatabase,
    private readonly wsHub: MatchWsHub
  ) {}

  start(matchId: string, intervalMs = 3000): void {
    if (this.timers.has(matchId)) return;
    // Generate one immediate ball if the match is brand new
    if (this.db.getLatestSeq(matchId) === 0) {
      this.step(matchId);
    }
    const timer = setInterval(() => {
      try {
        this.step(matchId);
      } catch (err) {
        console.error(`[simulator] failed step for ${matchId}:`, err);
      }
    }, intervalMs);
    timer.unref?.();
    this.timers.set(matchId, timer);
  }

  stop(matchId: string): void {
    const timer = this.timers.get(matchId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(matchId);
    }
  }

  stopAll(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }

  step(matchId: string): BallEvent {
    const match = this.db.getMatch(matchId);
    if (!match) {
      throw new Error(`Match ${matchId} not found`);
    }

    let gameNo = match.currentGameNo;
    let gameBalls = this.db.getGameBalls(matchId, gameNo);
    let scorecard = computeScorecard(matchId, gameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo,
    });

    // If the previous game finished (chase won or innings 2 completed), roll into a new game
    const innings2Done =
      scorecard.innings2?.completed || scorecard.result !== undefined;
    if (innings2Done) {
      gameNo += 1;
      gameBalls = [];
      scorecard = computeScorecard(matchId, gameBalls, {
        oversPerInnings: match.oversPerInnings,
        defaultBattingTeam: match.teamA,
        defaultBowlingTeam: match.teamB,
        gameNo,
      });
    }

    // Decide innings
    let innings: 1 | 2 = scorecard.currentInnings;
    if (innings === 1 && scorecard.innings1?.completed) {
      innings = 2;
    }

    const battingTeam = innings === 1 ? match.teamA : match.teamB;
    const bowlingTeam = innings === 1 ? match.teamB : match.teamA;
    const battingRoster = getRoster(battingTeam).batters;
    const bowlingRoster = getRoster(bowlingTeam).bowlers;

    const inningsBalls = gameBalls.filter((b) => b.innings === innings);
    const legalBallsSoFar = inningsBalls.filter((b) => b.isLegal).length;
    const overNum = Math.floor(legalBallsSoFar / 6);
    const ballNum = (legalBallsSoFar % 6) + 1;

    // Reconstruct active batters & next batter index cleanly
    const outSet = new Set<string>();
    for (const b of inningsBalls) {
      if (b.wicket) outSet.add(b.dismissedBatter ?? b.batter);
    }

    const lastBall = inningsBalls[inningsBalls.length - 1];
    let striker = lastBall ? lastBall.batter : battingRoster[0];
    let nonStriker = lastBall ? lastBall.nonStriker : battingRoster[1];

    // Rotate strike if previous ball ended on odd runs or end of over
    if (lastBall) {
      const swapForRuns = lastBall.isLegal && lastBall.runsBat % 2 === 1;
      const swapForOver = lastBall.isLegal && lastBall.ball === 6;
      if (swapForRuns !== swapForOver) {
        [striker, nonStriker] = [nonStriker, striker];
      }
      if (lastBall.wicket) {
        const nextBatter =
          battingRoster.find(
            (name) => !outSet.has(name) && name !== striker && name !== nonStriker
          ) ?? battingRoster[Math.min(outSet.size + 1, battingRoster.length - 1)];
        const outName = lastBall.dismissedBatter ?? lastBall.batter;
        if (striker === outName) striker = nextBatter;
        else nonStriker = nextBatter;
      }
    }

    const bowler = bowlingRoster[overNum % bowlingRoster.length];
    const outcome = rollOutcome();
    const isLegal = outcome.extraType !== "wide" && outcome.extraType !== "noball";
    const totalRuns = outcome.runsBat + outcome.extras;
    const seq = this.db.getLatestSeq(matchId) + 1;

    const ball: BallEvent = {
      matchId,
      seq,
      gameNo,
      innings,
      over: overNum,
      ball: ballNum,
      batter: striker,
      nonStriker,
      bowler,
      battingTeam,
      bowlingTeam,
      runsBat: outcome.runsBat,
      extras: outcome.extras,
      extraType: outcome.extraType,
      wicket: outcome.wicket,
      wicketType: outcome.wicket ? outcome.wicketType : undefined,
      dismissedBatter: outcome.wicket
        ? outcome.wicketType === "runout"
          ? nonStriker
          : striker
        : undefined,
      totalRuns,
      isLegal,
      timestamp: new Date().toISOString(),
    };
    ball.commentary = templateCommentary(ball);

    // 1. Persist ball atomically (with instant template commentary)
    this.db.insertBall(ball);

    const updatedGameBalls = [...gameBalls, ball];
    const updatedScorecard = computeScorecard(matchId, updatedGameBalls, {
      oversPerInnings: match.oversPerInnings,
      defaultBattingTeam: match.teamA,
      defaultBowlingTeam: match.teamB,
      gameNo,
    });

    // 2. Broadcast ball immediately (never wait on AI commentary!)
    this.wsHub.broadcast(matchId, {
      type: "ball",
      seq: ball.seq,
      ball,
      scorecard: updatedScorecard,
    });

    // 3. If an over just completed, settle predictions & broadcast leaderboard update
    const overJustFinished = isLegal && ballNum === 6;
    const inningsJustEnded =
      (innings === 1 && updatedScorecard.innings1?.completed) ||
      (innings === 2 &&
        (updatedScorecard.innings2?.completed || updatedScorecard.result !== undefined));

    if (overJustFinished || inningsJustEnded) {
      const overBalls = updatedGameBalls.filter(
        (b) => b.innings === innings && b.over === overNum
      );
      const actualOverRuns = overBalls.reduce((sum, b) => sum + b.totalRuns, 0);
      const settledCount = this.db.settlePredictionsForOver(
        matchId,
        gameNo,
        innings,
        overNum,
        actualOverRuns
      );
      if (settledCount > 0) {
        const leaderboard = this.db.getLeaderboard(matchId);
        this.wsHub.broadcast(matchId, {
          type: "prediction_update",
          matchId,
          gameNo,
          innings,
          over: overNum,
          leaderboard,
        });
      }
    }

    // 4. Queue one-line commentary in batches of 5 balls (never blocks live feed!)
    const hasViewers = this.wsHub.getClientCount(matchId) > 0;
    const queue = this.commentaryQueues.get(matchId) ?? [];
    queue.push({ ball, scorecard: updatedScorecard });
    this.commentaryQueues.set(matchId, queue);

    if (queue.length >= this.commentaryBatchSize || inningsJustEnded) {
      const batch = queue.splice(0, queue.length);
      void generateBatchedCommentary(batch, { hasViewers })
        .then((lines) => {
          for (const item of lines) {
            this.db.updateBallCommentary(matchId, item.seq, item.commentary);
            this.wsHub.broadcast(matchId, {
              type: "commentary",
              matchId,
              seq: item.seq,
              commentary: item.commentary,
              source: item.source,
            });
            if (item.source === "llm") {
              console.info(`[ai:commentary] replaced seq=${item.seq} with Gemini line`);
            }
          }
        })
        .catch((err) => {
          console.error("[ai] batched commentary error:", err);
        });
    }

    // 5. G2: Generate AI innings summary with 3 highlights when innings ends
    //    Skip Gemini when nobody is watching to save daily quota (~900 calls/day).
    if (inningsJustEnded) {
      const innSummary =
        innings === 1 ? updatedScorecard.innings1 : updatedScorecard.innings2;
      if (innSummary) {
        void generateInningsSummary(matchId, gameNo, innings, innSummary, {
          hasViewers,
        })
          .then((summary) => {
            this.db.saveInningsSummary(summary);
            this.wsHub.broadcast(matchId, {
              type: "innings_summary",
              summary,
            });
          })
          .catch((err) => {
            console.error("[ai] innings summary error:", err);
          });
      }
    }

    return ball;
  }
}
