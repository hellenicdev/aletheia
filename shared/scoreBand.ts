export type ScoreBand = "high" | "mid" | "low" | "provisional" | "cannot-assess";

/**
 * Same cuts as the gauge: under 45 is low, under 75 is mixed, otherwise high.
 * A missing number is cannot-assess. Provisional is a faded number, not an endorsement.
 */
export function scoreBand(overall: number | null, provisional: boolean): ScoreBand {
  if (overall == null) return "cannot-assess";
  if (provisional) return "provisional";
  if (overall < 45) return "low";
  if (overall < 75) return "mid";
  return "high";
}
