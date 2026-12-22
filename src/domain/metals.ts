import type * as OCL from "openchemlib";

/**
 * The plugin's one metal test, used by structure normalization (no invented hydrogen on a
 * metal-bound donor atom) and by the tier step next to a metal (`application/metalProximity.ts`).
 *
 * Metals are all elements left of the metalloid staircase: the alkali and alkaline-earth metals, the
 * d- and f-block, and Al, Ga, In, Sn, Tl, Pb, Bi, Po and the superheavy p-block metals (Nh–Lv). The
 * metalloids B, Si, Ge, As, Sb and Te, and At, are not metals here.
 *
 * THE RULE. A structure "has a metal" when it has a metal atom that
 *   - has at least one bond (of any type, a dative metal-ligand bond included), or
 *   - is a d- or f-block metal (a transition metal, lanthanide or actinide), bonded or not.
 * A plain counter-ion drawn without a bond (Na⁺, K⁺, Li⁺, Mg²⁺, Ca²⁺, Al³⁺ beside an anion) does not
 * count: sodium benzoate is predicted exactly as an organic salt. An unbonded transition metal does
 * count, because a π-bound ligand is often drawn unattached beside it.
 */

const METALLOIDS_AND_NONMETALS_BETWEEN_METALS = new Set([5, 14, 32, 33, 51, 52, 85]);

/** d-block (groups 3–12) and f-block atomic numbers. */
export function isTransitionMetalAtomicNumber(atomicNumber: number): boolean {
  return (
    (atomicNumber >= 21 && atomicNumber <= 30) ||
    (atomicNumber >= 39 && atomicNumber <= 48) ||
    (atomicNumber >= 57 && atomicNumber <= 80) ||
    (atomicNumber >= 89 && atomicNumber <= 112)
  );
}

export function isMetalAtomicNumber(atomicNumber: number): boolean {
  if (!Number.isInteger(atomicNumber) || atomicNumber < 3 || atomicNumber > 116) return false;
  if (METALLOIDS_AND_NONMETALS_BETWEEN_METALS.has(atomicNumber)) return false;
  return (
    atomicNumber === 3 || atomicNumber === 4 ||
    (atomicNumber >= 11 && atomicNumber <= 13) ||
    (atomicNumber >= 19 && atomicNumber <= 31) ||
    (atomicNumber >= 37 && atomicNumber <= 50) ||
    (atomicNumber >= 55 && atomicNumber <= 84) ||
    (atomicNumber >= 87 && atomicNumber <= 116)
  );
}

/** The metal atoms that make "the structure has a metal" true under THE RULE above, in index order. */
export function countedMetalAtoms(molecule: OCL.Molecule): number[] {
  const bonded = new Set<number>();
  for (let bond = 0; bond < molecule.getAllBonds(); bond += 1) {
    bonded.add(molecule.getBondAtom(0, bond));
    bonded.add(molecule.getBondAtom(1, bond));
  }
  const atoms: number[] = [];
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    const atomicNumber = molecule.getAtomicNo(atom);
    if (!isMetalAtomicNumber(atomicNumber)) continue;
    if (bonded.has(atom) || isTransitionMetalAtomicNumber(atomicNumber)) atoms.push(atom);
  }
  return atoms;
}

/** Opening of the unsupported-element notice for a structure with a metal (normalizeStructure writes
 *  it; the tier step finds the notice by it). */
export const METAL_NOTICE_PREFIX = "This predictor was not trained on ";

/** Flag of a signal whose tier the step next to a metal lowered; the report then says "near a metal". */
export const NEAR_METAL_FLAG = "near-metal";

/** "Pt", "Pd and Pt", "Fe, Pd and Pt". */
export function joinElementList(elements: readonly string[]): string {
  if (elements.length <= 1) return elements.join("");
  return `${elements.slice(0, -1).join(", ")} and ${elements[elements.length - 1]}`;
}
