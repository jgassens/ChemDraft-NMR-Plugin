import { BELOW_BAR_KINDS, parentKinds, type TypicalShiftNucleus } from "./kinds";
import { LIMIT_TOLERANCE, summaryHighAll, summaryLowAll, type KindSummary, type NucleusSummary } from "./quantiles";

/**
 * The typical-shift table's shape and rules (docs/typical-shifts.md), shared by
 * scripts/typical-shifts.ts and `typicalShiftEstimate`. No data is imported here.
 */

export const TYPICAL_SHIFT_SOURCES = ["nmrshiftdb2", "nmrexp", "ilm-nmr-p31"] as const;
export type TypicalShiftSourceId = (typeof TYPICAL_SHIFT_SOURCES)[number];

export const TYPICAL_SHIFT_SOURCE_NAMES: Readonly<Record<TypicalShiftSourceId, string>> = {
  nmrshiftdb2: "NMRShiftDB2",
  nmrexp: "NMRexp",
  "ilm-nmr-p31": "Ilm-NMR-P31"
};

/**
 * A kind ships when its main source has at least this many values (BELOW_BAR_KINDS excepted). When
 * the nucleus's main source has fewer, a second source with at least this many stands in as the
 * kind's main source (`kindMainSource`).
 */
export const MAIN_SOURCE_MINIMUM = 90;
/** A source takes part in a range when it has at least this many values (the main source always does). */
export const RANGE_SOURCE_MINIMUM = 20;
/**
 * A kind that does not ship but has at least this many values in its best source is a thin kind
 * when its own spread is at most THIN_KIND_WIDTH_FRACTION of its fallback's range (`thinKindValue`).
 */
export const THIN_KIND_MINIMUM = 20;
export const THIN_KIND_WIDTH_FRACTION = 0.5;

export interface TypicalShiftNucleusTable {
  main: TypicalShiftSourceId;
  sources: readonly TypicalShiftSourceId[];
  /** All values of the nucleus, per source: `[n, p1, p5, median, p95, p99]`. */
  all: Partial<Record<TypicalShiftSourceId, NucleusSummary>>;
  /**
   * Shipped and thin kinds, per source with at least one value: `[n, p5, median, p95]` for 13C and
   * 1H (no value dropped); `[n, p5, median, p95, dropped, p5All, p95All]` for 19F and 31P (p5 and
   * p95 after far-out values are dropped; `dropped` counts them; p5All and p95All of all values).
   */
  kinds: Readonly<Record<string, Partial<Record<TypicalShiftSourceId, KindSummary>>>>;
}

export interface TypicalShiftTable {
  schema: 1;
  nuclei: Readonly<Record<TypicalShiftNucleus, TypicalShiftNucleusTable>>;
}

/** Position and range of one summarized group by the table's rule (`S`: a kind or a nucleus summary). */
export function rangeFromSummaries<S extends readonly number[]>(
  main: TypicalShiftSourceId,
  summaries: Partial<Record<TypicalShiftSourceId, S>>,
  low: (summary: S) => number,
  high: (summary: S) => number,
  median: (summary: S) => number
): { positionPpm: number; lowPpm: number; highPpm: number; valueCount: number; rangeSources: TypicalShiftSourceId[] } {
  const mainSummary = summaries[main];
  if (!mainSummary) throw new Error(`no ${main} values`);
  // The main source first, then the others with enough values.
  const rangeSources = [main, ...TYPICAL_SHIFT_SOURCES.filter((source) => {
    const summary = summaries[source];
    return source !== main && summary !== undefined && summary[0] >= RANGE_SOURCE_MINIMUM;
  })];
  const used = rangeSources.map((source) => summaries[source]!);
  return {
    positionPpm: median(mainSummary),
    lowPpm: Math.min(...used.map(low)),
    highPpm: Math.max(...used.map(high)),
    valueCount: mainSummary[0],
    rangeSources
  };
}

/**
 * Kind summaries `[n, p5, median, p95]`: position = the kind's main source's median, range = lowest
 * p5 to highest p95 of the kind's main source and every other source with enough values. `main` is
 * the kind's main source (`kindMainSource`), which is the nucleus's main source unless a second
 * source stands in.
 */
export function kindRange(main: TypicalShiftSourceId, summaries: Partial<Record<TypicalShiftSourceId, KindSummary>>) {
  return rangeFromSummaries(main, summaries, (s) => s[1], (s) => s[3], (s) => s[2]);
}

