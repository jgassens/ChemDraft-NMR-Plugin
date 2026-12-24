import { PluginPanelReportSchema } from "@chemdraft/plugin-api";
import * as OCL from "openchemlib";
import { describe, expect, it } from "vitest";

import type { NmrStructureDepiction } from "../domain/contracts";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { buildStructureDepiction } from "../providers/ocl/structureDepiction";
import { composePredictionReport } from "../report/composePredictionReport";

interface DrawnAtom {
  symbol: string;
  x: number;
  y: number;
  charge?: number;
  /** Written as an `M  ISO` line (a deuterium is "H" with mass 2). */
  mass?: number;
}

/** A drawn single bond: 1-based atom numbers and an optional V2000 stereo code (1 is a wedge). */
type DrawnBond = readonly [number, number] | readonly [number, number, number];

/** A V2000 molfile in atom-list order with host-style coordinates hundreds of units from the origin
 * (a drawing is a few units wide), so a stray atom at raw input coordinates is easy to detect. */
function molfile(atoms: readonly DrawnAtom[], bonds: readonly DrawnBond[]): string {
  const pad = (value: number | string, width: number) => String(value).padStart(width);
  const lines = ["", "  test", "", `${pad(atoms.length, 3)}${pad(bonds.length, 3)}  0  0  0  0  0  0  0  0999 V2000`];
  for (const atom of atoms) {
    const charge = atom.charge ? ({ 1: 3, 2: 2, 3: 1, [-1]: 5, [-2]: 6, [-3]: 7 } as Record<number, number>)[atom.charge] ?? 0 : 0;
    lines.push(`${atom.x.toFixed(4).padStart(10)}${atom.y.toFixed(4).padStart(10)}${(0).toFixed(4).padStart(10)} ${atom.symbol.padEnd(3)} 0${pad(charge, 3)}  0  0  0  0  0  0  0  0  0  0`);
  }
  for (const [from, to, stereo = 0] of bonds) lines.push(`${pad(from, 3)}${pad(to, 3)}  1${pad(stereo, 3)}`);
  atoms.forEach((atom, index) => {
    if (atom.mass) lines.push(`M  ISO  1 ${pad(index + 1, 3)} ${pad(atom.mass, 3)}`);
  });
  lines.push("M  END", "");
  return lines.join("\n");
}

// N-methylethylamine, CH3-CH2-NH-CH3, with the N-H hydrogen drawn as an atom.
const amineAtoms: DrawnAtom[] = [
  { symbol: "C", x: 500, y: 700 },
  { symbol: "C", x: 501, y: 700.5 },
  { symbol: "N", x: 502, y: 700 },
  { symbol: "C", x: 503, y: 700.5 },
  { symbol: "H", x: 502, y: 699 }
];
const amineBonds = [[1, 2], [2, 3], [3, 4], [3, 5]] as const;

/** Same amine, but the N-H hydrogen is atom 2 of 5 in the molfile, in the middle of the list. */
const middleHydrogenAtoms: DrawnAtom[] = [
  { symbol: "C", x: 500, y: 700 },
  { symbol: "H", x: 502, y: 699 },
  { symbol: "C", x: 501, y: 700.5 },
  { symbol: "N", x: 502, y: 700 },
  { symbol: "C", x: 503, y: 700.5 }
];
const middleHydrogenBonds = [[1, 3], [3, 4], [4, 5], [4, 2]] as const;

/** CH3-C(Cl)(F)Br with a wedge on the C-CH3 bond (5-1). OpenChemLib's layout moves the wedge to the
 * C-F bond and writes that bond the other way round, F-C becoming C-F, at the same bond index. */
const wedgeAtoms: DrawnAtom[] = [
  { symbol: "C", x: 99, y: 100.2 },
  { symbol: "Cl", x: 99.85, y: 101.3 },
  { symbol: "F", x: 101, y: 100.15 },
  { symbol: "Br", x: 100.25, y: 99 },
  { symbol: "C", x: 100, y: 100 }
];
const wedgeBonds = [[5, 1, 1], [2, 5], [3, 5], [4, 5]] as const;

