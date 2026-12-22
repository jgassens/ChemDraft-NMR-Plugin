import type * as OCL from "openchemlib";

import type { NmrModelTier, NmrPredictionResult, NmrResonance } from "../domain/contracts";
import { isRuleEstimated } from "../domain/contracts";
import { countedMetalAtoms, isMetalAtomicNumber, METAL_NOTICE_PREFIX, NEAR_METAL_FLAG } from "../domain/metals";
import { NmrWarningCodes } from "../domain/warnings";
import { f19HoseTier } from "../providers/gnn/f19/hoseTable";

/** Bonds from the nearest metal within which a signal gets the lowest tier. */
export const METAL_LOWEST_TIER_BONDS = 3;
/** Bonds from the nearest metal within which a signal's tier is at most medium. */
export const METAL_MEDIUM_TIER_BONDS = 5;
export const SEPARATE_RING_NOTICE =
  " An unsaturated ring drawn next to the metal but not bonded to it is predicted as a free molecule.";

const TIER_RANK: Readonly<Record<NmrModelTier, number>> = { low: 0, medium: 1, high: 2 };

/**
 * Honest tiers next to a metal: a step after the predictor's own tiers (the frozen `gnnTier` and the
 * HOSE match tiers are not touched). It never changes a value and never raises a tier.
 *
 * For a structure with a metal (`domain/metals.ts`), the heavy atom carrying a signal (the carbon,
 * phosphorus or fluorine itself; the host atom of a ¹H signal) is measured in bonds from the nearest
 * metal, taking the nearest member of a class:
 * - within 3 bonds the tier is low;
 * - at 4 or 5 bonds it is at most medium;
 * - a signal of a separate fragment that has an unsaturated ring and no metal of its own (a π ligand
 *   drawn beside the metal) is low, and the metal notice says so once.
 * A GNN value's `tier` is lowered in place. A HOSE value, whose tier the report derives from its match
 * sphere and population, carries the lowered tier in `tier` only when the cap lowers it. A lowered
 * signal gets the flag `near-metal` (the report then says "near a metal"). A rule estimate claims no
 * tier and is left as it is. A structure without a metal returns `result` itself.
 */
export function applyMetalProximityTiers(result: NmrPredictionResult, molecule: OCL.Molecule): NmrPredictionResult {
  const metals = countedMetalAtoms(molecule);
  if (metals.length === 0) return result;

  const distance = bondDistances(molecule, metals, METAL_MEDIUM_TIER_BONDS);
  const separateRing = separateRingFragmentAtoms(molecule);
  let separateRingSignal = false;

  const resonances = result.resonances.map((resonance) => {
    const atoms = resonance.atomRefs.map((ref) => ref.sourceAtomIndex);
    const inSeparateRing = atoms.some((atom) => separateRing.has(atom));
    if (inSeparateRing) separateRingSignal = true;
    const nearest = Math.min(...atoms.map((atom) => distance.get(atom) ?? Infinity));
    const cap: NmrModelTier | undefined =
      inSeparateRing || nearest <= METAL_LOWEST_TIER_BONDS ? "low"
      : nearest <= METAL_MEDIUM_TIER_BONDS ? "medium"
      : undefined;
    return cap ? capTier(resonance, cap) : resonance;
  });

  const warnings = separateRingSignal
    ? result.warnings.map((warning) =>
        warning.code === NmrWarningCodes.UnsupportedElement &&
        warning.message.startsWith(METAL_NOTICE_PREFIX) &&
        !warning.message.includes(SEPARATE_RING_NOTICE)
          ? { ...warning, message: noticeWithSeparateRing(warning.message) }
          : warning
      )
    : result.warnings;

  return { ...result, resonances, warnings };
}