/**
 * The source that is a kind's main source (its median is the peak position), or `undefined` when the
 * kind does not ship:
 * 1. the nucleus's main source when it has at least `MAIN_SOURCE_MINIMUM` values;
 * 2. else the main source for a BELOW_BAR_KINDS kind that has any value;
 * 3. else the first other source of the nucleus with at least `MAIN_SOURCE_MINIMUM` values (a second
 *    source standing in).
 * `counts` is the number of values per source (a kind summary's first entry).
 */
export function kindMainSource(
  nucleus: TypicalShiftNucleus,
  kind: string,
  counts: Partial<Record<TypicalShiftSourceId, number>>,
  nucleusMain: TypicalShiftSourceId,
  sources: readonly TypicalShiftSourceId[]
): TypicalShiftSourceId | undefined {
  const mainCount = counts[nucleusMain] ?? 0;
  if (mainCount >= MAIN_SOURCE_MINIMUM) return nucleusMain;
  if (mainCount > 0 && (BELOW_BAR_KINDS[nucleus]?.includes(kind) ?? false)) return nucleusMain;
  return sources.find((source) => source !== nucleusMain && (counts[source] ?? 0) >= MAIN_SOURCE_MINIMUM);
}

/** `kindMainSource` for kind summaries `[n, p5, median, p95]`. */
export function kindMainSourceOf(
  nucleus: TypicalShiftNucleus,
  kind: string,
  summaries: Partial<Record<TypicalShiftSourceId, KindSummary>>,
  nucleusMain: TypicalShiftSourceId,
  sources: readonly TypicalShiftSourceId[]
): TypicalShiftSourceId | undefined {
  const counts: Partial<Record<TypicalShiftSourceId, number>> = {};
  for (const source of TYPICAL_SHIFT_SOURCES) {
    const summary = summaries[source];
    if (summary) counts[source] = summary[0];
  }
  return kindMainSource(nucleus, kind, counts, nucleusMain, sources);
}

/**
 * The 1% and 99% points of all values of a nucleus (lowest p1 and highest p99 of the sources with
 * enough values), with the main source's median: the range for an atom bonded directly to a metal.
 */
export function metalBoundRange(nucleus: TypicalShiftNucleus, table: TypicalShiftTable) {
  const { main, all } = table.nuclei[nucleus];
  return rangeFromSummaries(main, all, (s) => s[1], (s) => s[5], (s) => s[3]);
}

/**
 * The nucleus's wide value: the main source's median of all values and the lowest 5% and highest
 * 95% points of all values of the sources with enough values (no value dropped).
 */
export function nucleusWideRange(nucleus: TypicalShiftNucleus, table: TypicalShiftTable) {
  const { main, all } = table.nuclei[nucleus];
  return rangeFromSummaries(main, all, (s) => s[2], (s) => s[4], (s) => s[3]);
}

/**
 * How a kind's own table value is made:
 * - `kind`: it ships (`kindMainSource`); its main source's median and the range rule.
 * - `metal-range`: a BELOW_BAR_KINDS kind shipping below the bar; its main source's median, and
 *   the nucleus's metal-bound range, since its few values are too few for a range of their own.
 * - `thin-kind`: it does not ship, but its best source has THIN_KIND_MINIMUM values or more and its
 *   own range is at most THIN_KIND_WIDTH_FRACTION of its fallback's; its best source's median, and
 *   the lowest and highest of its own range and its fallback's range.
 */
export type KindValueRule = "kind" | "metal-range" | "thin-kind";

export interface KindValue {
  kind: string;
  rule: KindValueRule;
  /** The source whose median is the position. */
  main: TypicalShiftSourceId;
  positionPpm: number;
  lowPpm: number;
  highPpm: number;
  /** Values of `main`. */
  valueCount: number;
  /** The sources whose points make the kind's own range (for `metal-range`: the metal-bound range's). */
  rangeSources: TypicalShiftSourceId[];
  /** `thin-kind` only: the fallback whose range was merged in. */
  widenedBy?: KindFallback;
}

/** The value a kind falls back to: its nearest broader kind that ships, else (`kind: "*"`) the nucleus's wide value. */
export interface KindFallback {
  kind: string;
  positionPpm: number;
  lowPpm: number;
  highPpm: number;
  valueCount: number;
  main: TypicalShiftSourceId;
  rangeSources: TypicalShiftSourceId[];
}