function parse(text: string): OCL.Molecule {
  return OCL.Molecule.fromMolfile(text);
}

/** Everything about the atoms and bonds that the depiction is meant to preserve, by index. */
function topology(molecule: OCL.Molecule) {
  const atoms = Array.from({ length: molecule.getAllAtoms() }, (_unused, atom) => [
    molecule.getAtomicNo(atom),
    molecule.getAtomCharge(atom),
    molecule.getAtomMass(atom)
  ]);
  const bonds = Array.from({ length: molecule.getAllBonds() }, (_unused, bond) => [
    molecule.getBondAtom(0, bond),
    molecule.getBondAtom(1, bond),
    molecule.getBondOrder(bond)
  ]);
  return { atoms, bonds };
}

function neighbors(depiction: NmrStructureDepiction, atom: number): number[] {
  return depiction.bonds
    .filter((bond) => bond.from === atom || bond.to === atom)
    .map((bond) => (bond.from === atom ? bond.to : bond.from))
    .sort((a, b) => a - b);
}

function moleculeNeighbors(molecule: OCL.Molecule, atom: number): number[] {
  return Array.from({ length: molecule.getAllConnAtoms(atom) }, (_unused, index) => molecule.getConnAtom(atom, index))
    .sort((a, b) => a - b);
}

/** The depiction is exactly the molecule: same atom count, element, charge and bond partners at every
 * index, finite coordinates from one compact layout, and no atom stranded at the input coordinates. */
function expectDepictsExactly(molecule: OCL.Molecule, depiction: NmrStructureDepiction | undefined) {
  expect(depiction).toBeDefined();
  const drawing = depiction as NmrStructureDepiction;
  expect(drawing.atoms).toHaveLength(molecule.getAllAtoms());
  expect(drawing.bonds).toHaveLength(molecule.getAllBonds());
  drawing.atoms.forEach((atom, index) => {
    expect(atom.index).toBe(index);
    const deuterium = molecule.getAtomicNo(index) === 1 && molecule.getAtomMass(index) === 2;
    expect(atom.element).toBe(deuterium ? "D" : OCL.Molecule.cAtomLabel[molecule.getAtomicNo(index)]);
    expect(atom.charge ?? 0).toBe(molecule.getAtomCharge(index));
    expect(Number.isFinite(atom.x) && Number.isFinite(atom.y)).toBe(true);
    expect(neighbors(drawing, index)).toEqual(moleculeNeighbors(molecule, index));
  });
  drawing.bonds.forEach((bond, index) => {
    expect(bond.from).toBe(molecule.getBondAtom(0, index));
    expect(bond.to).toBe(molecule.getBondAtom(1, index));
  });
  // A bonded drawing a few units wide: nothing may sit hundreds of units away from the rest.
  const xs = drawing.atoms.map((atom) => atom.x);
  const ys = drawing.atoms.map((atom) => atom.y);
  expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(20);
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(20);
  // Every atom is bonded to something: a ghost atom has no bond.
  if (drawing.atoms.length > 1) {
    drawing.atoms.forEach((atom) => expect(neighbors(drawing, atom.index).length).toBeGreaterThan(0));
  }
}

