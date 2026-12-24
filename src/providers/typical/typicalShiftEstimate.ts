import { nucleusLabel } from "../../domain/nucleusLabel";
import { HAND_SET_SHIFTS, type HandSetShift } from "./handSetShifts";
import { kindLabel, METAL_BOUND_KIND, parentKinds, type TypicalShiftNucleus } from "./kinds";
import { summaryDropped } from "./quantiles";
import {
  kindValue,
  metalBoundRange as metalBoundRangeOf,
  nucleusWideRange,
  TYPICAL_SHIFT_SOURCE_NAMES,
  type TypicalShiftSourceId,
  type TypicalShiftTable
} from "./rules";
import bundledTable from "./typical-shifts.json";

/**
 * Typical-shift estimates (docs/typical-shifts.md): an honest stand-in for a signal that has no real
 * match. An estimate is never a match: it carries no confidence tier and no percentage, only where
 * its number comes from.
 */

export const BUNDLED_TYPICAL_SHIFTS = bundledTable as unknown as TypicalShiftTable;

/**
 * The 1% and 99% points of all values of a nucleus (lowest p1 and highest p99 of the sources with
 * enough values), with the main source's median: the range for an atom bonded directly to a metal.
 */
export function metalBoundRange(nucleus: TypicalShiftNucleus, table: TypicalShiftTable = BUNDLED_TYPICAL_SHIFTS) {
  return metalBoundRangeOf(nucleus, table);
}

/**
 * - `kind`: the kind's own table value (for PR₃ on a transition metal: its own median, the
 *   metal-bound range).
 * - `thin-kind`: the kind's own median, the range widened to take in its fallback's range.
 * - `broader-kind`, `nucleus-wide`: the fallback.
 * - `metal-bound`, `hand-set`: below.
 */
export type TypicalShiftRule = "kind" | "thin-kind" | "broader-kind" | "nucleus-wide" | "metal-bound" | "hand-set";

export interface TypicalShiftEstimate {
  nucleus: TypicalShiftNucleus;
  /** The kind asked for. */
  kind: string;
  /** The kind whose values gave the position: `kind`, a broader kind, or `*` (all values of the nucleus). */
  basisKind: string;
  /** `thin-kind` only: the broader kind (or `*`, all values of the nucleus) whose range was taken in. */
  rangeKind?: string;
  rule: TypicalShiftRule;
  positionPpm: number;
  lowPpm: number;
  highPpm: number;
  /** What the position is: `basis` without its range clause and end mark. */
  positionBasis: string;
  /** One sentence: what the position and the range are. */
  basis: string;
  /** The data sets (or, for a hand-set line, the reference) the numbers come from; "" when none is named. */
  source: string;
  /** Values of the source whose median is the position (the kind's main source); absent for a hand-set line. */
  valueCount?: number;
}

/**
 * The typical-shift estimate of a kind (from `classifyTypicalShiftAtom`). Hand-set kinds give their
 * hand-set line; `metal-bound` gives the nucleus's 1%–99% range; any other kind gives its own
 * table value (shipped or thin, `kindValue`), else its nearest broader kind that ships, else the
 * nucleus's wide value (5% to 95% of all values). A thin kind is never the fallback of a narrower
 * kind. It always returns an estimate for ¹H, ¹³C, ¹⁹F and ³¹P.
 */
export function metalBoundTypicalShiftEstimate(
  nucleus: TypicalShiftNucleus,
  kindWithoutMetal: string,
  table: TypicalShiftTable = BUNDLED_TYPICAL_SHIFTS
): TypicalShiftEstimate {
  const typical = typicalShiftEstimate(nucleus, kindWithoutMetal, table);
  const range = metalBoundRange(nucleus, table);
  return {
    nucleus,
    kind: METAL_BOUND_KIND,
    basisKind: typical.basisKind,
    rangeKind: typical.kind,
    rule: "metal-bound",
    positionPpm: typical.positionPpm,
    lowPpm: Math.min(range.lowPpm, typical.lowPpm),
    highPpm: Math.max(range.highPpm, typical.highPpm),
    positionBasis: typical.positionBasis,
    basis: `${typical.positionBasis}. The wide range shown is for atoms bonded to a metal; the real value can lie outside it.`,
    source: sourceList(range.rangeSources),
    valueCount: typical.valueCount
  };
}