/** The kind's value if it ships (`kind` or `metal-range`), else `undefined`. Thin kinds are not shipping kinds. */
export function shippedKindValue(nucleus: TypicalShiftNucleus, kind: string, table: TypicalShiftTable): KindValue | undefined {
  const nucleusTable = table.nuclei[nucleus];
  const summaries = nucleusTable.kinds[kind];
  if (!summaries) return undefined;
  const main = kindMainSourceOf(nucleus, kind, summaries, nucleusTable.main, nucleusTable.sources);
  if (!main) return undefined;
  const belowBar = summaries[main]![0] < MAIN_SOURCE_MINIMUM;
  if (belowBar) {
    const metal = metalBoundRange(nucleus, table);
    return {
      kind, rule: "metal-range", main, positionPpm: summaries[main]![2], lowPpm: metal.lowPpm, highPpm: metal.highPpm,
      valueCount: summaries[main]![0], rangeSources: metal.rangeSources
    };
  }
  return { kind, rule: "kind", main, ...kindRange(main, summaries) };
}

/** What a kind without a value of its own falls back to: the nearest broader kind that ships, else the nucleus's wide value. */
export function kindFallback(nucleus: TypicalShiftNucleus, kind: string, table: TypicalShiftTable): KindFallback {
  for (const parent of parentKinds(kind)) {
    const value = shippedKindValue(nucleus, parent, table);
    if (value) return fallbackOf(parent, value.main, value);
  }
  return fallbackOf("*", table.nuclei[nucleus].main, nucleusWideRange(nucleus, table));
}

function fallbackOf(
  kind: string,
  main: TypicalShiftSourceId,
  value: { positionPpm: number; lowPpm: number; highPpm: number; valueCount: number; rangeSources: TypicalShiftSourceId[] }
): KindFallback {
  const { positionPpm, lowPpm, highPpm, valueCount, rangeSources } = value;
  return { kind, main, positionPpm, lowPpm, highPpm, valueCount, rangeSources };
}

/**
 * The thin-kind value of a kind given its summaries (they need not be in `table`; the script asks
 * before it adds them), or `undefined` when the kind is not thin. The best source is the one with
 * the most values (the nucleus's source order breaks a tie); it needs THIN_KIND_MINIMUM to
 * MAIN_SOURCE_MINIMUM − 1 values. The kind's spread is the usual range rule with the best source
 * as main source, on the 5% and 95% points of all values: with 20 to 89 values the far-out rule
 * can drop a fifth of them and hide the very scatter this test is for. The spread must be at most
 * THIN_KIND_WIDTH_FRACTION as wide as the fallback's range. The kind's own range, merged with the
 * fallback's, is the usual one (far-out values dropped).
 */
export function thinKindValue(
  nucleus: TypicalShiftNucleus,
  kind: string,
  summaries: Partial<Record<TypicalShiftSourceId, KindSummary>>,
  table: TypicalShiftTable
): KindValue | undefined {
  const nucleusTable = table.nuclei[nucleus];
  if (kindMainSourceOf(nucleus, kind, summaries, nucleusTable.main, nucleusTable.sources)) return undefined;
  let best: TypicalShiftSourceId | undefined;
  for (const source of nucleusTable.sources) {
    const count = summaries[source]?.[0] ?? 0;
    if (count > 0 && (best === undefined || count > summaries[best]![0])) best = source;
  }
  if (!best) return undefined;
  const count = summaries[best]![0];
  if (count < THIN_KIND_MINIMUM || count >= MAIN_SOURCE_MINIMUM) return undefined;
  const spread = rangeFromSummaries(best, summaries, summaryLowAll, summaryHighAll, (s) => s[2]);
  const fallback = kindFallback(nucleus, kind, table);
  // A spread of exactly half qualifies (compared with LIMIT_TOLERANCE).
  if (spread.highPpm - spread.lowPpm > THIN_KIND_WIDTH_FRACTION * (fallback.highPpm - fallback.lowPpm) + LIMIT_TOLERANCE) return undefined;
  const own = kindRange(best, summaries);
  return {
    kind,
    rule: "thin-kind",
    main: best,
    positionPpm: own.positionPpm,
    lowPpm: Math.min(own.lowPpm, fallback.lowPpm),
    highPpm: Math.max(own.highPpm, fallback.highPpm),
    valueCount: own.valueCount,
    rangeSources: own.rangeSources,
    widenedBy: fallback
  };
}

/** A kind's own table value: it ships, or it is a thin kind; `undefined` when it falls back. */
export function kindValue(nucleus: TypicalShiftNucleus, kind: string, table: TypicalShiftTable): KindValue | undefined {
  const shipped = shippedKindValue(nucleus, kind, table);
  if (shipped) return shipped;
  const summaries = table.nuclei[nucleus].kinds[kind];
  return summaries ? thinKindValue(nucleus, kind, summaries, table) : undefined;
}