function capTier(resonance: NmrResonance, cap: NmrModelTier): NmrResonance {
  if (isRuleEstimated(resonance)) return resonance;
  const current = resonance.tier ?? hoseMatchTier(resonance);
  if (current === undefined || TIER_RANK[current] <= TIER_RANK[cap]) return resonance;
  return { ...resonance, tier: cap, flags: [...resonance.flags, NEAR_METAL_FLAG] };
}

/** The match tier the report gives a HOSE value without a tier of its own (`f19HoseTier` restates it). */
function hoseMatchTier(resonance: NmrResonance): NmrModelTier | undefined {
  const sphere = resonance.evidence?.matchedSphere;
  const sampleCount = resonance.evidence?.sampleCount;
  if (resonance.evidence?.method !== "hose-fragment" || sphere === undefined || sampleCount === undefined) return undefined;
  return f19HoseTier(sphere, sampleCount);
}

/** The metal sentences, then the separate-ring sentence, then any general unsupported-element text. */
function noticeWithSeparateRing(message: string): string {
  const generalStart = message.indexOf(" Unsupported element(s) ");
  return generalStart < 0
    ? `${message}${SEPARATE_RING_NOTICE}`
    : `${message.slice(0, generalStart)}${SEPARATE_RING_NOTICE}${message.slice(generalStart)}`;
}

/** Shortest path in bonds from any of `sources`, over every bond (dative and explicit-H included). */
function bondDistances(molecule: OCL.Molecule, sources: readonly number[], maxBonds: number): Map<number, number> {
  const neighbors = adjacency(molecule);
  const distance = new Map<number, number>(sources.map((atom) => [atom, 0]));
  let frontier = [...sources];
  for (let bonds = 1; bonds <= maxBonds && frontier.length > 0; bonds += 1) {
    const next: number[] = [];
    for (const atom of frontier) {
      for (const neighbor of neighbors[atom]) {
        if (distance.has(neighbor)) continue;
        distance.set(neighbor, bonds);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return distance;
}

/** Atoms of fragments that contain no metal atom and have an unsaturated ring (an aromatic ring bond
 *  or a ring multiple bond). Fragments are connected by every bond, dative bonds included. */
function separateRingFragmentAtoms(molecule: OCL.Molecule): Set<number> {
  const neighbors = adjacency(molecule);
  const fragment = Array<number>(molecule.getAllAtoms()).fill(-1);
  let count = 0;
  for (let start = 0; start < molecule.getAllAtoms(); start += 1) {
    if (fragment[start] >= 0) continue;
    fragment[start] = count;
    const pending = [start];
    while (pending.length > 0) {
      const atom = pending.pop()!;
      for (const neighbor of neighbors[atom]) {
        if (fragment[neighbor] < 0) {
          fragment[neighbor] = count;
          pending.push(neighbor);
        }
      }
    }
    count += 1;
  }
  const hasMetal = new Set<number>();
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (isMetalAtomicNumber(molecule.getAtomicNo(atom))) hasMetal.add(fragment[atom]);
  }
  const unsaturatedRing = new Set<number>();
  for (let bond = 0; bond < molecule.getAllBonds(); bond += 1) {
    if (!molecule.isRingBond(bond)) continue;
    if (molecule.isAromaticBond(bond) || molecule.getBondOrder(bond) >= 2) {
      unsaturatedRing.add(fragment[molecule.getBondAtom(0, bond)]);
    }
  }
  const atoms = new Set<number>();
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (unsaturatedRing.has(fragment[atom]) && !hasMetal.has(fragment[atom])) atoms.add(atom);
  }
  return atoms;
}

function adjacency(molecule: OCL.Molecule): number[][] {
  const neighbors: number[][] = Array.from({ length: molecule.getAllAtoms() }, () => []);
  for (let bond = 0; bond < molecule.getAllBonds(); bond += 1) {
    const first = molecule.getBondAtom(0, bond);
    const second = molecule.getBondAtom(1, bond);
    neighbors[first].push(second);
    neighbors[second].push(first);
  }
  return neighbors;
}
