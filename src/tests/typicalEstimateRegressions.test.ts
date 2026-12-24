import * as OCL from "openchemlib";
import { describe, expect, it } from "vitest";

import { normalizeStructure } from "../application/normalizeStructure";
import { isTypicalEstimated, type ChemicalStructureInput, type NmrNucleus, type NmrPredictionRequest } from "../domain/contracts";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import type { GnnModelProvider } from "../providers/gnn/runtime";
import { GNN_TRAINING_DOMAIN } from "../providers/gnn/trainingDomain";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { classifyTypicalShiftAtom, classifyTypicalShiftAtomWithoutMetal } from "../providers/typical/classifyAtom";
import { typicalShiftEstimate } from "../providers/typical/typicalShiftEstimate";
import { HAND_SET_SHIFTS } from "../providers/typical/handSetShifts";
import { NmrWarningCodes } from "../domain/warnings";
import { composePredictionReport } from "../report/composePredictionReport";
import { DRAWINGS, molfileOf } from "./drawnStructures";

const OPTIONS = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true };
const unavailableModels: GnnModelProvider = {
  load: async (nucleus) => ({ status: "unavailable", reason: "missing", message: `no ${nucleus} model in this test` })
};
const fixedModels: GnnModelProvider = {
  load: async (nucleus) => ({
    status: "ready",
    model: {
      nucleus,
      sha256: "test",
      run: async (input) => Float32Array.from(input.features.heavyAtomIndexMap, () => 42)
    }
  })
};

const metalTestDomain = {
  ...GNN_TRAINING_DOMAIN,
  elements: { ...GNN_TRAINING_DOMAIN.elements, B: 100_000, other: 100_000 },
  charge_states: {
    ...GNN_TRAINING_DOMAIN.charge_states,
    B: { "0:none": 100_000 },
    other: { "0:none": 100_000 }
  }
};

function constantModels(protonPpm: number, carbonPpm: number): GnnModelProvider {
  return {
    load: async (nucleus) => ({
      status: "ready",
      model: {
        nucleus,
        sha256: "test",
        run: async (input) => Float32Array.from(
          input.features.heavyAtomIndexMap,
          () => nucleus === "1H" ? protonPpm : carbonPpm
        )
      }
    })
  };
}

function request(value: string, nuclei: readonly NmrNucleus[], format: ChemicalStructureInput["format"] = "smiles"): NmrPredictionRequest {
  return { structure: { format, value }, nuclei, options: OPTIONS };
}