describe("buildStructureDepiction with drawn hydrogens", () => {
  it("keeps a drawn N-H as an atom with its bond and no ghost", () => {
    const molecule = parse(molfile(amineAtoms, amineBonds));
    expect(molecule.getAllAtoms()).toBe(5);
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    const hydrogen = depiction!.atoms.find((atom) => atom.element === "H")!;
    expect(neighbors(depiction!, hydrogen.index)).toHaveLength(1);
    expect(depiction!.atoms[neighbors(depiction!, hydrogen.index)[0]].element).toBe("N");
  });

  it("keeps the numbering when OpenChemLib moves a hydrogen from the middle of the molfile list", () => {
    const molecule = parse(molfile(middleHydrogenAtoms, middleHydrogenBonds));
    // OCL reorders on parse: the hydrogen moves to the end and the carbons are renumbered too, so
    // the molfile's atom 3 (the CH2) is no longer atom 2 of the molecule.
    expect(molecule.getAtomicNo(molecule.getAllAtoms() - 1)).toBe(1);
    expect([0, 1, 2, 3].map((atom) => molecule.getAtomicNo(atom))).toEqual([6, 6, 6, 7]);
    expect(molecule.getAtomX(1)).not.toBeCloseTo(501, 0);
    const before = topology(molecule);
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    expect(topology(molecule)).toEqual(before);
    expect(depiction!.atoms.map((atom) => atom.element)).toEqual(["C", "C", "C", "N", "H"]);
    // The N is atom 3 and carries the CH2 (2), the N-methyl (1) and the hydrogen (4).
    expect(neighbors(depiction!, 3)).toEqual([1, 2, 4]);
  });

  it("keeps two drawn hydrogens", () => {
    // CH3-NH2 with both N-H hydrogens drawn, the first in the middle of the list.
    const atoms: DrawnAtom[] = [
      { symbol: "C", x: 400, y: 100 },
      { symbol: "H", x: 402, y: 99 },
      { symbol: "N", x: 401, y: 100.5 },
      { symbol: "H", x: 402, y: 101 }
    ];
    const molecule = parse(molfile(atoms, [[1, 3], [3, 2], [3, 4]]));
    expect(molecule.getAllAtoms()).toBe(4);
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    expect(depiction!.atoms.filter((atom) => atom.element === "H")).toHaveLength(2);
  });

  it("keeps a hydrogen on a metal beside a drawn N-H", () => {
    const atoms: DrawnAtom[] = [
      { symbol: "Fe", x: 600, y: 300 },
      { symbol: "H", x: 601, y: 301 },
      { symbol: "N", x: 602, y: 300 },
      { symbol: "C", x: 603, y: 300.5 },
      { symbol: "H", x: 602, y: 299 }
    ];
    const molecule = parse(molfile(atoms, [[1, 2], [1, 3], [3, 4], [3, 5]]));
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    expect(depiction!.atoms.filter((atom) => atom.element === "H")).toHaveLength(2);
    const iron = depiction!.atoms.find((atom) => atom.element === "Fe")!;
    expect(neighbors(depiction!, iron.index).map((index) => depiction!.atoms[index].element).sort()).toEqual(["H", "N"]);
  });

  it("labels a drawn deuterium D without an isotope mass", () => {
    const atoms: DrawnAtom[] = [
      { symbol: "C", x: 300, y: 50 },
      { symbol: "O", x: 301, y: 50.5 },
      { symbol: "H", x: 302, y: 50, mass: 2 }
    ];
    const molecule = parse(molfile(atoms, [[1, 2], [2, 3]]));
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    const deuterium = depiction!.atoms.find((atom) => atom.element === "D")!;
    expect(deuterium).toBeDefined();
    expect(deuterium.isotopeMass).toBeUndefined();
    expect(neighbors(depiction!, deuterium.index)).toHaveLength(1);
  });

  it("carries charges on drawn atoms", () => {
    const atoms: DrawnAtom[] = [
      { symbol: "C", x: 100, y: 100 },
      { symbol: "N", x: 101, y: 100.5, charge: 1 },
      { symbol: "H", x: 101, y: 99 },
      { symbol: "O", x: 102, y: 100, charge: -1 }
    ];
    const molecule = parse(molfile(atoms, [[1, 2], [2, 3], [2, 4]]));
    const depiction = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, depiction);
    expect(depiction!.atoms.filter((atom) => atom.charge).map((atom) => [atom.element, atom.charge])).toEqual([
      ["N", 1],
      ["O", -1]
    ]);
  });

  it("does not modify the caller's molecule", () => {
    for (const text of [molfile(amineAtoms, amineBonds), molfile(middleHydrogenAtoms, middleHydrogenBonds)]) {
      const molecule = parse(text);
      const before = { topology: topology(molecule), molfile: molecule.toMolfile() };
      buildStructureDepiction(molecule);
      expect(topology(molecule)).toEqual(before.topology);
      expect(molecule.toMolfile()).toBe(before.molfile);
    }
  });
});

