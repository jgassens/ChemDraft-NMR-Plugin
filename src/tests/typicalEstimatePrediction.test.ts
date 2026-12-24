// @vitest-environment node
import * as OCL from "openchemlib";
import { describe, expect, it } from "vitest";

import { normalizeStructure } from "../application/normalizeStructure";
import { isTypicalEstimated, type NmrNucleus, type NmrPredictionRequest, type NmrPredictionResult } from "../domain/contracts";
import { isMetalAtomicNumber, METAL_BOUND_ESTIMATE_FLAG } from "../domain/metals";
import { NmrPredictionResultSchema } from "../domain/schemas";
import { composePredictionReport } from "../report/composePredictionReport";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import type { GnnModelProvider } from "../providers/gnn/runtime";
import type { CompiledNmrDatabase } from "../providers/ocl/localDatabase";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { prepareProductionLookup } from "../providers/ocl/productionLookup";
import { classifyTypicalShiftAtom, classifyTypicalShiftAtomWithoutMetal } from "../providers/typical/classifyAtom";
import {
  metalBoundRange,
  metalBoundTypicalShiftEstimate,
  typicalShiftEstimate
} from "../providers/typical/typicalShiftEstimate";
import { modelsFor } from "./workerHarness";

const OPTIONS = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true };
const unavailableModels: GnnModelProvider = {
  load: async (nucleus) => ({ status: "unavailable", reason: "missing", message: `no ${nucleus} model in this test` })
};

function request(value: string, nuclei: readonly NmrNucleus[]): NmrPredictionRequest {
  return { structure: { format: "smiles", value }, nuclei, options: OPTIONS };
}

function emptyDatabase(): CompiledNmrDatabase {
  return {
    provenance: {
      name: "empty", version: "1", source: "test", license: "test", attribution: "test", note: "test",
      structureCount: 0, entryCount: 0, nuclei: ["1H", "13C", "31P"], generatedAt: "t"
    },
    entries: {}
  };
}

