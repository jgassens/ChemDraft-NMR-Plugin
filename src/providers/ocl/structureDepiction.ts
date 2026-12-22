import * as OCL from "openchemlib";

import type { NmrStructureAtom, NmrStructureBond, NmrStructureDepiction } from "../../domain/contracts";
import { isDeuterium } from "./hydrogenIsotopes";

/**
 * Build a chemistry-agnostic 2D depiction (indexed atom points + bond lines) from the predictor's
 * OpenChemLib molecule, for the desktop's interactive linked figure (ADR-0015). Atom indices are the
 * molecule's own indices — identical to those used in resonance `atomRefs` — so the panel cross-links
 * peaks to atoms with no re-derivation and no second molecule build.
 *
 * Coordinates are invented for a clean, non-overlapping 2D layout (SMILES input carries none, like
 * ChemDraw's own ChemNMR output structure). Returns `undefined` if there is nothing to draw or layout
 * fails, so a prediction never depends on depiction succeeding. This module carries the only runtime
 * OpenChemLib import on the depiction path; it is reachable solely through `OclHosePredictor`, which
 * the desktop loads lazily / in the worker, so it stays out of the main bundle (see ADR-0014/M10).
 */
export function buildStructureDepiction(molecule: OCL.Molecule): NmrStructureDepiction | undefined {
  const layout = layOutCopy(molecule);
  if (!layout) {
    return undefined;
  }
  const atomCount = molecule.getAllAtoms();

  const atoms = Array.from({ length: atomCount }, (_unused, atom): NmrStructureAtom => {
    const deuterium = isDeuterium(molecule, atom);
    const depicted: NmrStructureAtom = {
      index: atom,
      x: round(layout.getAtomX(atom)),
      y: round(layout.getAtomY(atom)),
      element: deuterium ? "D" : OCL.Molecule.cAtomLabel[molecule.getAtomicNo(atom)] ?? `Z${molecule.getAtomicNo(atom)}`
    };
    // Charge, radical and isotope travel with the atom so the drawing can show them; a depiction
    // that drops them misrepresents the structure (e.g. pyridine N-oxide drawn as neutral N and O).
    const charge = molecule.getAtomCharge(atom);
    if (charge !== 0) depicted.charge = charge;
    const radical = radicalState(molecule.getAtomRadical(atom));
    if (radical) depicted.radical = radical;
    const mass = molecule.getAtomMass(atom);
    if (mass !== 0 && !deuterium) depicted.isotopeMass = mass;
    return depicted;
  });

  const bonds: NmrStructureBond[] = [];
  for (let bond = 0; bond < molecule.getAllBonds(); bond += 1) {
    const order = molecule.getBondOrder(bond);
    bonds.push({
      from: molecule.getBondAtom(0, bond),
      to: molecule.getBondAtom(1, bond),
      // Clamp to single/double/triple; aromatic/other orders render as single lines.
      order: order >= 1 && order <= 3 ? order : 1
    });
  }

  return { atoms, bonds };
}

/**
 * Lay out a copy of the molecule, never the caller's molecule. OpenChemLib's default layout deletes
 * ordinary explicit hydrogens (which sit at the end of the atom list), so the copy is laid out with
 * `keepHydrogens`, which keeps a drawn N-H as an atom with its bond. The layout is used only if it
 * describes exactly the input's atoms and bonds with the same numbers (element, charge, mass, radical
 * and bond partners equal index by index, a bond's two ends in either order) and every coordinate is
 * finite; otherwise there is no depiction, because an atom that was removed or renumbered would be
 * a ghost in the drawing.
 */
function layOutCopy(molecule: OCL.Molecule): OCL.Molecule | undefined {
  const atomCount = molecule.getAllAtoms();
  if (atomCount === 0) {
    return undefined;
  }
  try {
    const copy = new OCL.Molecule(0, 0);
    molecule.copyMolecule(copy);
    copy.inventCoordinates({ keepHydrogens: true });
    if (!sameTopology(molecule, copy)) {
      return undefined;
    }
    for (let atom = 0; atom < atomCount; atom += 1) {
      if (!Number.isFinite(copy.getAtomX(atom)) || !Number.isFinite(copy.getAtomY(atom))) {
        return undefined;
      }
    }
    return copy;
  } catch {
    return undefined;
  }
}

function sameTopology(expected: OCL.Molecule, actual: OCL.Molecule): boolean {
  if (expected.getAllAtoms() !== actual.getAllAtoms() || expected.getAllBonds() !== actual.getAllBonds()) {
    return false;
  }
  for (let atom = 0; atom < expected.getAllAtoms(); atom += 1) {
    if (
      expected.getAtomicNo(atom) !== actual.getAtomicNo(atom) ||
      expected.getAtomCharge(atom) !== actual.getAtomCharge(atom) ||
      expected.getAtomMass(atom) !== actual.getAtomMass(atom) ||
      expected.getAtomRadical(atom) !== actual.getAtomRadical(atom)
    ) {
      return false;
    }
  }
  // A bond must keep its index and order, but its two ends are compared as an unordered pair: when the
  // layout moves a stereo wedge onto another bond it may write that bond the other way round (the wedge
  // must start at the stereo center), which is the same bond. Bond list order is still checked index by
  // index; OpenChemLib's layout was not seen to reorder bonds, and a reordered list is refused.
  for (let bond = 0; bond < expected.getAllBonds(); bond += 1) {
    const from = expected.getBondAtom(0, bond);
    const to = expected.getBondAtom(1, bond);
    const actualFrom = actual.getBondAtom(0, bond);
    const actualTo = actual.getBondAtom(1, bond);
    const sameEnds = (from === actualFrom && to === actualTo) || (from === actualTo && to === actualFrom);
    if (!sameEnds || expected.getBondOrder(bond) !== actual.getBondOrder(bond)) {
      return false;
    }
  }
  return true;
}

function radicalState(radical: number): NmrStructureAtom["radical"] {
  if (radical === OCL.Molecule.cAtomRadicalStateD) return "doublet";
  if (radical === OCL.Molecule.cAtomRadicalStateT) return "triplet";
  if (radical === OCL.Molecule.cAtomRadicalStateS) return "singlet";
  return undefined;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