describe("buildStructureDepiction without explicit hydrogens", () => {
  // Recorded from the implementation before the drawn-hydrogen fix: output must not change.
  it("is identical to the previous output for N-methylethylamine from SMILES", () => {
    expect(buildStructureDepiction(OCL.Molecule.fromSmiles("CCNC"))).toEqual({
      atoms: [
        { index: 0, x: 2.598, y: 0, element: "C" },
        { index: 1, x: 1.732, y: 0.5, element: "C" },
        { index: 2, x: 0.866, y: 0, element: "N" },
        { index: 3, x: 0, y: 0.5, element: "C" }
      ],
      bonds: [
        { from: 0, to: 1, order: 1 },
        { from: 1, to: 2, order: 1 },
        { from: 2, to: 3, order: 1 }
      ]
    });
  });

  it("is identical to the previous output for a charged molecule", () => {
    expect(buildStructureDepiction(OCL.Molecule.fromSmiles("C[N+](C)(C)[O-]"))).toEqual({
      atoms: [
        { index: 0, x: 1.732, y: 0.5, element: "C" },
        { index: 1, x: 0.866, y: 0, element: "N", charge: 1 },
        { index: 2, x: 0.866, y: -1, element: "C" },
        { index: 3, x: 0.866, y: 1, element: "C" },
        { index: 4, x: 0, y: 0.5, element: "O", charge: -1 }
      ],
      bonds: [
        { from: 0, to: 1, order: 1 },
        { from: 1, to: 2, order: 1 },
        { from: 1, to: 3, order: 1 },
        { from: 1, to: 4, order: 1 }
      ]
    });
  });

  it("is identical to the previous output for benzene", () => {
    expect(buildStructureDepiction(OCL.Molecule.fromSmiles("c1ccccc1"))).toEqual({
      atoms: [
        { index: 0, x: 0, y: 0, element: "C" },
        { index: 1, x: 0, y: 1, element: "C" },
        { index: 2, x: 0.866, y: 1.5, element: "C" },
        { index: 3, x: 1.732, y: 1, element: "C" },
        { index: 4, x: 1.732, y: -0, element: "C" },
        { index: 5, x: 0.866, y: -0.5, element: "C" }
      ],
      bonds: [
        { from: 0, to: 1, order: 2 },
        { from: 1, to: 2, order: 1 },
        { from: 2, to: 3, order: 2 },
        { from: 3, to: 4, order: 1 },
        { from: 4, to: 5, order: 2 },
        { from: 0, to: 5, order: 1 }
      ]
    });
  });

  it("returns undefined for an empty molecule", () => {
    expect(buildStructureDepiction(new OCL.Molecule(0, 0))).toBeUndefined();
  });
});

