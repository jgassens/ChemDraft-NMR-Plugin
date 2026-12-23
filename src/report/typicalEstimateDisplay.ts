import { isTypicalEstimated, type NmrResonance } from "../domain/contracts";

export interface TypicalEstimateDisplayGroup {
  resonance: NmrResonance;
  mergedResonanceCount: number;
}

export function groupTypicalEstimates(resonances: readonly NmrResonance[]): TypicalEstimateDisplayGroup[] {
  const groups: TypicalEstimateDisplayGroup[] = [];
  const byIdentity = new Map<string, TypicalEstimateDisplayGroup>();
  for (const resonance of resonances) {
    const identity = typicalEstimateIdentity(resonance);
    const existing = identity === undefined ? undefined : byIdentity.get(identity);
    if (!existing) {
      const group = { resonance, mergedResonanceCount: 1 };
      groups.push(group);
      if (identity !== undefined) byIdentity.set(identity, group);
      continue;
    }
    const previous = existing.resonance;
    existing.resonance = {
      ...previous,
      atomRefs: [...previous.atomRefs, ...resonance.atomRefs].sort((a, b) => a.sourceAtomIndex - b.sourceAtomIndex),
      equivalentNuclei: atomCount(previous) + atomCount(resonance),
      flags: [...new Set([...previous.flags, ...resonance.flags])]
    };
    existing.mergedResonanceCount += 1;
  }
  return groups;
}

export function typicalEstimateLabel(
  resonance: NmrResonance,
  mergedResonanceCount = 1
): string {
  const format = (value: number) => value.toFixed(resonance.nucleus === "1H" ? 1 : 0);
  const range = resonance.range
    ? ` (${format(resonance.range.lowPpm)} to ${format(resonance.range.highPpm)})`
    : "";
  const count = mergedResonanceCount > 1 ? ` ×${atomCount(resonance)}` : "";
  return `est. ${format(resonance.deltaPpm)}${range}${count}`;
}

function typicalEstimateIdentity(resonance: NmrResonance): string | undefined {
  if (!isTypicalEstimated(resonance) || resonance.estimateKind === undefined) return undefined;
  return JSON.stringify([
    resonance.nucleus,
    resonance.estimateKind,
    resonance.deltaPpm,
    resonance.range?.lowPpm ?? null,
    resonance.range?.highPpm ?? null,
    resonance.basis ?? ""
  ]);
}

function atomCount(resonance: NmrResonance): number {
  if (resonance.equivalentNuclei !== undefined) return resonance.equivalentNuclei;
  if (resonance.atomRefs.length === 0) return 1;
  return resonance.atomRefs.reduce((sum, ref) => sum + (ref.equivalentCount ?? 1), 0);
}