function v2000(atoms: readonly string[], bonds: readonly (readonly [number, number, number])[]): string {
  const fixed = (value: number) => value.toFixed(4).padStart(10);
  const pad = (value: number) => String(value).padStart(3);
  return [
    "fixture", "  hand-written      2D", "",
    `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atoms.map((element, index) => `${fixed(index * 1.2)}${fixed((index % 2) * 0.7)}${fixed(0)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`),
    ...bonds.map(([a, b, order]) => `${pad(a)}${pad(b)}${pad(order)}  0`),
    "M  END"
  ].join("\n");
}

function ferroceneMolfile(): string {
  const atoms = ["Fe"];
  const bonds: [number, number, number][] = [];
  for (let ring = 0; ring < 2; ring += 1) {
    const first = atoms.length + 1;
    for (let index = 0; index < 5; index += 1) atoms.push("C");
    for (let index = 0; index < 5; index += 1) {
      bonds.push([first + index, first + ((index + 1) % 5), [2, 1, 2, 1, 1][index]]);
      bonds.push([1, first + index, 1]);
    }
  }
  return v2000(atoms, bonds);
}

describe("metal-bound typical estimates use the kind without the metal", () => {
  it("keeps a Pt methyl's CH3 position and widens its range to the nucleus-wide metal range", () => {
    const { molecule } = normalizeStructure({ format: "smiles", value: "C[Pt](Cl)Cl" });
    expect(classifyTypicalShiftAtom(molecule, 0, "13C")).toBe("metal-bound");
    expect(classifyTypicalShiftAtomWithoutMetal(molecule, 0, "13C")).toBe("sp3/CH3");
    expect(classifyTypicalShiftAtomWithoutMetal(molecule, 0, "1H")).toBe("on-C/sp3/CH3");

    const ordinary = typicalShiftEstimate("13C", "sp3/CH3");
    const wide = metalBoundRange("13C");
    const estimate = metalBoundTypicalShiftEstimate("13C", "sp3/CH3");
    expect(estimate.positionPpm).toBe(ordinary.positionPpm);
    expect(estimate.lowPpm).toBe(Math.min(ordinary.lowPpm, wide.lowPpm));
    expect(estimate.highPpm).toBe(Math.max(ordinary.highPpm, wide.highPpm));
    expect(estimate.basis).toContain("sp³ CH₃");
    expect(estimate.basis).toContain("wide range shown is for atoms bonded to a metal");
    expect(estimate.basis).toContain("real value can lie outside it");
    expect(estimate.basis).not.toContain("5% and 95%");
    expect(estimate.basis.match(/Typical value/g)).toHaveLength(1);
  });

  it("gives ferrocene 10 H and 10 C hand-set ring estimates", async () => {
    const structure = { format: "molfile-v2000" as const, value: ferroceneMolfile() };
    const { molecule } = normalizeStructure(structure);
    for (let atom = 1; atom <= 10; atom += 1) {
      expect(classifyTypicalShiftAtom(molecule, atom, "13C")).toBe("metal-ring/five-iron");
      expect(classifyTypicalShiftAtomWithoutMetal(molecule, atom, "13C")).toBe("aromatic/CH");
    }
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    const carbon = await predictor.predict({ structure, nuclei: ["13C"], options: OPTIONS });
    const proton = await predictor.predict({ structure, nuclei: ["1H"], options: OPTIONS });
    expect(carbon.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(10);
    expect(proton.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(10);
    for (const resonance of carbon.resonances) {
      expect(resonance).toMatchObject({
        source: "typical-estimate", estimateKind: "metal-ring/five-iron",
        deltaPpm: typicalShiftEstimate("13C", "metal-ring/five-iron").positionPpm
      });
    }
    for (const resonance of proton.resonances) {
      expect(resonance).toMatchObject({
        source: "typical-estimate", estimateKind: "metal-ring/five-iron",
        deltaPpm: typicalShiftEstimate("1H", "metal-ring/five-iron").positionPpm
      });
    }
    for (const resonance of [...carbon.resonances, ...proton.resonances]) {
      expect(resonance.flags).toContain(METAL_BOUND_ESTIMATE_FLAG);
      expect(resonance.basis).toContain(resonance.nucleus === "13C"
        ? "carbon of a five-membered ring bound to iron"
        : "hydrogen on a five-membered ring bound to iron");
      expect(resonance.tier).toBeUndefined();
    }
  });
});

describe("typical-estimate notices describe the displayed estimates", () => {
  it("uses one unnumbered notice with structured details", async () => {
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    const result = await predictor.predict(request("OC(=O)C(F)(F)F", ["1H", "13C", "19F"]));
    const notices = result.warnings.filter((warning) => warning.code === "NMR_TYPICAL_ESTIMATED");
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toMatch(/^Signals labeled est\. with a range are typical-value estimates/);
    expect(notices[0].message).toContain("not a match");
    expect(notices[0].message).not.toMatch(/\d/);
    expect(notices[0].details?.estimatedSignalCount).toBeGreaterThan(0);
    expect(notices[0].atomIndices).toEqual([...new Set(notices[0].atomIndices)].sort((a, b) => a - b));
  });

  it("counts ferrocene's merged display signal once in the structured details", async () => {
    const structure = { format: "molfile-v2000" as const, value: ferroceneMolfile() };
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" })
      .predict({ structure, nuclei: ["13C"], options: OPTIONS });
    const notice = result.warnings.find((warning) => warning.code === "NMR_TYPICAL_ESTIMATED");
    expect(result.resonances).toHaveLength(5);
    expect(notice?.details?.estimatedSignalCount).toBe(1);
  });
});

describe("typical estimates fill only gaps and preserve every existing signal", () => {
  it("puts trifluoroacetic acid's 1H and 13C estimates on separate axes", async () => {
    const structure = { format: "smiles" as const, value: "OC(=O)C(F)(F)F" };
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" })
      .predict({ structure, nuclei: ["1H", "13C"], options: OPTIONS });
    const report = composePredictionReport({
      objectId: "m1", documentId: "d1", pageId: "p1",
      structureFormat: structure.format, structure: structure.value, sourceFingerprint: result.sourceFingerprint
    }, result);
    const figures = report.sections.flatMap((section) => section.kind === "linkedFigure" ? [section] : []);
    expect(figures.map((figure) => figure.spectrum.nucleus)).toEqual(["13C", "1H"]);
    const nucleusById = new Map(result.resonances.map((resonance) => [resonance.id, resonance.nucleus]));
    for (const figure of figures) {
      expect(figure.spectrum.peaks.every((peak) => nucleusById.get(peak.id) === figure.spectrum.nucleus)).toBe(true);
    }
    expect(figures.find((figure) => figure.spectrum.nucleus === "1H")?.spectrum.peaks.map((peak) => peak.ppm)).toContain(12);
  });

  it("keeps the increment rules ahead of typical values, with no duplicate class or invented multiplet", async () => {
    const predictor = new OclHosePredictor({ database: emptyDatabase(), phosphorusDatabase: emptyDatabase(), now: () => "t" });
    const raw = await new OclHosePredictor({
      database: emptyDatabase(), phosphorusDatabase: emptyDatabase(), typicalEstimates: false, now: () => "t"
    }).predict(request("CCN", ["1H"]));
    const result = await predictor.predict(request("CCN", ["1H"]));

    for (const old of raw.resonances) {
      expect(result.resonances.find((resonance) => resonance.id === old.id)).toEqual(old);
    }
    expect(result.resonances.filter((resonance) => resonance.source === "rule-estimate").length).toBeGreaterThan(0);
    const nh = result.resonances.find((resonance) => resonance.estimateKind === "on-N/other");
    expect(nh).toMatchObject({ source: "typical-estimate", equivalentNuclei: 2 });
    expect(nh?.multiplet).toBeUndefined();
    expect(nh?.tier).toBeUndefined();
    expect(nh?.range).toBeDefined();
    expect(nh?.basis).toContain("NMRShiftDB2");
    const keys = result.resonances.map((resonance) => `${resonance.nucleus}:${resonance.atomRefs.map((ref) => ref.sourceAtomIndex).sort((a, b) => a - b).join(",")}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(result.resonances.at(-1)).toBe(nh);
    expect(NmrPredictionResultSchema.parse(result).resonances).toHaveLength(result.resonances.length);
  });

  it("returns a fully matched molecule byte-identically", async () => {
    const matched = await new OclHosePredictor({ now: () => "t" }).predict(request("CCP(CC)CC", ["31P"]));
    const before = await new OclHosePredictor({ typicalEstimates: false, now: () => "t" }).predict(request("CCP(CC)CC", ["31P"]));
    expect(matched.resonances[0].source).toBe("lookup");
    expect(JSON.stringify(matched)).toBe(JSON.stringify(before));
  });

  it("draws one 13C CO estimate and no invented CO proton or stale omission notice", async () => {
    const value = "O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O";
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    const carbon = await predictor.predict(request(value, ["13C"]));
    expect(carbon.resonances).toHaveLength(1);
    expect(carbon.resonances[0]).toMatchObject({
      source: "typical-estimate", estimateKind: "metal-CO/terminal", estimateRule: "hand-set", equivalentNuclei: 6,
      deltaPpm: typicalShiftEstimate("13C", "metal-CO/terminal").positionPpm
    });
    expect(carbon.resonances[0].estimateSource).toContain("Organometallic HyperTextbook");
    const proton = await predictor.predict(request(value, ["1H"]));
    expect(proton.resonances).toEqual([]);
    for (const warning of proton.warnings) expect(warning.message).not.toMatch(/omitted|no shift is shown/i);
  });
});

