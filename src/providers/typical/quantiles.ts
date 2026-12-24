import type { TypicalShiftNucleus } from "./kinds";

/**
 * The summary statistics of the typical-shift table, shared by scripts/typical-shifts.ts (which
 * computes them) and the tests. Values are in ppm and are rounded to 0.01 ppm when written.
 *
 * - Median: the middle value, or the mean of the two middle values for an even count.
 * - The p% point: nearest rank, the value at sorted position ceil(p × n) − 1 (at least 0).
 * - Far-out values, 19F and 31P only: before the 5% and 95% points of one kind in one source are
 *   taken, values more than FAR_OUT_IQR_FACTOR interquartile ranges below the first or above the
 *   third quartile are dropped, for a kind with at least FAR_OUT_MINIMUM_COUNT values there. An
 *   interquartile range under 10 ppm counts as 10 ppm. The count and the median stay on all values.
 *   For 13C and 1H no value is ever dropped.
 */

/** A kind's values in one source are checked for far-out values from this many values. */
export const FAR_OUT_MINIMUM_COUNT = 20;
/** Values further than this many interquartile ranges outside the quartiles are far out. */
export const FAR_OUT_IQR_FACTOR = 3;
/**
 * Limits are compared with this tolerance (ppm), so that a value exactly on a limit stays in even
 * when the limit's arithmetic rounds it (2.24 − 30 is −27.759999999999998).
 */
export const LIMIT_TOLERANCE = 1e-9;
/** The interquartile range used when the measured one is smaller (ppm); 19F and 31P only. */
export const FAR_OUT_MINIMUM_IQR_PPM: Readonly<Record<"19F" | "31P", number>> = {
  "19F": 10,
  "31P": 10
};

/** Nuclei whose far-out values are dropped; for 13C and 1H no value is dropped. */
export function dropsFarOutValues(nucleus: TypicalShiftNucleus): nucleus is "19F" | "31P" {
  return nucleus === "19F" || nucleus === "31P";
}

export function sortedCopy(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

export function medianOfSorted(sorted: readonly number[]): number {
  if (sorted.length === 0) throw new Error("median of no values");
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

/** Nearest-rank p point (0 < p ≤ 1) of ascending values. */
export function nearestRankOfSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error("quantile of no values");
  if (!(p > 0 && p <= 1)) throw new Error(`quantile ${p} is outside (0, 1]`);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export function roundPpm(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 13C and 1H, per source for one kind, rounded: `[n, p5, median, p95]` of all values (no value is
 * dropped). 19F and 31P: `[n, p5, median, p95, dropped, p5All, p95All]`: n and the median of all
 * values, the 5% and 95% points after far-out values are dropped, how many were dropped, and the
 * 5% and 95% points of all values (the thin-kind test's spread, `thinKindValue`).
 */
export type KindSummary =
  | readonly [count: number, p5: number, median: number, p95: number]
  | readonly [count: number, p5: number, median: number, p95: number, dropped: number, p5All: number, p95All: number];

/** The 5% point of all values of a kind summary. */
export function summaryLowAll(summary: KindSummary): number {
  return summary.length === 7 ? summary[5] : summary[1];
}
/** The 95% point of all values of a kind summary. */
export function summaryHighAll(summary: KindSummary): number {
  return summary.length === 7 ? summary[6] : summary[3];
}
/** How many values were dropped as far out (always 0 for 13C and 1H). */
export function summaryDropped(summary: KindSummary): number {
  return summary.length === 7 ? summary[4] : 0;
}
/** `[n, p1, p5, median, p95, p99]` of all values of one source for one nucleus, rounded. */
export type NucleusSummary = readonly [count: number, p1: number, p5: number, median: number, p95: number, p99: number];

/**
 * The values of ascending `sorted` that are not far out: all of them below FAR_OUT_MINIMUM_COUNT
 * values; else those within FAR_OUT_IQR_FACTOR interquartile ranges (nearest-rank 25% and 75%
 * points; at least `minimumIqrPpm`) of the quartiles. A value on a limit is kept (`LIMIT_TOLERANCE`).
 */
export function withoutFarOut(sorted: readonly number[], minimumIqrPpm: number): readonly number[] {
  if (sorted.length < FAR_OUT_MINIMUM_COUNT) return sorted;
  const q1 = nearestRankOfSorted(sorted, 0.25);
  const q3 = nearestRankOfSorted(sorted, 0.75);
  const iqr = Math.max(q3 - q1, minimumIqrPpm);
  const low = q1 - FAR_OUT_IQR_FACTOR * iqr;
  const high = q3 + FAR_OUT_IQR_FACTOR * iqr;
  return sorted.filter((value) => value >= low - LIMIT_TOLERANCE && value <= high + LIMIT_TOLERANCE);
}

export function summarizeKind(values: readonly number[], nucleus: TypicalShiftNucleus): KindSummary {
  const sorted = sortedCopy(values);
  if (!dropsFarOutValues(nucleus)) {
    return [
      sorted.length,
      roundPpm(nearestRankOfSorted(sorted, 0.05)),
      roundPpm(medianOfSorted(sorted)),
      roundPpm(nearestRankOfSorted(sorted, 0.95))
    ];
  }
  const kept = withoutFarOut(sorted, FAR_OUT_MINIMUM_IQR_PPM[nucleus]);
  return [
    sorted.length,
    roundPpm(nearestRankOfSorted(kept, 0.05)),
    roundPpm(medianOfSorted(sorted)),
    roundPpm(nearestRankOfSorted(kept, 0.95)),
    sorted.length - kept.length,
    roundPpm(nearestRankOfSorted(sorted, 0.05)),
    roundPpm(nearestRankOfSorted(sorted, 0.95))
  ];
}

/** All values of a nucleus in one source; no value is dropped. */
export function summarizeNucleus(values: readonly number[]): NucleusSummary {
  const sorted = sortedCopy(values);
  return [
    sorted.length,
    roundPpm(nearestRankOfSorted(sorted, 0.01)),
    roundPpm(nearestRankOfSorted(sorted, 0.05)),
    roundPpm(medianOfSorted(sorted)),
    roundPpm(nearestRankOfSorted(sorted, 0.95)),
    roundPpm(nearestRankOfSorted(sorted, 0.99))
  ];
}