export function typicalShiftEstimate(
  nucleus: TypicalShiftNucleus,
  kind: string,
  table: TypicalShiftTable = BUNDLED_TYPICAL_SHIFTS
): TypicalShiftEstimate {
  const handSet = (HAND_SET_SHIFTS as Partial<Record<string, Record<string, HandSetShift>>>)[nucleus]?.[kind];
  if (handSet) {
    const positionBasis = `Hand-set value for ${kindLabel(nucleus, kind)}: ${handSet.rule}, ${handSet.lowPpm} to ${handSet.highPpm} ppm`;
    return {
      nucleus,
      kind,
      basisKind: kind,
      rule: "hand-set",
      positionPpm: handSet.positionPpm,
      lowPpm: handSet.lowPpm,
      highPpm: handSet.highPpm,
      positionBasis,
      basis: `${positionBasis}.`,
      source: handSet.source ?? ""
    };
  }

  const nucleusTable = table.nuclei[nucleus];
  const label = nucleusLabel(nucleus);
  if (kind === METAL_BOUND_KIND) {
    const range = metalBoundRange(nucleus, table);
    const positionBasis = `${nucleus === "1H" ? "On an atom bonded to a metal" : "Bonded to a metal"}: median of all ${count(range.valueCount)} ${sourceName(nucleusTable.main)} ${label} values`;
    return {
      nucleus,
      kind,
      basisKind: "*",
      rule: "metal-bound",
      positionPpm: range.positionPpm,
      lowPpm: range.lowPpm,
      highPpm: range.highPpm,
      positionBasis,
      basis: `${positionBasis}; range from the 1% and 99% points of ${sourceList(range.rangeSources)}.`,
      source: sourceList(range.rangeSources),
      valueCount: range.valueCount
    };
  }

  for (const candidate of [kind, ...parentKinds(kind)]) {
    const value = kindValue(nucleus, candidate, table);
    if (!value || (value.rule === "thin-kind" && candidate !== kind)) continue;
    // Named only when the far-out rule (¹⁹F and ³¹P) left out a value of this kind in a source of its range.
    const summaries = nucleusTable.kinds[candidate] ?? {};
    const farOut = value.rangeSources.some((source) => summaryDropped(summaries[source] ?? [0, 0, 0, 0]) > 0)
      ? ", far-out values left out" : "";
    const median = `median of ${count(value.valueCount)} ${sourceName(value.main)} values`;
    const common = { nucleus, kind, positionPpm: value.positionPpm, lowPpm: value.lowPpm, highPpm: value.highPpm, valueCount: value.valueCount };
    if (value.rule === "thin-kind") {
      const fallback = value.widenedBy!;
      const positionBasis = `Few values for ${kindLabel(nucleus, kind)}: ${median}`;
      const fallbackName = fallback.kind === "*" ? `the wide range of all ${label} values` : `the range of the broader kind ${kindLabel(nucleus, fallback.kind)}`;
      return {
        ...common,
        basisKind: kind,
        rangeKind: fallback.kind,
        rule: "thin-kind",
        positionBasis,
        basis: `${positionBasis}; range from the lowest to the highest of its own 5% and 95% points (${sourceList(value.rangeSources)}${farOut}) and ${fallbackName}.`,
        source: sourceList([...new Set([...value.rangeSources, ...fallback.rangeSources])])
      };
    }
    const range = value.rule === "metal-range"
      ? `too few for a range of its own, so the range of an atom bonded to a metal: the 1% and 99% points of all ${label} values of ${sourceList(value.rangeSources)}.`
      : `range from the 5% and 95% points of ${sourceList(value.rangeSources)}${farOut}.`;
    const own = candidate === kind;
    const positionBasis = own
      ? `Typical value for ${kindLabel(nucleus, kind)}: ${median}`
      : `Too few values for ${kindLabel(nucleus, kind)}; typical value for the broader kind ${kindLabel(nucleus, candidate)}: ${median}`;
    return {
      ...common,
      basisKind: candidate,
      rule: own ? "kind" : "broader-kind",
      positionBasis,
      basis: `${positionBasis}; ${range}`,
      source: sourceList(value.rangeSources)
    };
  }

  const range = nucleusWideRange(nucleus, table);
  const positionBasis = `Too few values for ${kindLabel(nucleus, kind)}; wide value for any ${label}: median of all ${count(range.valueCount)} ${sourceName(nucleusTable.main)} ${label} values`;
  return {
    nucleus,
    kind,
    basisKind: "*",
    rule: "nucleus-wide",
    positionPpm: range.positionPpm,
    lowPpm: range.lowPpm,
    highPpm: range.highPpm,
    positionBasis,
    basis: `${positionBasis}; range from the 5% and 95% points of ${sourceList(range.rangeSources)}.`,
    source: sourceList(range.rangeSources),
    valueCount: range.valueCount
  };
}

function sourceName(source: TypicalShiftSourceId): string {
  return TYPICAL_SHIFT_SOURCE_NAMES[source];
}

function sourceList(sources: readonly TypicalShiftSourceId[]): string {
  return sources.map(sourceName).join(" and ");
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}