/** `before`: the ¹H hosts that had a signal before any estimate. Each such signal keeps the hydrogens it counted. */
function expectCompleteCoverage(result: NmrPredictionResult, molecule: OCL.Molecule, before: ReadonlySet<number> = new Set()): void {
  const context = prepareProductionLookup(molecule);
  const heavyClasses: [NmrNucleus, readonly (readonly number[])[]][] = [
    ["13C", context.carbonClasses],
    ["19F", fluorineClassesByFragment(molecule, context.fluorineClasses)],
    ["31P", context.phosphorusClasses]
  ];
  for (const [nucleus, groups] of heavyClasses) {
    const expected = new Set(groups.flatMap((atoms) => [...atoms]));
    const counts = new Map<number, number>();
    for (const resonance of result.resonances.filter((candidate) => candidate.nucleus === nucleus)) {
      for (const ref of resonance.atomRefs) {
        expect(expected.has(ref.sourceAtomIndex), `${nucleus}:${ref.sourceAtomIndex} is a requested atom`).toBe(true);
        counts.set(ref.sourceAtomIndex, (counts.get(ref.sourceAtomIndex) ?? 0) + 1);
      }
    }
    for (const atom of expected) expect(counts.get(atom), `${nucleus}:${atom} has exactly one signal`).toBe(1);
  }

  const protonResonances = result.resonances.filter((resonance) => resonance.nucleus === "1H");
  const hostSignals = new Set(protonResonances.flatMap((resonance) =>
    resonance.atomRefs.map((ref) => ref.sourceAtomIndex).filter((atom) => molecule.getAtomicNo(atom) !== 1)
  ));
  const directHydrogens = new Set(protonResonances.flatMap((resonance) =>
    resonance.atomRefs.map((ref) => ref.sourceAtomIndex).filter((atom) => molecule.getAtomicNo(atom) === 1)
  ));
  let expectedHydrogens = 0;
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (molecule.getAtomicNo(atom) === 1) {
      if (molecule.getAtomMass(atom) === 2 || molecule.getAtomMass(atom) === 3 ||
          molecule.getAllConnAtomsPlusMetalBonds(atom) === 0) continue;
      const hosts = heavyPartners(molecule, atom);
      expectedHydrogens += Math.max(1, new Set(hosts.filter((host) => before.has(host))).size);
      if (hosts.length > 0 && hosts.every((host) => !hostSignals.has(host))) {
        expect(directHydrogens.has(atom), `drawn H:${atom} is counted directly when its hosts have no signal`).toBe(true);
      }
      continue;
    }
    const invented = inventedCarbonylHydrogens(molecule, atom);
    const implicit = invented ? 0 : molecule.getImplicitHydrogens(atom);
    expectedHydrogens += implicit;
    if (!hostSignals.has(atom) && implicit > 0) {
      expect(hostSignals.has(atom), `host ${atom} keeps a signal for its ${implicit} remaining implicit H`).toBe(true);
    }
  }
  const shownHydrogens = protonResonances.reduce((sum, resonance) =>
    sum + (resonance.equivalentNuclei ?? resonance.atomRefs.reduce((count, ref) => count + (ref.equivalentCount ?? 1), 0)), 0
  );
  expect(shownHydrogens).toBe(expectedHydrogens);

  for (const resonance of result.resonances.filter(isTypicalEstimated)) {
    expect(resonance.range?.lowPpm).toBeLessThanOrEqual(resonance.deltaPpm);
    expect(resonance.range?.highPpm).toBeGreaterThanOrEqual(resonance.deltaPpm);
    expect(resonance.basis).toBeTruthy();
    expect(resonance.tier).toBeUndefined();
    expect(resonance.multiplet).toBeUndefined();
  }
}

