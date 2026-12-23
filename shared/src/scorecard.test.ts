import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeScorecard, formatOvers } from "./scorecard.js";
import { bucketForRuns, scorePrediction } from "./predictions.js";
import type { BallEvent } from "./types.js";

function makeBall(overrides: Partial<BallEvent> & { seq: number }): BallEvent {
  const extraType = overrides.extraType ?? "none";
  const runsBat = overrides.runsBat ?? 0;
  const extras = overrides.extras ?? 0;
  return {
    matchId: "demo",
    gameNo: 1,
    innings: 1,
    over: 0,
    ball: 1,
    batter: "V. Kohli",
    nonStriker: "R. Sharma",
    bowler: "M. Starc",
    battingTeam: "India",
    bowlingTeam: "Australia",
    runsBat,
    extras,
    extraType,
    wicket: false,
    totalRuns: runsBat + extras,
    isLegal: extraType !== "wide" && extraType !== "noball",
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

describe("formatOvers", () => {
  it("formats legal balls into overs.balls notation", () => {
    assert.equal(formatOvers(0), "0.0");
    assert.equal(formatOvers(1), "0.1");
    assert.equal(formatOvers(6), "1.0");
    assert.equal(formatOvers(19), "3.1");
  });
});

describe("computeScorecard", () => {
  it("returns empty scorecard when no balls exist", () => {
    const sc = computeScorecard("demo", [], {
      oversPerInnings: 2,
      defaultBattingTeam: "India",
      defaultBowlingTeam: "Australia",
    });
    assert.equal(sc.runs, 0);
    assert.equal(sc.wickets, 0);
    assert.equal(sc.overs, "0.0");
    assert.equal(sc.runRate, 0);
    assert.equal(sc.battingTeam, "India");
  });

  it("ignores wides and noballs when counting legal balls and overs", () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, runsBat: 4, ball: 1 }),
      makeBall({ seq: 2, runsBat: 0, extras: 1, extraType: "wide", ball: 2 }),
      makeBall({ seq: 3, runsBat: 1, extras: 1, extraType: "noball", ball: 2 }),
      makeBall({ seq: 4, runsBat: 6, ball: 2 }),
      makeBall({ seq: 5, runsBat: 0, wicket: true, wicketType: "bowled", ball: 3 }),
      makeBall({ seq: 6, runsBat: 1, ball: 4 }),
      makeBall({ seq: 7, runsBat: 2, ball: 5 }),
      makeBall({ seq: 8, runsBat: 0, ball: 6 }),
    ];

    const sc = computeScorecard("demo", balls, { oversPerInnings: 2 });
    assert.equal(sc.runs, 16); // 4 + 1 + 2 + 6 + 0 + 1 + 2 + 0
    assert.equal(sc.wickets, 1);
    assert.equal(sc.legalBalls, 6);
    assert.equal(sc.overs, "1.0");
    assert.equal(sc.runRate, 16);

    const bowler = sc.innings1!.bowlers[0];
    assert.equal(bowler.wickets, 1);
    assert.equal(bowler.legalBalls, 6);
    assert.equal(bowler.overs, "1.0");
  });

  it("does not credit run-outs to the bowler or charge byes to the bowler", () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, extras: 2, extraType: "bye", ball: 1 }),
      makeBall({
        seq: 2,
        wicket: true,
        wicketType: "runout",
        dismissedBatter: "R. Sharma",
        ball: 2,
      }),
    ];
    const sc = computeScorecard("demo", balls, { oversPerInnings: 2 });
    assert.equal(sc.runs, 2);
    assert.equal(sc.wickets, 1);
    assert.equal(sc.innings1!.bowlers[0].runsConceded, 0);
    assert.equal(sc.innings1!.bowlers[0].wickets, 0);
    const rohit = sc.innings1!.batters.find((b) => b.name === "R. Sharma");
    assert.equal(rohit?.out, true);
  });

  it("isolates scorecards by gameNo across looping demo games", () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, gameNo: 1, runsBat: 6 }),
      makeBall({ seq: 2, gameNo: 2, runsBat: 1 }),
    ];
    const sc = computeScorecard("demo", balls, { oversPerInnings: 2 });
    assert.equal(sc.gameNo, 2);
    assert.equal(sc.runs, 1);
  });

  it("computes target and result in 2nd innings chase", () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, innings: 1, runsBat: 6, battingTeam: "India", bowlingTeam: "Australia" }),
      makeBall({ seq: 2, innings: 2, runsBat: 4, battingTeam: "Australia", bowlingTeam: "India" }),
      makeBall({ seq: 3, innings: 2, runsBat: 4, battingTeam: "Australia", bowlingTeam: "India" }),
    ];
    const sc = computeScorecard("demo", balls, { oversPerInnings: 1 });
    assert.equal(sc.target, 7);
    assert.equal(sc.result, "Australia won by 10 wickets");
  });
});

describe("predictions", () => {
  it("maps runs to the right bucket", () => {
    assert.equal(bucketForRuns(0), "0-5");
    assert.equal(bucketForRuns(5), "0-5");
    assert.equal(bucketForRuns(6), "6-10");
    assert.equal(bucketForRuns(10), "6-10");
    assert.equal(bucketForRuns(11), "11+");
    assert.equal(bucketForRuns(24), "11+");
  });

  it("scores 10 for exact, 3 for adjacent, 0 otherwise", () => {
    assert.equal(scorePrediction("0-5", 3).points, 10);
    assert.equal(scorePrediction("0-5", 7).points, 3);
    assert.equal(scorePrediction("0-5", 12).points, 0);
    assert.equal(scorePrediction("6-10", 14).points, 3);
    assert.equal(scorePrediction("11+", 15).points, 10);
  });
});
