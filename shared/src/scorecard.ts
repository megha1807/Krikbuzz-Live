import type {
  BallEvent,
  BatterStats,
  BowlerStats,
  InningsSummary,
  Scorecard,
} from "./types.js";

export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completedOvers}.${rem}`;
}

export function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

export function isLegalDelivery(ball: Pick<BallEvent, "extraType">): boolean {
  return ball.extraType !== "wide" && ball.extraType !== "noball";
}

function computeInnings(
  balls: BallEvent[],
  innings: 1 | 2,
  oversPerInnings: number
): InningsSummary | undefined {
  if (balls.length === 0) return undefined;

  const first = balls[0];
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let extras = 0;
  let fours = 0;
  let sixes = 0;

  const batterMap = new Map<string, BatterStats>();
  const bowlerMap = new Map<string, BowlerStats>();

  const ensureBatter = (name: string): BatterStats => {
    let b = batterMap.get(name);
    if (!b) {
      b = {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        out: false,
      };
      batterMap.set(name, b);
    }
    return b;
  };

  const ensureBowler = (name: string): BowlerStats => {
    let bw = bowlerMap.get(name);
    if (!bw) {
      bw = {
        name,
        legalBalls: 0,
        overs: "0.0",
        runsConceded: 0,
        wickets: 0,
        economy: 0,
      };
      bowlerMap.set(name, bw);
    }
    return bw;
  };

  for (const ball of balls) {
    const legal = isLegalDelivery(ball);
    runs += ball.runsBat + ball.extras;
    extras += ball.extras;
    if (legal) legalBalls += 1;

    const batter = ensureBatter(ball.batter);
    ensureBatter(ball.nonStriker);
    // Wides do not count as balls faced by batter.
    if (ball.extraType !== "wide") {
      batter.balls += 1;
    }
    batter.runs += ball.runsBat;
    if (ball.runsBat === 4) {
      batter.fours += 1;
      fours += 1;
    }
    if (ball.runsBat === 6) {
      batter.sixes += 1;
      sixes += 1;
    }

    const bowler = ensureBowler(ball.bowler);
    if (legal) bowler.legalBalls += 1;
    // Byes and leg-byes are not charged to the bowler.
    if (ball.extraType !== "bye" && ball.extraType !== "legbye") {
      bowler.runsConceded += ball.runsBat + ball.extras;
    }

    if (ball.wicket) {
      wickets += 1;
      const outName = ball.dismissedBatter ?? ball.batter;
      const outBatter = ensureBatter(outName);
      outBatter.out = true;
      outBatter.dismissal =
        ball.wicketType && ball.wicketType !== "none"
          ? `${ball.wicketType} b ${ball.bowler}`
          : `out b ${ball.bowler}`;
      // Run-outs are not credited to the bowler.
      if (ball.wicketType !== "runout") {
        bowler.wickets += 1;
      }
    }
  }

  const batters = Array.from(batterMap.values()).map((b) => ({
    ...b,
    strikeRate: b.balls > 0 ? round2((b.runs / b.balls) * 100) : 0,
  }));

  const bowlers = Array.from(bowlerMap.values()).map((bw) => ({
    ...bw,
    overs: formatOvers(bw.legalBalls),
    economy:
      bw.legalBalls > 0 ? round2(bw.runsConceded / (bw.legalBalls / 6)) : 0,
  }));

  const runRate = legalBalls > 0 ? round2(runs / (legalBalls / 6)) : 0;
  const completed = wickets >= 10 || legalBalls >= oversPerInnings * 6;

  return {
    innings,
    battingTeam: first.battingTeam,
    bowlingTeam: first.bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate,
    batters,
    bowlers,
    extras,
    fours,
    sixes,
    completed,
  };
}

/**
 * Computes the complete scorecard deterministically from the persisted balls
 * of a single game (`gameNo`). This guarantees the scoreboard can never drift
 * from the ball-by-ball feed.
 */
export function computeScorecard(
  matchId: string,
  allBalls: BallEvent[],
  options: {
    oversPerInnings: number;
    defaultBattingTeam?: string;
    defaultBowlingTeam?: string;
    gameNo?: number;
  }
): Scorecard {
  const targetGameNo =
    options.gameNo ??
    (allBalls.length > 0 ? allBalls[allBalls.length - 1].gameNo : 1);

  const gameBalls = allBalls
    .filter((b) => b.gameNo === targetGameNo)
    .sort((a, b) => a.seq - b.seq);

  if (gameBalls.length === 0) {
    return {
      matchId,
      gameNo: targetGameNo,
      currentInnings: 1,
      battingTeam: options.defaultBattingTeam ?? "Team A",
      bowlingTeam: options.defaultBowlingTeam ?? "Team B",
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: "0.0",
      runRate: 0,
      currentOver: 0,
      currentOverBalls: [],
      recentBalls: [],
    };
  }

  const inn1Balls = gameBalls.filter((b) => b.innings === 1);
  const inn2Balls = gameBalls.filter((b) => b.innings === 2);

  const innings1 = computeInnings(inn1Balls, 1, options.oversPerInnings);
  const innings2 = computeInnings(inn2Balls, 2, options.oversPerInnings);

  const active = innings2 ?? innings1!;
  const activeBalls = innings2 ? inn2Balls : inn1Balls;
  const lastBall = activeBalls[activeBalls.length - 1];

  const totalBallsInInnings = options.oversPerInnings * 6;
  const currentOver = Math.floor(active.legalBalls / 6);

  // Balls belonging to the latest over being bowled
  const currentOverIndex = lastBall.over;
  const currentOverBalls = activeBalls.filter((b) => b.over === currentOverIndex);

  const striker = active.batters.find((b) => b.name === lastBall.batter);
  const nonStriker = active.batters.find((b) => b.name === lastBall.nonStriker);
  const currentBowler = active.bowlers.find((bw) => bw.name === lastBall.bowler);

  let target: number | undefined;
  let runsRequired: number | undefined;
  let ballsRemaining: number | undefined;
  let requiredRunRate: number | undefined;
  let result: string | undefined;

  if (innings1 && innings2) {
    target = innings1.runs + 1;
    runsRequired = Math.max(0, target - innings2.runs);
    ballsRemaining = Math.max(0, totalBallsInInnings - innings2.legalBalls);
    requiredRunRate =
      ballsRemaining > 0 && runsRequired > 0
        ? round2(runsRequired / (ballsRemaining / 6))
        : 0;

    if (innings2.runs >= target) {
      const wicketsLeft = 10 - innings2.wickets;
      result = `${innings2.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? "" : "s"}`;
    } else if (innings2.completed) {
      if (innings2.runs === innings1.runs) {
        result = "Match tied";
      } else {
        const margin = innings1.runs - innings2.runs;
        result = `${innings1.battingTeam} won by ${margin} run${margin === 1 ? "" : "s"}`;
      }
    }
  }

  return {
    matchId,
    gameNo: targetGameNo,
    currentInnings: active.innings,
    battingTeam: active.battingTeam,
    bowlingTeam: active.bowlingTeam,
    runs: active.runs,
    wickets: active.wickets,
    legalBalls: active.legalBalls,
    overs: active.overs,
    runRate: active.runRate,
    target,
    runsRequired,
    ballsRemaining,
    requiredRunRate,
    currentOver,
    currentOverBalls,
    innings1,
    innings2,
    recentBalls: [...activeBalls].reverse().slice(0, 18),
    striker,
    nonStriker,
    currentBowler,
    result,
  };
}