function heavyPartners(molecule: OCL.Molecule, atom: number): number[] {
  const partners: number[] = [];
  for (let connection = 0; connection < molecule.getAllConnAtomsPlusMetalBonds(atom); connection += 1) {
    const partner = molecule.getConnAtom(atom, connection);
    if (molecule.getAtomicNo(partner) !== 1) partners.push(partner);
  }
  return partners;
}

function inventedCarbonylHydrogens(molecule: OCL.Molecule, atom: number): boolean {
  if (molecule.getAtomicNo(atom) !== 6 || molecule.getImplicitHydrogens(atom) === 0) return false;
  const partners = heavyPartners(molecule, atom);
  const nonMetals = partners.filter((partner) => !isMetalAtomicNumber(molecule.getAtomicNo(partner)));
  if (partners.length === nonMetals.length || nonMetals.length !== 1 || molecule.getAtomicNo(nonMetals[0]) !== 8) return false;
  const bond = molecule.getBond(atom, nonMetals[0]);
  return bond >= 0 && molecule.getBondOrder(bond) >= 2;
}

function fluorineClassesByFragment(
  molecule: OCL.Molecule,
  classes: readonly (readonly number[])[]
): readonly (readonly number[])[] {
  const fragmentByAtom = Array<number>(molecule.getAllAtoms()).fill(-1);
  molecule.getFragmentNumbers(fragmentByAtom, false, true);
  return classes.flatMap((atoms) => {
    const byFragment = new Map<number, number[]>();
    for (const atom of atoms) {
      const fragment = fragmentByAtom[atom];
      byFragment.set(fragment, [...(byFragment.get(fragment) ?? []), atom]);
    }
    return [...byFragment.values()];
  });
}