function v2000(
  atoms: readonly string[],
  bonds: readonly (readonly [number, number, number])[],
  charges: readonly (readonly [number, number])[] = []
): string {
  const fixed = (value: number) => value.toFixed(4).padStart(10);
  const pad = (value: number) => String(value).padStart(3);
  return [
    "fixture", "  hand-written      2D", "",
    `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atoms.map((element, index) => `${fixed(index * 1.2)}${fixed((index % 2) * 0.7)}${fixed(0)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`),
    ...bonds.map(([a, b, order]) => `${pad(a)}${pad(b)}${pad(order)}  0`),
    ...charges.map(([atom, charge]) => `M  CHG  1${String(atom).padStart(4)}${String(charge).padStart(4)}`),
    "M  END"
  ].join("\n");
}

async function estimateProtons(molfile: string) {
  return new GnnShiftPredictor({ models: unavailableModels, now: () => "t" })
    .predict(request(molfile, ["1H"], "molfile-v2000"));
}

function platinumDiaminocyclohexane(): string {
  return v2000(
    ["Pt", "N", "C", "C", "C", "C", "C", "C", "N", "Cl", "Cl", "H"],
    [
      [1, 2, 1], [1, 9, 1], [1, 10, 1], [1, 11, 1],
      [2, 3, 1], [3, 4, 1], [4, 5, 1], [5, 6, 1], [6, 7, 1], [7, 8, 1], [8, 3, 1], [8, 9, 1],
      [3, 12, 1]
    ]
  );
}

function palladiumTripropylphosphine(): string {
  const atoms = ["Pd", "Cl", "Cl", "P", "P"];
  const bonds: [number, number, number][] = [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]];
  const alphaCarbons: number[] = [];
  for (const phosphorus of [4, 5]) {
    for (let chain = 0; chain < 3; chain += 1) {
      const alpha = atoms.length + 1;
      alphaCarbons.push(alpha - 1);
      atoms.push("C", "C", "C");
      bonds.push([phosphorus, alpha, 1], [alpha, alpha + 1, 1], [alpha + 1, alpha + 2, 1]);
    }
  }
  atoms.push("H");
  bonds.push([alphaCarbons[0] + 1, atoms.length, 1]);
  return v2000(atoms, bonds);
}

describe("existing network signals survive typical estimates", () => {
  it("keeps both equivalent CH signals in (1,2-diaminocyclohexane)PtCl2 with one H drawn", async () => {
    const structure = request(platinumDiaminocyclohexane(), ["1H", "13C"], "molfile-v2000");
    const result = await new GnnShiftPredictor({ models: constantModels(3.29, 58.31), now: () => "t" }).predict(structure);
    const carbon = result.resonances.find((resonance) =>
      resonance.nucleus === "13C" && resonance.atomRefs.length === 2 &&
      resonance.atomRefs.every((ref) => [2, 7].includes(ref.sourceAtomIndex))
    );
    const proton = result.resonances.find((resonance) =>
      resonance.nucleus === "1H" && resonance.atomRefs.length === 2 &&
      resonance.atomRefs.every((ref) => [2, 7].includes(ref.sourceAtomIndex))
    );
    expect(carbon).toMatchObject({ source: "model", deltaPpm: 58.31, equivalentNuclei: 2 });
    expect(proton).toMatchObject({ source: "model", deltaPpm: 3.29, equivalentNuclei: 2 });
  });

  it("keeps the six Pd(PPr3)2Cl2 CH2 carbons and their twelve hydrogens with one H drawn", async () => {
    const structure = request(palladiumTripropylphosphine(), ["1H", "13C"], "molfile-v2000");
    const result = await new GnnShiftPredictor({ models: constantModels(1.36, 19.13), now: () => "t" }).predict(structure);
    const alphaCarbons = [5, 8, 11, 14, 17, 20];
    const carbon = result.resonances.find((resonance) =>
      resonance.nucleus === "13C" && resonance.atomRefs.length === 6 &&
      resonance.atomRefs.every((ref) => alphaCarbons.includes(ref.sourceAtomIndex))
    );
    const proton = result.resonances.find((resonance) =>
      resonance.nucleus === "1H" && resonance.atomRefs.length === 6 &&
      resonance.atomRefs.every((ref) => alphaCarbons.includes(ref.sourceAtomIndex))
    );
    expect(carbon).toMatchObject({ source: "model", deltaPpm: 19.13, equivalentNuclei: 6 });
    expect(proton).toMatchObject({ source: "model", deltaPpm: 1.36, equivalentNuclei: 12 });
  });

  it("keeps the agostic terminal CH3 signal at three hydrogens", async () => {
    const molfile = v2000(["Ti", "C", "C", "H"], [[1, 2, 1], [2, 3, 1], [3, 4, 1], [4, 1, 9]]);
    const result = await new GnnShiftPredictor({ models: constantModels(1.14, 42), domain: metalTestDomain, now: () => "t" })
      .predict(request(molfile, ["1H"], "molfile-v2000"));
    const methyl = result.resonances.find((resonance) => resonance.atomRefs.some((ref) => ref.sourceAtomIndex === 2));
    expect(methyl).toMatchObject({ source: "model", deltaPpm: 1.14, equivalentNuclei: 3 });
    expect(result.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(5);
  });
});

describe("drawn hydrogen accounting", () => {
  it.each([
    ["Ru-H", ["Ru", "H"], [[1, 2, 1]]],
    ["Ru-H-Ru", ["Ru", "H", "Ru"], [[1, 2, 1], [2, 3, 1]]],
    ["Ru-H-Rh", ["Ru", "H", "Rh"], [[1, 2, 1], [2, 3, 1]]],
    ["dative Ru-H", ["Ru", "H"], [[1, 2, 9]]],
    ["dative Ru-H-Ru", ["Ru", "H", "Ru"], [[1, 2, 9], [2, 3, 9]]]
  ] as const)("%s is one signal of intensity one at the drawn H", async (_name, atoms, bonds) => {
    const result = await estimateProtons(v2000(atoms, bonds));
    expect(result.resonances).toHaveLength(1);
    expect(result.resonances[0]).toMatchObject({
      source: "typical-estimate", estimateKind: "on-metal", equivalentNuclei: 1,
      atomRefs: [{ sourceAtomIndex: 1, element: "H", equivalentCount: 1 }]
    });
  });

  it("gives drawn H2 one signal without counting either atom twice", async () => {
    const result = await estimateProtons(v2000(["H", "H"], [[1, 2, 1]]));
    expect(result.resonances).toHaveLength(1);
    expect(result.resonances[0]).toMatchObject({ equivalentNuclei: 2 });
    expect(result.resonances[0].atomRefs.map((ref) => ref.sourceAtomIndex)).toEqual([0, 1]);
  });

  it.each([
    ["triangular", [[1, 2, 1], [1, 3, 1], [2, 3, 1]]],
    ["end-on", [[1, 2, 1], [2, 3, 1]]]
  ] as const)("gives %s Ru(H2) two separate on-metal hydrogens", async (_shape, bonds) => {
    const result = await estimateProtons(v2000(["Ru", "H", "H"], bonds));
    expect(result.resonances).toHaveLength(2);
    for (const resonance of result.resonances) {
      expect(resonance).toMatchObject({ estimateKind: "on-metal", equivalentNuclei: 1 });
      expect(resonance.atomRefs).toHaveLength(1);
      expect(resonance.flags).toContain("metal-bound-estimate");
    }
  });

  it("keeps all four borohydride hydrogens in Ru(k2-H2BH2)", async () => {
    const molfile = v2000(
      ["Ru", "B", "H", "H", "H", "H"],
      [[2, 3, 1], [2, 4, 1], [2, 5, 1], [2, 6, 1], [1, 3, 1], [1, 4, 1]]
    );
    const result = await new GnnShiftPredictor({ models: constantModels(1.38, 42), domain: metalTestDomain, now: () => "t" })
      .predict(request(molfile, ["1H"], "molfile-v2000"));
    const existing = result.resonances.find((resonance) => resonance.atomRefs.some((ref) => ref.sourceAtomIndex === 1));
    expect(existing).toMatchObject({ source: "model", deltaPpm: 1.38, equivalentNuclei: 4 });
    expect(result.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(4);
  });

  it("counts the bridging and terminal hydrogens of Ru-H-BH3 exactly once", async () => {
    const result = await estimateProtons(v2000(
      ["Ru", "B", "H", "H", "H", "H"],
      [[1, 3, 1], [2, 3, 1], [2, 4, 1], [2, 5, 1], [2, 6, 1]]
    ));
    expect(result.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(4);
    expect(result.resonances.filter((resonance) => resonance.estimateKind === "on-metal")).toHaveLength(1);
  });

  it.each([
    ["bifluoride", 1, [1]], ["H5O2+", 5, [1]], ["charge-separated diborane", 6, [2, 3]], ["diborane", 6, [2, 3]], ["Ru-H-H-Ru", 2, [1, 2]]
  ] as const)("counts each shared hydrogen of %s once, at the hydrogen", async (name, hydrogens, shared) => {
    const result = await estimateProtons(molfileOf(DRAWINGS[name]));
    expect(result.resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(hydrogens);
    for (const atom of shared) {
      const signals = result.resonances.filter((resonance) => resonance.atomRefs.some((ref) => ref.sourceAtomIndex === atom));
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({ source: "typical-estimate", equivalentNuclei: 1 });
    }
  });

  it("gives a hydrogen between two oxygens the O–H kind and one between unlike atoms no kind of its own", async () => {
    const kindOfShared = async (atoms: string[], bonds: [number, number, number][]) =>
      (await estimateProtons(v2000(atoms, bonds))).resonances.find((resonance) => resonance.atomRefs[0].sourceAtomIndex === 1)?.estimateKind;
    expect(await kindOfShared(["O", "H", "O"], [[1, 2, 1], [2, 3, 1]])).toBe("on-O/other");
    expect(await kindOfShared(["O", "H", "N"], [[1, 2, 1], [2, 3, 1]])).toBe("on-other");
  });

  it("adds nothing for a shared hydrogen that one partner's signal already counts", async () => {
    // The network reads the neutral fluorine as H–F and gives it a value; that signal has the one hydrogen.
    const result = await new GnnShiftPredictor({ models: constantModels(8.7, 42), now: () => "t" })
      .predict(request(molfileOf(DRAWINGS.bifluoride), ["1H"], "molfile-v2000"));
    expect(result.resonances).toHaveLength(1);
    expect(result.resonances[0]).toMatchObject({ source: "model", deltaPpm: 8.7, equivalentNuclei: 1 });
  });

  it.each([["Ru-D-H", [2]], ["Ru-D-H-H", [1, 3]]] as const)("follows deuterium in %s, draws only the protium, and marks it as metal-bound", async (name, protium) => {
    const structure = request(molfileOf(DRAWINGS[name]), ["1H"], "molfile-v2000");
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" }).predict(structure);
    expect(result.resonances.map((resonance) => resonance.atomRefs.map((ref) => ref.sourceAtomIndex))).toEqual(protium.map((atom) => [atom]));
    for (const resonance of result.resonances) {
      expect(resonance).toMatchObject({ estimateKind: "on-metal", equivalentNuclei: 1 });
      expect(resonance.flags).toContain("metal-bound-estimate");
    }
    const report = composePredictionReport({
      objectId: "m1", documentId: "d1", pageId: "p1",
      structureFormat: structure.structure.format, structure: structure.structure.value, sourceFingerprint: result.sourceFingerprint
    }, result);
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    expect(figure?.kind === "linkedFigure" && figure.spectrum.peaks.map((peak) => peak.confidence)).toEqual(["low"]);
  });

  it("estimates a bare proton beside chloride", async () => {
    const result = await estimateProtons(v2000(["H", "Cl"], [], [[1, 1], [2, -1]]));
    expect(result.resonances).toHaveLength(1);
    expect(result.resonances[0]).toMatchObject({
      source: "typical-estimate", estimateRule: "nucleus-wide", equivalentNuclei: 1, atomRefs: [{ sourceAtomIndex: 0 }]
    });
  });
});

function ironFormyl(selected: number): string {
  const atoms = ["Fe"];
  const bonds: [number, number, number][] = [];
  for (let arm = 0; arm < 5; arm += 1) {
    const carbon = atoms.length + 1;
    atoms.push("C", "O");
    bonds.push([1, carbon, 1], [carbon, carbon + 1, 2]);
    if (arm === selected) {
      atoms.push("H");
      bonds.push([carbon, atoms.length, 1]);
    }
  }
  return v2000(atoms, bonds);
}

describe("CO and formyl classes stay separate", () => {
  it.each([0, 1, 2, 3, 4])("separates one formyl and four CO atoms when the drawn H is on arm %i", async (selected) => {
    const structure = request(ironFormyl(selected), ["13C"], "molfile-v2000");
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    const carbon = await predictor.predict(structure);
    const co = carbon.resonances.find((resonance) => resonance.estimateKind === "metal-CO/terminal");
    const formyl = carbon.resonances.find((resonance) => resonance.estimateKind === "metal-bound");
    expect(co?.equivalentNuclei).toBe(4);
    expect(formyl?.equivalentNuclei).toBe(1);
    expect(carbon.resonances).toHaveLength(2);

    const proton = await predictor.predict({ ...structure, nuclei: ["1H"] });
    expect(proton.resonances).toHaveLength(1);
    expect(proton.resonances[0]).toMatchObject({ source: "typical-estimate", equivalentNuclei: 1 });
    expect(proton.resonances[0].atomRefs[0].sourceAtomIndex).toBe(formyl?.atomRefs[0].sourceAtomIndex);
  });
});

describe("classification without a metal ignores every metal neighbor", () => {
  it("names Li-coordinated BF4 fluorine as BF4", () => {
    const molfile = v2000(["Li", "F", "B", "F", "F", "F"], [[1, 2, 9], [2, 3, 1], [3, 4, 1], [3, 5, 1], [3, 6, 1]], [[3, -1]]);
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: molfile });
    expect(classifyTypicalShiftAtom(molecule, 1, "19F")).toBe("metal-bound");
    expect(classifyTypicalShiftAtomWithoutMetal(molecule, 1, "19F")).toBe("hetero-F/BF4-");
  });

  it("uses the non-metal sulfonyl partner for fluorine", () => {
    const { molecule } = normalizeStructure({ format: "smiles", value: "[Li+]<-FS(=O)(=O)C" });
    expect(classifyTypicalShiftAtomWithoutMetal(molecule, 1, "19F")).toBe("hetero-F/SO2F/on-C");
  });

  it("keeps phosphorus, nitrogen and oxygen kinds independent of a metal neighbor", () => {
    const phosphorus = normalizeStructure({ format: "smiles", value: "[Li+]<-P(=O)(OC)(OC)OC" }).molecule;
    expect(classifyTypicalShiftAtomWithoutMetal(phosphorus, 1, "31P")).toBe("P=O/phosphate");
    const nitrogen = normalizeStructure({ format: "smiles", value: "[Li+]<-NC(C)=O" }).molecule;
    expect(classifyTypicalShiftAtomWithoutMetal(nitrogen, 1, "1H")).toBe("on-N/amide");
    const oxygen = normalizeStructure({ format: "smiles", value: "[Li+]<-OC(C)=O" }).molecule;
    expect(classifyTypicalShiftAtomWithoutMetal(oxygen, 1, "1H")).toBe("on-O/carboxylic-acid");
  });
});

describe("open chains on a metal are not rings", () => {
  it("classifies every allyl carbon from the chain left after cutting Pd bonds", () => {
    const molfile = v2000(["Pd", "C", "C", "C", "Cl"], [[2, 3, 2], [3, 4, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]]);
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: molfile });
    expect([1, 2, 3].map((atom) => classifyTypicalShiftAtomWithoutMetal(molecule, atom, "13C")))
      .toEqual(["alkene", "alkene", "sp3/CH2"]);
    expect([1, 2, 3].map((atom) => classifyTypicalShiftAtomWithoutMetal(molecule, atom, "1H")))
      .toEqual(["on-C/alkene", "on-C/alkene", "on-C/sp3/CH2"]);
  });
});

describe("typical estimates run after final network coverage", () => {
  it.each([
    ["sodium acetate", "[Na+].CC(=O)[O-]"],
    ["dimethylsilane", "C[SiH2]C"]
  ])("keeps fully GNN-covered %s 13C signals and notices identical", async (_name, value) => {
    const input = request(value, ["13C"]);
    const actual = await new GnnShiftPredictor({ models: fixedModels, now: () => "t" }).predict(input);
    const beforeEstimates = await new GnnShiftPredictor({
      models: fixedModels,
      hose: new OclHosePredictor({ typicalEstimates: false, now: () => "t" }),
      now: () => "t"
    }).predict(input);
    expect(actual.resonances.every((resonance) => resonance.method === "GNN prediction")).toBe(true);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(beforeEstimates));
  });
});

describe("notices describe only estimates finally shown for their nucleus", () => {
  it.each([
    ["CT4", "[3H]C([3H])([3H])[3H]"],
    ["CT3CT3", "[3H]C([3H])([3H])C([3H])([3H])[3H]"]
  ])("keeps the pre-estimate decline notice for %s", async (_name, smiles) => {
    const molfile = OCL.Molecule.fromSmiles(smiles).toMolfile();
    const result = await new GnnShiftPredictor({ models: fixedModels, now: () => "t" })
      .predict(request(molfile, ["1H"], "molfile-v2000"));
    const decline = result.warnings.find((warning) => warning.code === NmrWarningCodes.GnnDeclined);
    expect(decline?.message).toContain("No HOSE lookup value exists for them, so no shift is shown there.");
    expect(result.warnings.some((warning) => warning.code === NmrWarningCodes.TypicalEstimated)).toBe(false);
  });

  it("does not call a drawn ruthenium hydride missing and labels its atom index correctly", async () => {
    const structure = request(v2000(
      ["H", "Ru", "C", "C", "O"],
      [[1, 2, 1], [2, 3, 1], [3, 4, 1], [4, 5, 1]]
    ), ["1H"], "molfile-v2000");
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" }).predict(structure);
    expect(result.resonances.some((resonance) =>
      resonance.estimateKind === "on-metal" && resonance.atomRefs[0].sourceAtomIndex === 0
    )).toBe(true);
    for (const warning of result.warnings) expect(warning.message).not.toContain("no shift is shown");
    const report = composePredictionReport({
      objectId: "m1", documentId: "d1", pageId: "p1",
      structureFormat: structure.structure.format, structure: structure.structure.value,
      sourceFingerprint: result.sourceFingerprint
    }, result);
    const legend = report.sections.find((section) => section.title === "Typical-estimate legend");
    expect(legend && "body" in legend ? legend.body : "")
      .toContain("an estimate for a hydride, a hydrogen drawn without bonds, a hydrogen shared between atoms or H₂ identifies the hydrogen atom itself");
  });

  it("names only estimated atoms when other declined atoms have lookup values", async () => {
    const atoms = ["Fe"];
    const bonds: [number, number, number][] = [];
    const charges: [number, number][] = [[1, 2]];
    for (let ring = 0; ring < 2; ring += 1) {
      const first = atoms.length + 1;
      for (let index = 0; index < 5; index += 1) atoms.push("C");
      charges.push([first, -1]);
      for (let index = 0; index < 5; index += 1) {
        bonds.push([first + index, first + ((index + 1) % 5), [2, 1, 2, 1, 1][index]]);
        bonds.push([1, first + index, 9]);
      }
    }
    const result = await new GnnShiftPredictor({ models: fixedModels, now: () => "t" })
      .predict(request(v2000(atoms, bonds, charges), ["13C"], "molfile-v2000"));
    const decline = result.warnings.find((warning) => warning.code === NmrWarningCodes.GnnDeclined);
    expect(decline?.atomIndices).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(decline?.message).toContain("Typical-value estimates are shown for ¹³C atoms 1, 2, 5, 6, 7, 10.");
    expect(decline?.message).not.toContain("estimate is shown there");
  });

  it("names the estimated atom and the missing atom apart when several decline notices merge", async () => {
    const smiles = "[CH3].[3H]C([3H])([3H])[3H]";
    const result = await new GnnShiftPredictor({ models: fixedModels, now: () => "t" }).predict(request(smiles, ["1H"]));
    const declines = result.warnings.filter((warning) => warning.code === NmrWarningCodes.GnnDeclined);
    expect(declines).toHaveLength(1);
    expect(declines[0].atomIndices).toEqual([0, 2]);
    expect(declines[0].details).toMatchObject({ estimatedAtoms: [0], withoutShiftAtoms: [2] });
    expect(declines[0].details?.entries).toHaveLength(2);
    expect(declines[0].message).toContain("A typical-value estimate is shown for ¹H host atoms 0.");
    expect(declines[0].message.match(/no shift is shown/g)).toHaveLength(1);
  });

  it("sorts atom lists when equal typical estimates merge in the report", async () => {
    const structure = request(metalRing("Fe", 5), ["13C"], "molfile-v2000");
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" }).predict(structure);
    const report = composePredictionReport({
      objectId: "m1", documentId: "d1", pageId: "p1",
      structureFormat: structure.structure.format, structure: structure.structure.value,
      sourceFingerprint: result.sourceFingerprint
    }, { ...result, resonances: [...result.resonances].reverse() });
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (figure?.kind !== "linkedFigure") throw new Error("no linked figure");
    for (const peak of figure.spectrum.peaks) {
      expect(peak.atomIndices).toEqual([...peak.atomIndices].sort((a, b) => a - b));
    }
    const table = report.sections.find((section) => section.kind === "table");
    if (table?.kind !== "table") throw new Error("no shift table");
    const atomsColumn = table.columns.indexOf("Atoms");
    for (const row of table.rows) {
      const atoms = row[atomsColumn].split(", ").map(Number);
      expect(atoms).toEqual([...atoms].sort((a, b) => a - b));
    }
  });

  it("does not claim an estimate for invented Cr-CO hydrogens", async () => {
    const result = await new GnnShiftPredictor({ models: unavailableModels, now: () => "t" })
      .predict(request("O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O", ["1H"]));
    expect(result.resonances).toEqual([]);
    expect(result.warnings.some((warning) => warning.message.includes("typical-value"))).toBe(false);
  });

  it("does not claim an estimate at CT3 in CT3CH2OH", async () => {
    const molfile = OCL.Molecule.fromSmiles("[3H]C([3H])([3H])CO").toMolfile();
    const result = await estimateProtons(molfile);
    expect(result.resonances.some((resonance) => resonance.estimateKind === "on-O/other")).toBe(true);
    const tritiated = result.warnings.filter((warning) =>
      warning.atomIndices?.includes(0) && /typical-value.*estimate is shown/i.test(warning.message));
    expect(tritiated).toEqual([]);
  });
});

function metalRing(metal: string, size: 5 | 6, bound = size, bondType = 1): string {
  const atoms = [metal, ...Array.from({ length: size }, () => "C")];
  const bonds: [number, number, number][] = [];
  for (let index = 0; index < size; index += 1) bonds.push([2 + index, 2 + ((index + 1) % size), index % 2 === 0 ? 2 : 1]);
  for (let index = 0; index < bound; index += 1) bonds.push([1, 2 + index, bondType]);
  return v2000(atoms, bonds);
}

describe("face-on all-carbon metal rings have hand-set lines", () => {
  it.each([
    ["metal-ring/five-iron", 69, 60, 110, 4.2, 3.5, 5.5],
    ["metal-ring/five", 87.5, 60, 125, 4.8, 3.5, 7],
    ["metal-ring/six", 87, 70, 115, 5.8, 4, 7]
  ] as const)("sets both lines for %s", (kind, cSpot, cLow, cHigh, hSpot, hLow, hHigh) => {
    expect(typicalShiftEstimate("13C", kind)).toMatchObject({
      positionPpm: cSpot, lowPpm: cLow, highPpm: cHigh, rule: "hand-set"
    });
    expect(typicalShiftEstimate("1H", kind)).toMatchObject({
      positionPpm: hSpot, lowPpm: hLow, highPpm: hHigh, rule: "hand-set"
    });
  });

  it("uses the specified rule and source text for every ring line", () => {
    const expected = {
      "metal-ring/five-iron": {
        rule: "typical of ferrocene compounds, wide range",
        source: "ferrocenyl compounds in doi 10.3390/ph19111756 (13C 67 to 69, 1H 4.0 to 4.1); the range here is widened"
      },
      "metal-ring/five": {
        rule: "middle of the source's range",
        source: "Organometallic HyperTextbook gives 13C 80 to 95 and 1H 4.0 to 5.5; the range here is widened"
      },
      "metal-ring/six": {
        rule: "typical of ruthenium arene compounds, wide range",
        source: "ruthenium p-cymene compounds in doi 10.3390/ph19111756 (13C 86 to 88, 1H 5.8); the range here is widened"
      }
    } as const;
    for (const nucleus of ["13C", "1H"] as const) {
      for (const [kind, text] of Object.entries(expected)) {
        expect((HAND_SET_SHIFTS[nucleus] as Record<string, { rule: string; source?: string }>)[kind]).toMatchObject(text);
        const estimate = typicalShiftEstimate(nucleus, kind);
        expect(estimate.source).toBe(text.source);
        expect(estimate.basis).toContain(text.rule);
      }
    }
  });

  it("gives ferrocene its ring lines for both nuclei with low-confidence metal flags", async () => {
    const structure = metalRing("Fe", 5);
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    const carbon = await predictor.predict(request(structure, ["13C"], "molfile-v2000"));
    const proton = await predictor.predict(request(structure, ["1H"], "molfile-v2000"));
    expect(carbon.resonances.every((resonance) =>
      resonance.estimateKind === "metal-ring/five-iron" && resonance.deltaPpm === 69 &&
      resonance.range?.lowPpm === 60 && resonance.range?.highPpm === 110)).toBe(true);
    expect(proton.resonances.every((resonance) =>
      resonance.estimateKind === "metal-ring/five-iron" && resonance.deltaPpm === 4.2 &&
      resonance.range?.lowPpm === 3.5 && resonance.range?.highPpm === 5.5)).toBe(true);
    expect([...carbon.resonances, ...proton.resonances].every((resonance) =>
      resonance.flags.includes("metal-bound-estimate"))).toBe(true);
  });

  it("uses element-specific ring labels and the specified basis text", async () => {
    const predictor = new GnnShiftPredictor({ models: unavailableModels, now: () => "t" });
    for (const [metal, size, carbonLabel, protonLabel, rule] of [
      ["Fe", 5, "carbon of a five-membered ring bound to iron", "hydrogen on a five-membered ring bound to iron", "typical of ferrocene compounds, wide range"],
      ["Ti", 5, "carbon of a five-membered ring bound to a metal", "hydrogen on a five-membered ring bound to a metal", "middle of the source's range"],
      ["Cr", 6, "carbon of a six-membered ring bound to a metal", "hydrogen on a six-membered ring bound to a metal", "typical of ruthenium arene compounds, wide range"]
    ] as const) {
      const structure = metalRing(metal, size);
      for (const [nucleus, label] of [["13C", carbonLabel], ["1H", protonLabel]] as const) {
        const result = await predictor.predict(request(structure, [nucleus], "molfile-v2000"));
        for (const resonance of result.resonances.filter(isTypicalEstimated)) {
          expect(resonance.basis).toBe(`Hand-set value for ${label}: ${rule}, ${resonance.range?.lowPpm} to ${resonance.range?.highPpm} ppm.`);
          expect(resonance.basis).not.toContain("ring CH");
        }
      }
    }
  });

  it("recognizes another transition-metal Cp, a six-carbon ring, and dative bonds in the classifier only", () => {
    for (const [molfile, atom, kind] of [
      [metalRing("Ru", 5), 1, "metal-ring/five"],
      [metalRing("Cr", 6), 1, "metal-ring/six"],
      [metalRing("Fe", 5, 5, 9), 1, "metal-ring/five-iron"]
    ] as const) {
      const { molecule } = normalizeStructure({ format: "molfile-v2000", value: molfile });
      expect(classifyTypicalShiftAtom(molecule, atom, "13C")).toBe(kind);
      expect(classifyTypicalShiftAtom(molecule, atom, "1H")).toBe(kind);
    }
  });

  it("uses the same carbon line for a substituted ring carbon and leaves its substituent alone", () => {
    const atoms = ["Fe", ...Array.from({ length: 6 }, () => "C")];
    const bonds: [number, number, number][] = [];
    for (let index = 0; index < 5; index += 1) {
      bonds.push([2 + index, 2 + ((index + 1) % 5), index % 2 === 0 ? 2 : 1]);
      bonds.push([1, 2 + index, 1]);
    }
    bonds.push([2, 7, 1]);
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: v2000(atoms, bonds) });
    expect(classifyTypicalShiftAtom(molecule, 1, "13C")).toBe("metal-ring/five-iron");
    expect(classifyTypicalShiftAtom(molecule, 6, "13C")).toBe("sp3/CH3");
  });

  it("recognizes an indenyl through its qualifying five-membered ring", () => {
    const atoms = ["Fe", ...Array.from({ length: 9 }, () => "C")];
    const bonds: [number, number, number][] = [
      [2, 3, 2], [3, 4, 1], [4, 5, 2], [5, 6, 1], [6, 2, 1],
      [5, 7, 1], [7, 8, 2], [8, 9, 1], [9, 10, 2], [10, 6, 1],
      ...Array.from({ length: 5 }, (_, index): [number, number, number] => [1, 2 + index, 1])
    ];
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: v2000(atoms, bonds) });
    for (let atom = 1; atom <= 5; atom += 1) {
      expect(classifyTypicalShiftAtom(molecule, atom, "13C")).toBe("metal-ring/five-iron");
    }
    for (let atom = 6; atom <= 9; atom += 1) {
      expect(classifyTypicalShiftAtom(molecule, atom, "13C")).not.toBe("metal-ring/five-iron");
    }
  });

  it.each([
    ["three ring atoms bonded", metalRing("Fe", 5, 3), 1],
    ["four ring atoms bonded", metalRing("Fe", 5, 4), 1],
    ["one ring atom bonded", metalRing("Fe", 5, 1), 1],
    ["a main-group Na ring", metalRing("Na", 5), 1],
    ["a main-group Li ring", metalRing("Li", 5), 1],
    ["a main-group Tl ring", metalRing("Tl", 5), 1]
  ] as const)("leaves %s outside the hand-set kinds", (_name, molfile, atom) => {
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: molfile });
    expect(classifyTypicalShiftAtom(molecule, atom, "13C")).toBe("metal-bound");
    expect(classifyTypicalShiftAtom(molecule, atom, "13C")).not.toMatch(/^metal-ring\//);
  });

  it("leaves a hetero ring and separate charged ions outside the hand-set kinds", () => {
    const hetero = metalRing("Fe", 5).replace("C   0  0", "N   0  0");
    const heteroMolecule = normalizeStructure({ format: "molfile-v2000", value: hetero }).molecule;
    expect(classifyTypicalShiftAtom(heteroMolecule, 2, "13C")).toBe("metal-bound");
    const ions = normalizeStructure({ format: "smiles", value: "[Fe+2].c1ccc[c-]1.c1ccc[c-]1" }).molecule;
    for (let atom = 0; atom < ions.getAllAtoms(); atom += 1) {
      if (ions.getAtomicNo(atom) === 6) expect(classifyTypicalShiftAtom(ions, atom, "13C")).not.toMatch(/^metal-ring\//);
    }
  });
});