describe("a prediction's depiction", () => {
  const predictor = new OclHosePredictor({ now: () => "t" });
  const options = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true };
  const value = molfile(middleHydrogenAtoms, middleHydrogenBonds);
  const predictFrom = (text: string) =>
    predictor.predict({ structure: { format: "molfile-v2000", value: text }, nuclei: ["13C"], options, sourceFingerprint: "fp" });
  const predict = () => predictFrom(value);
  /** The elements bonded to an atom in the drawing, sorted, e.g. ["C", "N"] for the N-CH2. */
  const neighborElements = (depiction: NmrStructureDepiction, atom: number) =>
    neighbors(depiction, atom).map((index) => depiction.atoms[index].element).sort();

  it("puts every 13C atomRef on a carbon with the right neighbors", async () => {
    const result = await predict();
    const depiction = result.depiction!;
    const molecule = parse(value);
    expectDepictsExactly(molecule, depiction);
    const refs = result.resonances.flatMap((resonance) => resonance.atomRefs);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(depiction.atoms[ref.sourceAtomIndex].element).toBe("C");
      expect(neighbors(depiction, ref.sourceAtomIndex)).toEqual(moleculeNeighbors(molecule, ref.sourceAtomIndex));
    }
    // Whatever the numbering, exactly one carbon is the N-methyl (one neighbor, the N) and the
    // carbon bonded to it is the CH2: the 13C atomRefs point at the right atoms.
    const nitrogen = depiction.atoms.find((atom) => atom.element === "N")!.index;
    const refAtoms = refs.map((ref) => ref.sourceAtomIndex).sort((a, b) => a - b);
    expect(refAtoms).toEqual(depiction.atoms.filter((atom) => atom.element === "C").map((atom) => atom.index));
    const nitrogenCarbons = neighbors(depiction, nitrogen).filter((atom) => depiction.atoms[atom].element === "C");
    expect(nitrogenCarbons).toHaveLength(2);
    const methylCarbons = nitrogenCarbons.filter((atom) => neighbors(depiction, atom).length === 1);
    expect(methylCarbons).toHaveLength(1);
    // Each signal points at its own site, so swapping two signals' atoms fails. By shift: C-CH3
    // (about 15 ppm) < N-CH3 (about 36) < N-CH2 (about 38 to 45).
    const signals = [...result.resonances].sort((a, b) => a.deltaPpm - b.deltaPpm);
    expect(signals).toHaveLength(3);
    const sites = signals.map((signal) => {
      expect(signal.atomRefs).toHaveLength(1);
      return neighborElements(depiction, signal.atomRefs[0].sourceAtomIndex);
    });
    expect(sites).toEqual([["C"], ["N"], ["C", "N"]]);
    // The C-CH3's carbon neighbor is the N-CH2, and the N-CH3 and N-CH2 share the nitrogen.
    const [ethylMethyl, nitrogenMethyl, methylene] = signals.map((signal) => signal.atomRefs[0].sourceAtomIndex);
    expect(neighbors(depiction, ethylMethyl)).toEqual([methylene]);
    expect(neighbors(depiction, nitrogenMethyl)).toEqual([nitrogen]);
    expect(neighbors(depiction, methylene)).toEqual([ethylMethyl, nitrogen].sort((a, b) => a - b));
  });

  it("keeps the depiction when the layout writes a wedged bond's ends the other way round", async () => {
    const wedgeValue = molfile(wedgeAtoms, wedgeBonds);
    const molecule = parse(wedgeValue);
    const before = topology(molecule);
    const direct = buildStructureDepiction(molecule);
    expectDepictsExactly(molecule, direct);
    expect(topology(molecule)).toEqual(before);

    const result = await predictFrom(wedgeValue);
    const depiction = result.depiction!;
    expectDepictsExactly(molecule, depiction);
    expect(depiction.atoms).toHaveLength(5);
    expect(depiction.bonds).toHaveLength(4);
    expect(depiction.atoms.map((atom) => atom.element).sort()).toEqual(["Br", "C", "C", "Cl", "F"]);
    // Both 13C peaks keep their atom links: the CH3 (bonded only to the quaternary carbon) and the
    // quaternary carbon (bonded to Br, C, Cl, F), by shift CH3 < C(Cl)(F)Br.
    const signals = [...result.resonances].sort((a, b) => a.deltaPpm - b.deltaPpm);
    expect(signals).toHaveLength(2);
    const sites = signals.map((signal) => {
      expect(signal.atomRefs).toHaveLength(1);
      const atom = signal.atomRefs[0].sourceAtomIndex;
      expect(depiction.atoms[atom].element).toBe("C");
      return neighborElements(depiction, atom);
    });
    expect(sites).toEqual([["C"], ["Br", "C", "Cl", "F"]]);
    const [methyl, quaternary] = signals.map((signal) => signal.atomRefs[0].sourceAtomIndex);
    expect(neighbors(depiction, methyl)).toEqual([quaternary]);
  });

  it("still passes the host panel schema through composePredictionReport", async () => {
    const result = await predict();
    const report = composePredictionReport(
      { objectId: "m1", structureFormat: "molfile-v2000", structure: value, sourceFingerprint: "fp" },
      result
    );
    const parsed = PluginPanelReportSchema.safeParse(report);
    expect(parsed.success).toBe(true);
    expect(JSON.stringify(report)).toContain("\"kind\":\"linkedFigure\"");
  });
});