const CURATED = [
  "c1ccccc1", "CCO", "CCN", "CC(=O)O", "COP(OC)OC", "COP(OC)[O-]",
  "F[P-](F)(F)(F)(F)F", "F[B-](F)(F)F", "CS(=O)(=O)F", "Fc1ccccc1", "FC(F)(F)c1ccccc1",
  "C[Pt](Cl)Cl", "CP(C)(C)[Pd](Cl)(Cl)P(C)(C)C", "O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O", "O=C1[Fe][Fe]1", "[H][Ru](Cl)P(C)(C)C",
  "C#N", "C", "P", "N", "O", "S", "CF", "FC(F)(F)C(F)(F)F", "FS(F)(F)(F)(F)F", "FC(F)(F)C(=O)[O-].FC(F)(F)C(=O)[O-]", "CC#N", "C#C",
  "C=O", "OC=O", "NC=O", "FC=O", "ClC=O", "SC=O", "CC(=O)S", "[CH3-]", "[CH3+]", "C[N+]#[C-]", "CN#C",
  "C=C=C", "C=C=O", "O=C=O", "S=C=S", "N#CC#N", "OC#N", "N=C=O", "C1CC1", "c1ccncc1", "c1cc[nH]c1",
  "c1ccoc1", "c1ccsc1", "[P-]1C=CC=C1", "c1ccpcc1", "CC([O-])=[NH2+]", "CP(C)(C)->[BH3]", "O=P(O)(O)O", "OP(O)O", "[PH4+]",
  "CC(C)C(C)O", "CC(=O)N"
];
const TERMINAL = [
  "O", "N", "F", "Cl", "C(=O)O", "C(=O)F", "C#N", "C(F)(F)F", "S(=O)(=O)F", "P(C)C",
  "OC(=O)C", "N(C)C", "c1ccccc1", "[Si](C)(C)C"
];
const PROPERTY_SMILES = [
  ...CURATED,
  ...TERMINAL.flatMap((terminal) => Array.from({ length: 10 }, (_, index) => `${"C".repeat(index + 1)}${terminal}`))
];

describe("about 200 varied molecules never lose a requested class", () => {
  it("covers every H, C, F and P constitutional class", async () => {
    expect(PROPERTY_SMILES).toHaveLength(200);
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    for (const value of PROPERTY_SMILES) {
      const structure = { format: "smiles" as const, value };
      const { molecule } = normalizeStructure(structure);
      const result = await predictor.predict({ structure, nuclei: ["1H", "13C", "19F", "31P"], options: OPTIONS });
      expectCompleteCoverage(result, molecule);
    }
  }, 120_000);
});


function propertyMetalBases(): string[] {
  const platinum = v2000(
    ["Pt", "N", "C", "C", "C", "C", "C", "C", "N", "Cl", "Cl"],
    [[1, 2, 1], [1, 9, 1], [1, 10, 1], [1, 11, 1], [2, 3, 1], [3, 4, 1], [4, 5, 1],
      [5, 6, 1], [6, 7, 1], [7, 8, 1], [8, 3, 1], [8, 9, 1]]
  );
  const ironFormyl = (() => {
    const atoms = ["Fe"];
    const bonds: [number, number, number][] = [];
    for (let arm = 0; arm < 5; arm += 1) {
      const carbon = atoms.length + 1;
      atoms.push("C", "O");
      bonds.push([1, carbon, 1], [carbon, carbon + 1, 2]);
    }
    return v2000(atoms, bonds);
  })();
  return [
    platinum,
    OCL.Molecule.fromSmiles("CCCP(CCC)(CCC)[Pd](Cl)(Cl)P(CCC)(CCC)CCC").toMolfile(),
    v2000(["Ru", "B", "H", "H", "H", "H"],
      [[2, 3, 1], [2, 4, 1], [2, 5, 1], [2, 6, 1], [1, 3, 1], [1, 4, 1]]),
    v2000(["Ru", "B", "H", "H", "H", "H"],
      [[1, 3, 1], [2, 3, 1], [2, 4, 1], [2, 5, 1], [2, 6, 1]]),
    v2000(["Ti", "C", "C", "H"], [[1, 2, 1], [2, 3, 1], [3, 4, 1], [4, 1, 9]]),
    v2000(["Ru", "H", "H"], [[1, 2, 1], [1, 3, 1], [2, 3, 1]]),
    v2000(["Ru", "H", "H"], [[1, 2, 1], [2, 3, 1]]),
    ironFormyl,
    ferroceneMolfile(),
    OCL.Molecule.fromSmiles("O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O").toMolfile()
  ];
}

