import type { PredictionBucket } from "./types.js";

export const PREDICTION_BUCKETS: PredictionBucket[] = ["0-5", "6-10", "11+"];

export function isValidBucket(value: unknown): value is PredictionBucket {
  return value === "0-5" || value === "6-10" || value === "11+";
}

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

/**
 * Scores a prediction against the actual runs scored in the over:
 * - Exact bucket match: 10 points
 * - Adjacent bucket match: 3 points
 * - Otherwise: 0 points
 */
export function scorePrediction(
  predicted: PredictionBucket,
  actualRuns: number
): { actualBucket: PredictionBucket; points: number; exact: boolean; adjacent: boolean } {
  const actualBucket = bucketForRuns(actualRuns);
  const pIdx = PREDICTION_BUCKETS.indexOf(predicted);
  const aIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  const diff = Math.abs(pIdx - aIdx);

  if (diff === 0) {
    return { actualBucket, points: 10, exact: true, adjacent: false };
  }
  if (diff === 1) {
    return { actualBucket, points: 3, exact: false, adjacent: true };
  }
  return { actualBucket, points: 0, exact: false, adjacent: false };
}