function metalPropertyVariant(molfile: string, seed: number): string {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const original = OCL.Molecule.fromMolfile(molfile);
  original.ensureHelperArrays(OCL.Molecule.cHelperRings);
  const source = new OCL.Molecule(0, 0);
  original.copyMolecule(source);
  const heavyAtoms = source.getAllAtoms();
  for (let host = 0; host < heavyAtoms; host += 1) {
    if (source.getAtomicNo(host) === 1) continue;
    const count = source.getImplicitHydrogens(host);
    for (let index = 0; index < count; index += 1) {
      if (random() >= 0.45) continue;
      const hydrogen = source.addAtom(1);
      source.setAtomX(hydrogen, source.getAtomX(host) + random());
      source.setAtomY(hydrogen, source.getAtomY(host) + random());
      source.addBond(host, hydrogen);
      source.setBondType(source.getBond(host, hydrogen), OCL.Molecule.cBondTypeSingle);
    }
  }

  const order = Array.from({ length: source.getAllAtoms() }, (_, atom) => atom);
  for (let index = order.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [order[index], order[other]] = [order[other], order[index]];
  }
  const shuffled = new OCL.Molecule(0, 0);
  const newByOld: number[] = [];
  for (const old of order) {
    const atom = shuffled.addAtom(source.getAtomicNo(old));
    newByOld[old] = atom;
    shuffled.setAtomCharge(atom, source.getAtomCharge(old));
    shuffled.setAtomMass(atom, source.getAtomMass(old));
    shuffled.setAtomRadical(atom, source.getAtomRadical(old));
    shuffled.setAtomAbnormalValence(atom, source.getAtomAbnormalValence(old));
    shuffled.setAtomX(atom, source.getAtomX(old));
    shuffled.setAtomY(atom, source.getAtomY(old));
    shuffled.setAtomZ(atom, source.getAtomZ(old));
  }
  for (let bond = 0; bond < source.getAllBonds(); bond += 1) {
    shuffled.addOrChangeBond(
      newByOld[source.getBondAtom(0, bond)],
      newByOld[source.getBondAtom(1, bond)],
      source.getBondType(bond)
    );
  }
  return shuffled.toMolfile();
}

const METAL_PROPERTY_CASES = propertyMetalBases().flatMap((molfile, base) =>
  Array.from({ length: 4 }, (_, variant) => ({
    name: `metal framework ${base + 1}, permutation ${variant + 1}`,
    molfile: metalPropertyVariant(molfile, (base + 1) * 1009 + variant * 97)
  }))
);

describe.each(["on", "absent"] as const)("40 permuted metal structures with the models %s preserve every pre-estimate signal and count H once", (mode) => {
  const models = modelsFor(mode);
  const withoutEstimates = new GnnShiftPredictor({ models, typicalEstimates: false, now: () => "t" });
  const predictor = new GnnShiftPredictor({ models, now: () => "t" });

  it.each(METAL_PROPERTY_CASES)("$name", async ({ molfile }) => {
    const structure = { format: "molfile-v2000" as const, value: molfile };
    const nuclei = ["1H", "13C", "31P"] as const;
    const before = await withoutEstimates.predict({ structure, nuclei, options: OPTIONS });
    const result = await predictor.predict({ structure, nuclei, options: OPTIONS });
    const { molecule } = normalizeStructure(structure);
    const kept = before.resonances.filter((resonance) => resonance.nucleus !== "1H" ||
      !resonance.atomRefs.every((ref) => inventedCarbonylHydrogens(molecule, ref.sourceAtomIndex)));
    expect(result.resonances.filter((resonance) => !isTypicalEstimated(resonance))).toEqual(kept);
    expectCompleteCoverage(result, molecule, new Set(kept.flatMap((resonance) =>
      resonance.nucleus === "1H" ? resonance.atomRefs.map((ref) => ref.sourceAtomIndex) : []
    )));
  }, 30_000);

  it("covers a host of a metal-bound hydrogen with a network value only when the models are on", async () => {
    const borohydrides = METAL_PROPERTY_CASES.slice(8, 16);
    for (const { molfile } of borohydrides) {
      const before = await withoutEstimates.predict({ structure: { format: "molfile-v2000", value: molfile }, nuclei: ["1H"], options: OPTIONS });
      expect(before.resonances.map((resonance) => [resonance.source, resonance.equivalentNuclei])).toEqual(mode === "on" ? [["model", 4]] : []);
    }
  }, 30_000);
});
