// @vitest-environment node
import { readFile } from "node:fs/promises";
import * as OCL from "openchemlib";
import { afterAll, describe, expect, it } from "vitest";
import type { PluginSelectedMolecule } from "@chemdraft/plugin-api";

import { AMINE_NOTICE, renderNotices, SEPARATE_RING_NOTICE } from "../application/coverageNotices";
import { applyMetalProximityTiers } from "../application/metalProximity";
import { normalizeStructure } from "../application/normalizeStructure";
import { applyDiastereotopicSplit } from "../application/predictSelectedStructure";
import type {
  ChemicalStructureInput,
  NmrNucleus,
  NmrPredictionRequest,
  NmrPredictionResult,
  NmrResonance
} from "../domain/contracts";
import { countedMetalAtoms, isMetalAtomicNumber, isTransitionMetalAtomicNumber, NEAR_METAL_FLAG } from "../domain/metals";
import { NmrPredictionResultSchema } from "../domain/schemas";
import { NmrWarningCodes } from "../domain/warnings";
import { DIASTEREOTOPIC_SPLIT_FLAG } from "../providers/diastereotopic";
import { featurizeMolecule, GNN_ATOM_FEATURE_NAMES } from "../providers/gnn/featurize";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import { GnnModelRuntime } from "../providers/gnn/runtime";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { prepareProductionLookup, productionEnvironmentCodes } from "../providers/ocl/productionLookup";
import { buildStructureDepiction } from "../providers/ocl/structureDepiction";
import { composePredictionReport } from "../report/composePredictionReport";

// ONNX Runtime Web sets `global.Worker` in Node; undo it for later test files.
const hadWorker = "Worker" in globalThis;
const previousWorker = (globalThis as { Worker?: unknown }).Worker;
afterAll(() => {
  if (hadWorker) (globalThis as { Worker?: unknown }).Worker = previousWorker;
  else delete (globalThis as { Worker?: unknown }).Worker;
});

const OPTIONS = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true };
const readAsset = async (url: URL): Promise<Uint8Array> => new Uint8Array(await readFile(url));
const gnn = new GnnShiftPredictor({ models: new GnnModelRuntime({ fetchAsset: readAsset }), now: () => "t" });
const hose = new OclHosePredictor({ now: () => "t" });

function request(structure: ChemicalStructureInput | string, nuclei: NmrNucleus[]): NmrPredictionRequest {
  const input = typeof structure === "string" ? { format: "smiles" as const, value: structure } : structure;
  return { structure: input, nuclei, options: OPTIONS, sourceFingerprint: "fp" };
}

function parse(smiles: string): OCL.Molecule {
  const molecule = OCL.Molecule.fromSmiles(smiles);
  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
  return molecule;
}

/** A molfile of `smiles` with one explicit hydrogen drawn on the first atom labeled `host`. */
function withDrawnHydrogen(smiles: string, host: string): string {
  const molecule = parse(smiles);
  const atom = Array.from({ length: molecule.getAllAtoms() }, (_, index) => index).find(
    (index) => molecule.getAtomLabel(index) === host
  )!;
  const hydrogen = molecule.addAtom(1);
  molecule.setAtomX(hydrogen, molecule.getAtomX(atom) + 0.5);
  molecule.setAtomY(hydrogen, molecule.getAtomY(atom) + 0.8);
  molecule.addBond(atom, hydrogen, 1);
  return molecule.toMolfile();
}

/** V2000 or V3000 molfile of `smiles`, with every bond to `metal` written as a coordination bond (9). */
function dativeMolfile(smiles: string, metal: string, version: "V2000" | "V3000"): string {
  const molecule = parse(smiles);
  const molfile = version === "V3000" ? molecule.toMolfileV3() : molecule.toMolfile();
  const metalNumber = Array.from({ length: molecule.getAllAtoms() }, (_, index) => index).find(
    (index) => molecule.getAtomLabel(index) === metal
  )! + 1;
  const lines = molfile.split("\n");
  if (version === "V3000") {
    let inBonds = false;
    return lines.map((line) => {
      if (line.includes("BEGIN BOND")) inBonds = true;
      if (line.includes("END BOND")) inBonds = false;
      const match = /^M {2}V30 (\d+) 1 (\d+) (\d+)$/.exec(line);
      if (!inBonds || !match) return line;
      const [, index, first, second] = match;
      const bondedToMetal = Number(first) === metalNumber || Number(second) === metalNumber;
      const ligand = Number(first) === metalNumber ? second : first;
      return bondedToMetal && molecule.getAtomLabel(Number(ligand) - 1) === "P" ? `M  V30 ${index} 9 ${first} ${second}` : line;
    }).join("\n");
  }
  const atomCount = molecule.getAllAtoms();
  return lines.map((line, index) => {
    if (index < 4 + atomCount || !/^\s*\d+\s+\d+\s+1\s/.test(line)) return line;
    const first = Number(line.slice(0, 3));
    const second = Number(line.slice(3, 6));
    const ligand = first === metalNumber ? second : second === metalNumber ? first : -1;
    return ligand > 0 && molecule.getAtomLabel(ligand - 1) === "P" ? `${line.slice(0, 6)}  9${line.slice(9)}` : line;
  }).join("\n");
}

function atomsOf(resonance: NmrResonance): number[] {
  return resonance.atomRefs.map((ref) => ref.sourceAtomIndex);
}

function byAtom(result: NmrPredictionResult, nucleus: NmrNucleus, atom: number): NmrResonance | undefined {
  return result.resonances.find((resonance) => resonance.nucleus === nucleus && atomsOf(resonance).includes(atom));
}

/** What a reader compares: shift, method, tier, atoms and environment, per resonance. */
function signals(result: NmrPredictionResult): string[] {
  return result.resonances.map((resonance) =>
    [
      resonance.nucleus,
      resonance.deltaPpm,
      resonance.method,
      resonance.tier ?? "-",
      resonance.equivalentNuclei,
      atomsOf(resonance).join(","),
      resonance.evidence?.environmentCode ?? resonance.reference?.environmentCode ?? ""
    ].join(" ")
  );
}

/** What stays the same between a plain-bond and a dative-bond drawing: nucleus, atoms and proton count
 *  per signal. Shifts may differ a little (OpenChemLib codes a metal-ligand bond differently). */
function signalAtoms(result: NmrPredictionResult): string[] {
  return result.resonances.map((resonance) => `${resonance.nucleus} ${resonance.equivalentNuclei} ${atomsOf(resonance).join(",")}`);
}

/** No phosphorus hydrogen in any form, and the same ¹H and ¹³C signals (atoms and proton counts) as `plain`. */
async function expectSameSignals(plain: string, forms: readonly ChemicalStructureInput[]): Promise<void> {
  for (const form of [{ format: "smiles" as const, value: plain }, ...forms]) {
    const { molecule } = normalizeStructure(form);
    for (const atom of phosphorusAtoms(molecule)) expect(molecule.getAllHydrogens(atom)).toBe(0);
  }
  // Not ³¹P: a metal-bound phosphorus may have a ³¹P match in one form and none in the other.
  for (const nuclei of [["1H"], ["13C"]] as NmrNucleus[][]) {
    for (const predictor of [gnn, hose]) {
      const expected = signalAtoms(await predictor.predict(request(plain, nuclei)));
      expect(expected.length).toBeGreaterThan(0);
      for (const form of forms) expect(signalAtoms(await predictor.predict(request(form, nuclei)))).toEqual(expected);
    }
  }
}

interface ReportView {
  /** The table's Confidence cell for the row whose Atoms cell is `atoms`. */
  confidence(atoms: string): string | undefined;
  /** The figure peak's shown confidence tier. */
  peakConfidence(resonance: NmrResonance): string | undefined;
  text: string;
}

function reportOf(structure: string, result: NmrPredictionResult): ReportView {
  const report = composePredictionReport(
    { objectId: "o", structureFormat: "smiles", structure, sourceFingerprint: "fp" } as PluginSelectedMolecule,
    result
  );
  const table = report.sections.find((section) => section.kind === "table") as { columns: string[]; rows: string[][] };
  const figure = report.sections.find((section) => section.kind === "linkedFigure") as {
    spectrum: { peaks: { id: string; confidence?: string }[] };
  };
  return {
    confidence: (atoms) =>
      table.rows.find((cells) => cells[table.columns.indexOf("Atoms")] === atoms)?.[table.columns.indexOf("Confidence")],
    peakConfidence: (resonance) => figure.spectrum.peaks.find((item) => item.id === resonance.id)?.confidence,
    text: JSON.stringify(report.sections)
  };
}

function phosphorusAtoms(molecule: OCL.Molecule): number[] {
  return Array.from({ length: molecule.getAllAtoms() }, (_, atom) => atom).filter((atom) => molecule.getAtomicNo(atom) === 15);
}

const PPH3 = "P(c1ccccc1)(c1ccccc1)c1ccccc1";
const COMPLEXES: Record<string, string> = {
  "PdCl2(PPh3)2": `Cl[Pd](Cl)(${PPH3})${PPH3}`,
  "PtCl2(PMe3)2": "CP(C)(C)[Pt](Cl)(Cl)P(C)(C)C",
  "RuCl2(PPh3)3": `Cl[Ru](Cl)(${PPH3})(${PPH3})${PPH3}`,
  "AuCl(PPh3)": `Cl[Au]${PPH3}`,
  "PdCl2(dppe)": "Cl[Pd]1(Cl)P(c2ccccc2)(c2ccccc2)CCP1(c1ccccc1)c1ccccc1",
  "PtCl(PMe3)(dppe)": "CP(C)(C)[Pt]1(Cl)P(c2ccccc2)(c2ccccc2)CCP1(c1ccccc1)c1ccccc1",
  "Au(PPh3)Me": `C[Au]${PPH3}`
};

describe("the metal test (domain/metals.ts)", () => {
  it("counts metals, not the metalloids B, Si, Ge, As, Sb, Te", () => {
    for (const metal of [3, 11, 12, 13, 19, 20, 26, 29, 30, 31, 46, 50, 57, 64, 78, 79, 80, 82, 83, 92]) {
      expect(isMetalAtomicNumber(metal)).toBe(true);
    }
    for (const nonmetal of [1, 2, 5, 6, 7, 8, 9, 14, 15, 16, 17, 32, 33, 34, 35, 51, 52, 53, 54, 85, 86]) {
      expect(isMetalAtomicNumber(nonmetal)).toBe(false);
    }
    expect([26, 46, 78, 79, 44, 57, 92].every(isTransitionMetalAtomicNumber)).toBe(true);
    expect([3, 11, 12, 13, 20, 50].some(isTransitionMetalAtomicNumber)).toBe(false);
  });

  it("counts a bonded metal or a transition metal, never a plain counter-ion", () => {
    expect(countedMetalAtoms(parse("[Na+].[O-]C(=O)c1ccccc1"))).toEqual([]);
    expect(countedMetalAtoms(parse("[K+].[Li+].[Mg+2].[Ca+2].[Cl-].[Cl-].[Cl-].[Cl-].[Cl-].[Cl-]"))).toEqual([]);
    expect(countedMetalAtoms(parse("[O-]C(=O)c1ccccc1.[Na+]")).length).toBe(0);
    expect(countedMetalAtoms(parse("[Na]OC(=O)c1ccccc1")).length).toBe(1);
    expect(countedMetalAtoms(parse("C[Mg]Br")).length).toBe(1);
    expect(countedMetalAtoms(parse("c1ccccc1.[Pd]")).length).toBe(1);
    expect(countedMetalAtoms(parse("C[Si](C)(C)C"))).toEqual([]);
    expect(countedMetalAtoms(parse("c1ccccc1B(O)O"))).toEqual([]);
  });
});

describe("no invented hydrogen on a metal-bound phosphorus", () => {
  for (const [name, smiles] of Object.entries(COMPLEXES)) {
    it(`${name}: no P–H ¹H class, and the phosphorus carries no hydrogen`, async () => {
      const { molecule } = normalizeStructure({ format: "smiles", value: smiles });
      const phosphorus = phosphorusAtoms(molecule);
      expect(phosphorus.length).toBeGreaterThan(0);
      for (const atom of phosphorus) expect(molecule.getAllHydrogens(atom)).toBe(0);
      const context = prepareProductionLookup(molecule, 4);
      for (const atom of phosphorus) {
        expect(context.protonClasses.some((atoms) => atoms.includes(atom))).toBe(false);
        expect(productionEnvironmentCodes(context, "31P", atom)[0]).toMatch(/^Pq0h0\(/);
      }
      for (const predictor of [gnn, hose]) {
        const result = await predictor.predict(request(smiles, ["1H"]));
        expect(result.resonances.some((resonance) => atomsOf(resonance).some((atom) => phosphorus.includes(atom)))).toBe(false);
        expect(result.warnings.some((warning) => (warning.atomIndices ?? []).some((atom) => phosphorus.includes(atom)))).toBe(false);
        expect(NmrPredictionResultSchema.safeParse(result).success).toBe(true);
      }
    }, 60_000);
  }

  it("keeps the drawn hydrogen of Ph2PH on a metal: one hydrogen in the molecule, the codes and the features", () => {
    const molfile = withDrawnHydrogen("Cl[Pd](Cl)P(c1ccccc1)c1ccccc1", "P");
    const drawn: ChemicalStructureInput[] = [
      { format: "molfile-v2000", value: molfile },
      // The same drawing with the P–Pd bond written as a coordination bond (type 9).
      { format: "molfile-v2000", value: molfile.replace(/^(\s+2\s+4\s+)1(\s)/m, "$19$2") },
      { format: "smiles", value: "Cl[Pd](Cl)[PH](c1ccccc1)c1ccccc1" },
      { format: "smiles", value: "Cl[Pd](Cl)<-[PH](c1ccccc1)c1ccccc1" }
    ];
    expect(drawn[1].value).not.toBe(molfile);
    for (const structure of drawn) {
      const { molecule } = normalizeStructure(structure);
      const [phosphorus] = phosphorusAtoms(molecule);
      expect(molecule.getAllHydrogens(phosphorus)).toBe(1);
      const context = prepareProductionLookup(molecule, 4);
      expect(context.protonClasses.filter((atoms) => atoms.includes(phosphorus))).toHaveLength(1);
      expect(productionEnvironmentCodes(context, "1H", phosphorus)[0]).toMatch(/^Pq0h1\(/);
      const features = featurizeMolecule(molecule);
      const node = features.heavyAtomIndexMap.indexOf(phosphorus);
      expect(features.atoms[node][GNN_ATOM_FEATURE_NAMES.indexOf("totalHydrogens/4")]).toBe(1 / 4);
    }
  });

  it("does not invent a hydrogen on R2P bonded to a metal (phosphide or HPR2 is ambiguous)", () => {
    const { molecule } = normalizeStructure({ format: "smiles", value: "Cl[Pd](Cl)P(c1ccccc1)c1ccccc1" });
    expect(molecule.getAllHydrogens(phosphorusAtoms(molecule)[0])).toBe(0);
    const bridged = normalizeStructure({ format: "smiles", value: "Cl[Pd]1P(c2ccccc2)(c2ccccc2)[Pd](Cl)P1(c1ccccc1)c1ccccc1" }).molecule;
    for (const atom of phosphorusAtoms(bridged)) expect(bridged.getAllHydrogens(atom)).toBe(0);
  });

  it("PMe3 on Pt: no invented hydrogen and the same signals with plain or dative bonds in SMILES, V2000 and V3000", async () => {
    const plain = "CP(C)(C)[Pt](Cl)(Cl)P(C)(C)C";
    const forms: ChemicalStructureInput[] = [
      { format: "smiles", value: "CP(C)(C)->[Pt](Cl)(Cl)<-P(C)(C)C" },
      { format: "molfile-v2000", value: parse(plain).toMolfile() },
      { format: "molfile-v2000", value: dativeMolfile(plain, "Pt", "V2000") },
      { format: "molfile-v3000", value: parse(plain).toMolfileV3() },
      { format: "molfile-v3000", value: dativeMolfile(plain, "Pt", "V3000") }
    ];
    // The dative files really are read as OpenChemLib metal-ligand bonds, and are taken as parsed.
    for (const form of [forms[0], forms[2], forms[4]]) {
      const raw = form.format === "smiles" ? OCL.Molecule.fromSmiles(form.value) : OCL.Molecule.fromMolfile(form.value);
      const types = Array.from({ length: raw.getAllBonds() }, (_, bond) => raw.getBondType(bond));
      expect(types.filter((type) => type === OCL.Molecule.cBondTypeMetalLigand)).toHaveLength(2);
      expect(normalizeStructure(form).molecule.getBondType(types.indexOf(OCL.Molecule.cBondTypeMetalLigand)))
        .toBe(OCL.Molecule.cBondTypeMetalLigand);
    }
    await expectSameSignals(plain, forms);
  }, 60_000);

  it("does the same for Au(PPh3)Cl and Pd(dppe)Cl2 written with SMILES dative bonds", async () => {
    await expectSameSignals(`Cl[Au]${PPH3}`, [{ format: "smiles", value: "Cl[Au]<-P(c1ccccc1)(c1ccccc1)c1ccccc1" }]);
    await expectSameSignals(COMPLEXES["PdCl2(dppe)"], [
      { format: "smiles", value: "Cl[Pd]1(Cl)<-P(c2ccccc2)(c2ccccc2)CCP->1(c1ccccc1)c1ccccc1" }
    ]);
  }, 60_000);

  it("leaves the charge-separated drawing ([P+]–[Pt−]) as drawn: no hydrogen, charged environment codes", async () => {
    const separated = "C[P+](C)(C)[Pt-2](Cl)(Cl)[P+](C)(C)C";
    const { molecule } = normalizeStructure({ format: "smiles", value: separated });
    for (const atom of phosphorusAtoms(molecule)) expect(molecule.getAllHydrogens(atom)).toBe(0);
    const carbon = await gnn.predict(request(separated, ["13C"]));
    expect(carbon.warnings.map((warning) => warning.code)).toContain(NmrWarningCodes.ChargedStructure);
    expect(carbon.resonances[0].reference?.environmentCode ?? carbon.resonances[0].evidence?.environmentCode).toContain("Pq1");
    const plain = await gnn.predict(request(COMPLEXES["PtCl2(PMe3)2"], ["13C"]));
    expect(signals(carbon)).not.toEqual(signals(plain));
  }, 60_000);

  it("keeps the user's structure, picture and source SMILES", async () => {
    for (const smiles of ["CP(C)(C)->[Pt](Cl)(Cl)<-P(C)(C)C", COMPLEXES["AuCl(PPh3)"], "[H][Pd](Cl)P(C)(C)C"]) {
      const structure = { format: "smiles" as const, value: smiles };
      const result = await hose.predict(request(structure, ["13C"]));
      expect(structure.value).toBe(smiles);
      expect(result.depiction).toEqual(buildStructureDepiction(parse(smiles)));
      expect(normalizeStructure(structure).normalized.canonicalSmiles).toBe(parse(smiles).toIsomericSmiles());
    }
    const molfile = withDrawnHydrogen("Cl[Pd]P(C)(C)C", "Pd");
    const raw = OCL.Molecule.fromMolfile(molfile);
    raw.ensureHelperArrays(OCL.Molecule.cHelperRings);
    expect((await hose.predict(request({ format: "molfile-v2000", value: molfile }, ["1H"]))).depiction)
      .toEqual(buildStructureDepiction(raw));
  });
});

/** A V2000 molfile of `smiles` as the app hands it over: plain bonds, no valence or radical fields. */
function plainMolfile(smiles: string): ChemicalStructureInput {
  const molecule = OCL.Molecule.fromSmiles(smiles);
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    molecule.setAtomAbnormalValence(atom, -1);
    molecule.setAtomRadical(atom, OCL.Molecule.cAtomRadicalStateNone);
  }
  return { format: "molfile-v2000", value: molecule.toMolfile() };
}

function parsed(structure: ChemicalStructureInput): OCL.Molecule {
  const molecule = structure.format === "smiles" ? OCL.Molecule.fromSmiles(structure.value) : OCL.Molecule.fromMolfile(structure.value);
  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
  return molecule;
}

function atomsLabeled(molecule: OCL.Molecule, label: string): number[] {
  return Array.from({ length: molecule.getAllAtoms() }, (_, atom) => atom).filter((atom) => molecule.getAtomLabel(atom) === label);
}

/** The normalized molecule has the atoms, bonds, hydrogens and valences of the parsed one. */
function expectAsParsed(structure: ChemicalStructureInput): void {
  const raw = parsed(structure);
  const { molecule } = normalizeStructure(structure);
  expect(molecule.getAllAtoms()).toBe(raw.getAllAtoms());
  for (let atom = 0; atom < raw.getAllAtoms(); atom += 1) {
    expect([molecule.getAtomLabel(atom), molecule.getAllHydrogens(atom), molecule.getAtomAbnormalValence(atom)])
      .toEqual([raw.getAtomLabel(atom), raw.getAllHydrogens(atom), raw.getAtomAbnormalValence(atom)]);
  }
  for (let bond = 0; bond < raw.getAllBonds(); bond += 1) expect(molecule.getBondType(bond)).toBe(raw.getBondType(bond));
}

describe("dative bonds and other donors on a metal", () => {
  it("takes OpenChemLib metal-ligand bonds as parsed, with every hydrogen", () => {
    for (const smiles of ["[Li+]<-[PH-]C", "C[CH2-]->[Mg+]Br", "[Li+]<-[CH2-]C", "[Li+]<-[BH4-]", "CP(C)(C)->[Pt](Cl)(Cl)<-P(C)(C)C"]) {
      expectAsParsed({ format: "smiles", value: smiles });
    }
    expect(normalizeStructure({ format: "smiles", value: "[Li+]<-[PH-]C" }).molecule.getAllHydrogens(1)).toBe(1);
    expect(normalizeStructure({ format: "smiles", value: "C[CH2-]->[Mg+]Br" }).molecule.getAllHydrogens(1)).toBe(2);
  });

  const DONORS: [string, string, string][] = [
    ["Me2S", "CS(C)[Pt](Cl)Cl", "S"],
    ["thiophene", "C1=CC=CS1[Pt](Cl)Cl", "S"],
    ["DMSO bound through S", "CS(=O)(C)[Pt](Cl)Cl", "S"],
    ["a bridging thiolate", "Cl[Pt]S(C)[Pt]Cl", "S"],
    ["a thiolate", "CS[Pt]Cl", "S"],
    ["Me2Se", "C[Se](C)[Pt](Cl)Cl", "Se"],
    ["Me2Te", "C[Te](C)[Pt](Cl)Cl", "Te"],
    ["AsPh3", "c1ccccc1[As](c1ccccc1)(c1ccccc1)[Au]Cl", "As"],
    ["SbPh3", "c1ccccc1[Sb](c1ccccc1)(c1ccccc1)[Au]Cl", "Sb"]
  ];
  for (const [name, smiles, donor] of DONORS) {
    it(`${name} on a metal, drawn with plain bonds: no invented hydrogen on ${donor}`, async () => {
      const structure = plainMolfile(smiles);
      const { molecule } = normalizeStructure(structure);
      const atoms = atomsLabeled(molecule, donor);
      for (const atom of atoms) expect(molecule.getAllHydrogens(atom)).toBe(0);
      const context = prepareProductionLookup(molecule, 4);
      for (const atom of atoms) expect(context.protonClasses.some((members) => members.includes(atom))).toBe(false);
      for (const options of [OPTIONS, { ...OPTIONS, ignoreLabileHydrogens: false }]) {
        const result = await gnn.predict({ ...request(structure, ["1H"]), options });
        expect(result.resonances.some((resonance) => atomsOf(resonance).some((atom) => atoms.includes(atom)))).toBe(false);
        // No labile-proton or other notice about the donor (As, Sb, Se and Te are named as unsupported).
        const notices = result.warnings.filter((warning) => warning.code !== NmrWarningCodes.UnsupportedElement);
        expect(notices.some((warning) => (warning.atomIndices ?? []).some((atom) => atoms.includes(atom)))).toBe(false);
      }
    }, 60_000);
  }

  it("keeps a drawn S–H on a metal: one hydrogen in the molecule, the codes and the features", () => {
    const { molecule } = normalizeStructure({ format: "molfile-v2000", value: withDrawnHydrogen("Cl[Pt]SC", "S") });
    const [sulfur] = atomsLabeled(molecule, "S");
    expect(molecule.getAllHydrogens(sulfur)).toBe(1);
    expect(productionEnvironmentCodes(prepareProductionLookup(molecule, 4), "1H", sulfur)[0]).toMatch(/^Sq0h1\(/);
    const features = featurizeMolecule(molecule);
    expect(features.atoms[features.heavyAtomIndexMap.indexOf(sulfur)][GNN_ATOM_FEATURE_NAMES.indexOf("totalHydrogens/4")]).toBe(1 / 4);
  });

  it("gives no O, N or C donor an invented hydrogen, and leaves a carbene carbon as OpenChemLib reads it", () => {
    for (const smiles of ["CO(C)[Pt]Cl", "CN(C)(C)[Pt]Cl", "C1=CC=CC=N1[Pt]Cl", "CC#N[Pt]Cl", "CC(C)=O[Pt]Cl", "CN1C=CN(C)C1[Pd]Cl"]) {
      const structure = plainMolfile(smiles);
      expectAsParsed(structure);
      const { molecule } = normalizeStructure(structure);
      for (const label of ["O", "N"]) for (const atom of atomsLabeled(molecule, label)) expect(molecule.getAllHydrogens(atom)).toBe(0);
    }
  });

  it("splits the CH2 of a P-chiral phosphine on Au, as the app does after predicting", async () => {
    // Cl–Au–P(Me)(Et)Ph: atom 4 is the ethyl CH2. Without the invented P–H the phosphorus is a
    // stereocentre, so the CH2 hydrogens are diastereotopic.
    for (const structure of [plainMolfile("Cl[Au]P(C)(CC)c1ccccc1"), { format: "smiles" as const, value: "Cl[Au]P(C)(CC)c1ccccc1" }]) {
      const req = request(structure, ["1H"]);
      const result = applyDiastereotopicSplit(await gnn.predict(req), req);
      const methylene = result.resonances.filter((resonance) => resonance.nucleus === "1H" && atomsOf(resonance).includes(4));
      expect(methylene).toHaveLength(2);
      for (const resonance of methylene) {
        expect(resonance.flags).toContain(DIASTEREOTOPIC_SPLIT_FLAG);
        expect(resonance.equivalentNuclei).toBe(1);
      }
    }
  }, 60_000);

  it("leaves a phosphorus or sulfur with a radical mark exactly as parsed", () => {
    for (const [smiles, host] of [["Cl[Pt]P(C)C", "P"], ["Cl[Pt]P(C)(C)C", "P"], ["Cl[Pt]S(C)C", "S"]]) {
      const molecule = OCL.Molecule.fromMolfile(withDrawnHydrogen(smiles, host));
      molecule.setAtomRadical(atomsLabeled(molecule, host)[0], OCL.Molecule.cAtomRadicalStateD);
      expectAsParsed({ format: "molfile-v2000", value: molecule.toMolfile() });
    }
  });
});

describe("structures without a metal are unchanged", () => {
  const UNCHANGED: Record<string, { smiles: string; hydrogensOnP?: number[] }> = {
    PMe3: { smiles: "CP(C)C", hydrogensOnP: [0] },
    PPh3: { smiles: PPH3, hydrogensOnP: [0] },
    "Ph3P=O": { smiles: "O=P(c1ccccc1)(c1ccccc1)c1ccccc1", hydrogensOnP: [0] },
    PF5: { smiles: "FP(F)(F)(F)F", hydrogensOnP: [0] },
    "Ph3P=CH2": { smiles: "C=P(c1ccccc1)(c1ccccc1)c1ccccc1", hydrogensOnP: [0] },
    PPh5: { smiles: "c1ccccc1P(c1ccccc1)(c1ccccc1)(c1ccccc1)c1ccccc1", hydrogensOnP: [0] },
    "[PPh4]Br": { smiles: "[Br-].c1ccccc1[P+](c1ccccc1)(c1ccccc1)c1ccccc1", hydrogensOnP: [0] },
    PhPH2: { smiles: "Pc1ccccc1", hydrogensOnP: [2] },
    Ph2PH: { smiles: "c1ccccc1Pc1ccccc1", hydrogensOnP: [1] },
    "dimethyl phosphite": { smiles: "CO[PH](=O)OC", hydrogensOnP: [1] },
    benzene: { smiles: "c1ccccc1" },
    "sodium benzoate": { smiles: "[Na+].[O-]C(=O)c1ccccc1" },
    "potassium acetate": { smiles: "[K+].CC(=O)[O-]" }
  };

  for (const [name, { smiles, hydrogensOnP }] of Object.entries(UNCHANGED)) {
    it(`${name}: parsed as before, and the metal step returns the result object itself`, async () => {
      const { molecule, drawnMolecule } = normalizeStructure({ format: "smiles", value: smiles });
      const raw = parse(smiles);
      expect(drawnMolecule).toBeUndefined();
      expect(new OCL.Canonizer(molecule).getIDCode()).toBe(new OCL.Canonizer(raw).getIDCode());
      for (let atom = 0; atom < raw.getAllAtoms(); atom += 1) {
        expect(molecule.getAllHydrogens(atom)).toBe(raw.getAllHydrogens(atom));
        expect(molecule.getAtomAbnormalValence(atom)).toBe(raw.getAtomAbnormalValence(atom));
      }
      if (hydrogensOnP) expect(phosphorusAtoms(molecule).map((atom) => molecule.getAllHydrogens(atom))).toEqual(hydrogensOnP);
      for (const nuclei of [["1H"], ["13C"], ["31P"]] as NmrNucleus[][]) {
        const result = await hose.predict(request(smiles, nuclei));
        expect(applyMetalProximityTiers(result, molecule)).toBe(result);
        expect(result.resonances.every((resonance) => resonance.nucleus === "19F" || resonance.tier === undefined)).toBe(true);
      }
    }, 60_000);
  }

  it("keeps today's notice for sodium benzoate", async () => {
    const result = await gnn.predict(request("[Na+].[O-]C(=O)c1ccccc1", ["13C"]));
    const notices = result.warnings.filter((warning) => warning.code === NmrWarningCodes.UnsupportedElement);
    expect(notices).toEqual([{
      code: NmrWarningCodes.UnsupportedElement,
      message: "Unsupported element(s) Na are preserved, but shifts involving them are omitted unless a database match exists.",
      severity: "warning",
      atomIndices: [0],
      details: { elements: ["Na"] }
    }]);
    expect(result.resonances.some((resonance) => resonance.tier === "low")).toBe(false);
  }, 60_000);

  it("keeps the general notice for unsupported elements that are not metals", async () => {
    const { warnings } = await hose.predict(request("C[Si](C)(C)C", ["1H"]));
    expect(warnings.find((warning) => warning.code === NmrWarningCodes.UnsupportedElement)?.message)
      .toBe("Unsupported element(s) Si are preserved, but shifts involving them are omitted unless a database match exists.");
  });
});

describe("the metal notice", () => {
  async function notice(smiles: string, nucleus: NmrNucleus = "13C"): Promise<string[]> {
    return (await hose.predict(request(smiles, [nucleus]))).warnings
      .filter((warning) => warning.code === NmrWarningCodes.UnsupportedElement)
      .map((warning) => warning.message);
  }

  it("names the metals once, in one notice, and promises no correction", async () => {
    for (const [smiles, list] of [
      [COMPLEXES["PtCl2(PMe3)2"], "Pt"],
      ["Cl[Pd]Cl.Cl[Pt]Cl", "Pd and Pt"],
      ["Cl[Pd]Cl.Cl[Pt]Cl.Cl[Fe]Cl", "Fe, Pd and Pt"]
    ]) {
      expect(await notice(smiles)).toEqual([
        `This predictor was not trained on ${list} compounds. Values it gives near ${list} have reduced confidence and are not corrected for the metal.`
      ]);
    }
  });

  it("keeps the general sentence for other unsupported elements in the same notice, and fits it to the signals shown", async () => {
    const mixed = "C[Si](C)(C)C[Pd]Cl.[Na+].[Cl-]";
    const [silent] = await notice(mixed, "31P");
    expect(silent).toMatch(/^This predictor was not trained on Pd compounds\. /);
    expect(silent).toContain("Unsupported element(s) Na, Si are preserved, but shifts involving them are omitted unless a database match exists.");
    // The CH2 between Si and Pd has an estimate, so the sentence cannot say that only matches are shown.
    const [estimated] = await notice(mixed, "13C");
    expect(estimated).toContain("Unsupported element(s) Na, Si are preserved; the shifts shown on or next to them are ");
    expect(estimated).toContain("typical-value estimates");
    expect(estimated).not.toContain("omitted");
  });
});

describe("honest tiers next to a metal", () => {
  /** Cl–Pd–C1–C2–…–C8: carbon k is k bonds from Pd (atom index k + 1). */
  const CHAIN = "Cl[Pd]CCCCCCCC";
  const atomAt = (bonds: number): number => bonds + 1;

  it("lowers ¹³C and ¹H tiers at 2 and 3 bonds, caps them at medium at 4 and 5, and leaves 6 alone", async () => {
    for (const nuclei of [["13C"], ["1H"]] as NmrNucleus[][]) {
      const result = await gnn.predict(request(CHAIN, nuclei));
      for (const bonds of [2, 3]) expect(byAtom(result, nuclei[0], atomAt(bonds))?.tier).toBe("low");
      for (const bonds of [4, 5]) expect(["low", "medium"]).toContain(byAtom(result, nuclei[0], atomAt(bonds))?.tier);
    }
    // These ¹³C GNN tiers were high before the step; 4 and 5 bonds are now medium and 6 stays high.
    const bound = await gnn.predict(request(CHAIN, ["13C"]));
    expect(byAtom(bound, "13C", atomAt(4))?.tier).toBe("medium");
    expect(byAtom(bound, "13C", atomAt(5))?.tier).toBe("medium");
    expect(byAtom(bound, "13C", atomAt(6))?.tier).toBe("high");
  }, 60_000);

  it("applies the same distances to HOSE lookup values and shows them in the report", async () => {
    const result = await hose.predict(request(CHAIN, ["13C"]));
    const report = reportOf(CHAIN, result);
    const confidence = (bonds: number): string | undefined => report.confidence(String(atomAt(bonds)));
    for (const bonds of [2, 3]) {
      const resonance = byAtom(result, "13C", atomAt(bonds))!;
      expect(resonance.evidence?.method).toBe("hose-fragment");
      expect(confidence(bonds)).toMatch(/^low · (near a metal · )?s/);
      expect(report.peakConfidence(resonance)).toBe("low");
    }
    // These match tiers were high; the cap lowered them, and the basis says why.
    expect(confidence(3)).toMatch(/^low · near a metal · s/);
    for (const bonds of [4, 5]) expect(confidence(bonds)).toMatch(/^medium · near a metal · s/);
    expect(confidence(6)).toMatch(/^high · s/);
  });

  it("says \"near a metal\" for a capped GNN signal, and gives the tier rules next to a metal only then", async () => {
    const result = await gnn.predict(request(CHAIN, ["13C"]));
    const report = reportOf(CHAIN, result);
    expect(report.confidence(String(atomAt(4)))).toMatch(/^medium · near a metal · /);
    expect(report.confidence(String(atomAt(6)))).toMatch(/^high · /);
    expect(report.confidence(String(atomAt(6)))).not.toContain("near a metal");
    expect(report.text).toContain("Near a metal, a separate step then lowers these tiers");
    const free = reportOf("CCCCCCCCCl", await gnn.predict(request("CCCCCCCCCl", ["13C"])));
    expect(free.text).not.toContain("near a metal");
    expect(free.text).not.toContain("Near a metal");
  }, 60_000);

  it("uses the smallest distance in a class, never raises a tier, and leaves rule estimates alone", () => {
    const molecule = normalizeStructure({ format: "smiles", value: CHAIN }).molecule;
    const resonance = (id: string, atoms: number[], extra: Partial<NmrResonance>): NmrResonance => ({
      id,
      nucleus: "13C",
      deltaPpm: 30,
      atomRefs: atoms.map((atom) => ({ sourceAtomIndex: atom, element: "C", equivalentCount: 1 })),
      flags: [],
      ...extra
    });
    const result: NmrPredictionResult = {
      schemaVersion: "1",
      sourceFingerprint: "fp",
      backend: { id: "test", version: "1", method: "gnn" },
      generatedAt: "t",
      warnings: [],
      resonances: [
        resonance("class", [atomAt(7), atomAt(3)], { method: "GNN prediction", tier: "high" }),
        resonance("already-low", [atomAt(5)], { method: "GNN prediction", tier: "low" }),
        resonance("hose-high", [atomAt(4)], {
          source: "lookup",
          evidence: { method: "hose-fragment", matchedSphere: 4, sampleCount: 20 }
        }),
        resonance("hose-low", [atomAt(4)], {
          source: "lookup",
          evidence: { method: "hose-fragment", matchedSphere: 1, sampleCount: 20 }
        }),
        resonance("estimate", [atomAt(2)], {
          source: "rule-estimate",
          evidence: { method: "rule-estimated" },
          flags: ["rule-estimated"]
        }),
        resonance("far", [atomAt(6)], { method: "GNN prediction", tier: "high" })
      ]
    };
    const capped = applyMetalProximityTiers(result, molecule);
    const tierOf = (id: string) => capped.resonances.find((item) => item.id === id)?.tier;
    expect(capped.resonances.filter((item) => item.flags.includes(NEAR_METAL_FLAG)).map((item) => item.id))
      .toEqual(["class", "hose-high"]);
    expect(tierOf("class")).toBe("low");
    expect(tierOf("already-low")).toBe("low");
    expect(tierOf("hose-high")).toBe("medium");
    expect(tierOf("hose-low")).toBeUndefined();
    expect(tierOf("estimate")).toBeUndefined();
    expect(tierOf("far")).toBe("high");
    expect(capped.resonances.map((item) => item.deltaPpm)).toEqual(result.resonances.map((item) => item.deltaPpm));
    expect(applyMetalProximityTiers(capped, molecule)).toEqual(capped);
  });

  it("gives a hydride complex's signals the lowest tier", async () => {
    const hydride = "[H][Pd](Cl)P(C)(C)C";
    const { molecule } = normalizeStructure({ format: "smiles", value: hydride });
    const methyl = Array.from({ length: molecule.getAllAtoms() }, (_, atom) => atom).find((atom) => molecule.getAtomicNo(atom) === 6)!;
    for (const nuclei of [["1H"], ["13C"]] as NmrNucleus[][]) {
      const result = await gnn.predict(request(hydride, nuclei));
      expect(byAtom(result, nuclei[0], methyl)?.tier).toBe("low");
    }
    // A signal carried by the hydride itself (one bond from Pd) would be lowest too.
    const hydrogen = Array.from({ length: molecule.getAllAtoms() }, (_, atom) => atom).find((atom) => molecule.getAtomicNo(atom) === 1)!;
    const capped = applyMetalProximityTiers({
      schemaVersion: "1", sourceFingerprint: "fp", backend: { id: "t", version: "1", method: "gnn" }, generatedAt: "t", warnings: [],
      resonances: [{ id: "h", nucleus: "1H", deltaPpm: -10, method: "GNN prediction", tier: "high", flags: [],
        atomRefs: [{ sourceAtomIndex: hydrogen, element: "H", equivalentCount: 1 }] }]
    }, molecule);
    expect(capped.resonances[0].tier).toBe("low");
  }, 60_000);

  it("gives the lowest tier to p-cymene drawn beside RuCl2(PPh3), and says so once", async () => {
    const structure = `Cc1ccc(C(C)C)cc1.Cl[Ru](Cl)${PPH3}`;
    const cymene = Array.from({ length: 10 }, (_, atom) => atom);
    for (const nuclei of [["1H"], ["13C"]] as NmrNucleus[][]) {
      for (const predictor of [gnn, hose]) {
        const result = await predictor.predict(request(structure, nuclei));
        const cymeneSignals = result.resonances.filter((resonance) => atomsOf(resonance).some((atom) => cymene.includes(atom)));
        expect(cymeneSignals.length).toBeGreaterThan(0);
        const report = reportOf(structure, result);
        for (const resonance of cymeneSignals) {
          if (resonance.source === "rule-estimate") continue;
          // The confidence the report shows, not the bare field.
          expect(report.peakConfidence(resonance)).toBe("low");
        }
        const notices = result.warnings.filter((warning) => warning.code === NmrWarningCodes.UnsupportedElement);
        expect(notices).toHaveLength(1);
        expect(notices[0].message).toBe(
          `This predictor was not trained on Ru compounds. Values it gives near Ru have reduced confidence and are not corrected for the metal. ${SEPARATE_RING_NOTICE}`
        );
      }
    }
  }, 60_000);

  it("leaves a benzene ring alone when no metal is present", async () => {
    const result = await gnn.predict(request("c1ccccc1.CCO", ["13C"]));
    const free = await gnn.predict(request("c1ccccc1", ["13C"]));
    expect(byAtom(result, "13C", 0)?.tier).toBe(free.resonances[0].tier);
    expect(result.warnings.some((warning) => warning.message.includes(SEPARATE_RING_NOTICE))).toBe(false);
  }, 60_000);

  it("applies the same distances to ³¹P", async () => {
    // Cl–Pd–(CH2)n–PPh2: the phosphorus is n + 1 bonds from Pd. Its match tier alone would be high.
    const expected: [number, NmrResonance["tier"]][] = [[3, "low"], [4, "medium"], [5, "medium"], [6, undefined]];
    for (const [bonds, tier] of expected) {
      const result = await hose.predict(request(`Cl[Pd]${"C".repeat(bonds - 1)}P(c1ccccc1)c1ccccc1`, ["31P"]));
      expect(result.resonances).toHaveLength(1);
      expect(result.resonances[0].tier).toBe(tier);
      if (bonds === 6) expect(result.resonances[0].evidence).toMatchObject({ matchedSphere: 4 });
    }
  });
});

/** V2000 of `smiles` with the ring bonds written as aromatic (type 4) and every other bond as drawn. */
function aromaticRingMolfile(smiles: string): ChemicalStructureInput {
  const molecule = OCL.Molecule.fromSmiles(smiles);
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    molecule.setAtomAbnormalValence(atom, -1);
    molecule.setAtomRadical(atom, OCL.Molecule.cAtomRadicalStateNone);
  }
  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
  const lines = molecule.toMolfile().split("\n");
  const counts = lines[3]!;
  const atoms = Number(counts.slice(0, 3));
  const bonds = Number(counts.slice(3, 6));
  for (let bond = 0; bond < bonds; bond += 1) {
    const index = 4 + atoms + bond;
    if (!molecule.isRingBond(bond)) continue;
    const line = lines[index]!;
    lines[index] = `${line.slice(0, 6)}  4${line.slice(9)}`;
  }
  return { format: "molfile-v2000", value: lines.join("\n") };
}

describe("aromatic (type 4) ring bonds on a metal-bound donor", () => {
  for (const [name, smiles, label] of [
    ["thiophene S on Pt", "[Pt]S1C=CC=C1", "S"],
    ["phosphinine P on Pt", "[Pt]P1=CC=CC=C1", "P"]
  ] as const) {
    it(`${name}: no invented hydrogen, as with the alternating drawing`, () => {
      const aromatic = aromaticRingMolfile(smiles);
      expect(aromatic.value).toContain("  4  ");
      const hydrogens = (structure: ChemicalStructureInput): number[] => {
        const { molecule } = normalizeStructure(structure);
        return atomsLabeled(molecule, label).map((atom) => molecule.getImplicitHydrogens(atom));
      };
      expect(hydrogens(aromatic)).toEqual([0]);
      expect(hydrogens(plainMolfile(smiles))).toEqual([0]);
    });
  }

  it("a phosphine P bound to a metal with aromatic ring bonds elsewhere is unchanged", () => {
    const { molecule } = normalizeStructure(aromaticRingMolfile("[Pt]P(C)c1ccccc1"));
    const [phosphorus] = atomsLabeled(molecule, "P");
    expect(molecule.getImplicitHydrogens(phosphorus!)).toBe(0);
  });
});

/** A V2000 molfile written as the app writes one: plain bonds, charges in `M  CHG`. Atoms are
 *  [element, x, y]; bonds are [first, second, type] with 1-based atom numbers. */
function v2000(atoms: [string, number, number][], bonds: [number, number, number][], charges: [number, number][] = []): ChemicalStructureInput {
  const pad = (value: number | string, width = 3): string => String(value).padStart(width);
  const lines = ["", "  test", "", `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`];
  for (const [element, x, y] of atoms) {
    lines.push(`${pad(x.toFixed(4), 10)}${pad(y.toFixed(4), 10)}    0.0000 ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`);
  }
  for (const [first, second, type] of bonds) lines.push(`${pad(first)}${pad(second)}${pad(type)}  0  0  0  0`);
  if (charges.length > 0) lines.push(`M  CHG${pad(charges.length)}${charges.map(([atom, charge]) => ` ${pad(atom)} ${pad(charge)}`).join("")}`);
  lines.push("M  END");
  return { format: "molfile-v2000", value: lines.join("\n") };
}

interface RingDrawing {
  /** Bond types around each ring, from its first carbon. */
  orders?: number[];
  /** Type of every metal-carbon bond. */
  metalBond?: number;
  /** 1-based ring-carbon numbers carrying a drawn hydrogen atom. */
  drawnHydrogens?: number[];
  /** 1-based ring-carbon numbers carrying a methyl. */
  methylOn?: number[];
  charges?: [number, number][];
  /** Carbons per ring and number of rings (5 and 2: ferrocene; 6 and 1: an arene). */
  size?: number;
  rings?: number;
  metal?: string;
  extraOnMetal?: string[];
}

/** Ferrocene (or an arene complex) with a bond from the metal (atom 1) to every ring carbon (atoms 2…). */
function sandwich({
  orders = [2, 1, 2, 1, 1], metalBond = 1, drawnHydrogens = [], methylOn = [], charges = [],
  size = 5, rings = 2, metal = "Fe", extraOnMetal = []
}: RingDrawing = {}): ChemicalStructureInput {
  const atoms: [string, number, number][] = [[metal, 0, 0]];
  const bonds: [number, number, number][] = [];
  const carbons: number[] = [];
  for (let ring = 0; ring < rings; ring += 1) {
    const first = atoms.length + 1;
    for (let index = 0; index < size; index += 1) {
      const angle = (2 * Math.PI * index) / size;
      atoms.push(["C", Math.cos(angle), Math.sin(angle) * 0.4 + (ring === 0 ? 1.5 : -1.5)]);
      carbons.push(first + index);
    }
    for (let index = 0; index < size; index += 1) bonds.push([first + index, first + ((index + 1) % size), orders[index]]);
    for (let index = 0; index < size; index += 1) bonds.push([1, first + index, metalBond]);
  }
  for (const label of extraOnMetal) {
    atoms.push([label, 1.5, atoms.length * 0.1]);
    bonds.push([1, atoms.length, 1]);
  }
  for (const carbon of carbons) {
    const isMethylated = methylOn.includes(carbon);
    if (!drawnHydrogens.includes(carbon) && !isMethylated) continue;
    const [, x, y] = atoms[carbon - 1];
    atoms.push([isMethylated ? "C" : "H", x * 1.6, y * 1.3]);
    bonds.push([carbon, atoms.length, 1]);
  }
  return v2000(atoms, bonds, charges);
}

/** Ring carbons (atoms 2…) of a sandwich drawing, as 0-based indices. */
const ringCarbons = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);

/** The hydrogens the ¹H lookup and the GNN features see on `atoms`, from the normalized structure. */
function protonsOn(structure: ChemicalStructureInput, atoms: readonly number[]): { lookup: number; features: number; classes: number[][] } {
  const { molecule } = normalizeStructure(structure);
  const stripped = molecule.getCompactCopy();
  stripped.removeExplicitHydrogens();
  stripped.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
  const classes = prepareProductionLookup(molecule, 4).protonClasses
    .filter((members) => members.some((atom) => atoms.includes(atom))).map((members) => [...members]);
  const lookup = classes.flat().reduce((sum, atom) => sum + stripped.getImplicitHydrogens(atom), 0);
  const features = featurizeMolecule(molecule);
  const hydrogens = GNN_ATOM_FEATURE_NAMES.indexOf("totalHydrogens/4");
  const featureTotal = atoms.reduce((sum, atom) => sum + features.atoms[features.heavyAtomIndexMap.indexOf(atom)][hydrogens] * 4, 0);
  return { lookup, features: Math.round(featureTotal), classes };
}

describe("a π ring drawn with a plain bond from the metal to each carbon", () => {
  it("ferrocene with alternating or all-single ring bonds: 10 ring H in one set of ¹H environments", () => {
    for (const orders of [[2, 1, 2, 1, 1], [1, 1, 1, 1, 1]]) {
      const structure = sandwich({ orders });
      const protons = protonsOn(structure, ringCarbons(10));
      expect(protons.lookup).toBe(10);
      expect(protons.features).toBe(10);
      expect(protons.classes.flat().sort((a, b) => a - b)).toEqual(ringCarbons(10));
      const { molecule } = normalizeStructure(structure);
      for (const atom of ringCarbons(10)) expect(molecule.getAllHydrogens(atom)).toBe(1);
    }
  });

  it("counts drawn hydrogens once: still 10 H with some or all drawn, and the picture keeps the drawn atoms", async () => {
    // Drawn on the first ring only (atoms 2–6), and on both rings.
    for (const [drawn, atoms] of [[[2, 3, 4, 5, 6], 16], [[2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 21]] as const) {
      const structure = sandwich({ drawnHydrogens: [...drawn] });
      expect(protonsOn(structure, ringCarbons(10))).toMatchObject({ lookup: 10, features: 10 });
      const { molecule, normalized } = normalizeStructure(structure);
      for (const atom of ringCarbons(10)) expect(molecule.getAllHydrogens(atom)).toBe(1);
      const raw = parsed(structure);
      expect(raw.getAllAtoms()).toBe(atoms);
      expect(normalized.providerAtomCount).toBe(atoms);
      const result = await hose.predict(request(structure, ["1H"]));
      expect(result.depiction).toEqual(buildStructureDepiction(raw));
    }
  });

  it("monosubstituted ferrocene: 9 ring H, none on the substituted carbon", () => {
    const structure = sandwich({ methylOn: [2] });
    expect(protonsOn(structure, ringCarbons(10))).toMatchObject({ lookup: 9, features: 9 });
    const { molecule } = normalizeStructure(structure);
    expect(molecule.getAllHydrogens(1)).toBe(0);
    expect(molecule.getAllHydrogens(11)).toBe(3);
  });

  it("an arene on ruthenium (six Ru–C bonds): benzene's 6 H", () => {
    const structure = sandwich({ metal: "Ru", size: 6, rings: 1, orders: [2, 1, 2, 1, 2, 1], extraOnMetal: ["Cl", "Cl"] });
    expect(protonsOn(structure, ringCarbons(6))).toMatchObject({ lookup: 6, features: 6 });
  });

  it("ferrocene drawn as Fe²⁺ and two Cp⁻: 10 ring H, the charges as drawn", () => {
    // The fifth carbon of each ring (atoms 6 and 11) is the carbanion of C1=CC=C[C-]1.
    const charges: [number, number][] = [[1, 2], [6, -1], [11, -1]];
    const structure = sandwich({ charges });
    expect(protonsOn(structure, ringCarbons(10))).toMatchObject({ lookup: 10, features: 10 });
    const { molecule, normalized } = normalizeStructure(structure);
    expect([0, 5, 10].map((atom) => molecule.getAtomCharge(atom))).toEqual([2, -1, -1]);
    expect(normalized.warnings.find((warning) => warning.code === NmrWarningCodes.ChargedStructure)?.atomIndices).toEqual([0, 5, 10]);
  });

  it("gives the ring signals the lowest tier, with atom numbers, picture and warnings as drawn", async () => {
    const structure = sandwich();
    const { molecule } = normalizeStructure(structure);
    const raw = parsed(structure);
    const classes = prepareProductionLookup(molecule, 4).protonClasses.filter((members) => members.some((atom) => atom > 0));
    const ref = (atom: number, element: string) => ({ sourceAtomIndex: atom, element, equivalentCount: 1 });
    const result: NmrPredictionResult = {
      schemaVersion: "1", sourceFingerprint: "fp", backend: { id: "t", version: "1", method: "gnn" }, generatedAt: "t", warnings: [],
      resonances: classes.flatMap((members, index) => [
        { id: `h${index}`, nucleus: "1H" as const, deltaPpm: 4.1, method: "GNN prediction", tier: "high" as const, flags: [],
          equivalentNuclei: members.reduce((sum, atom) => sum + molecule.getAllHydrogens(atom), 0), atomRefs: members.map((atom) => ref(atom, "C")) },
        { id: `c${index}`, nucleus: "13C" as const, deltaPpm: 68, method: "GNN prediction", tier: "high" as const, flags: [],
          atomRefs: members.map((atom) => ref(atom, "C")) }
      ])
    };
    const capped = applyMetalProximityTiers(result, molecule);
    expect(capped.resonances.every((resonance) => resonance.tier === "low" && resonance.flags.includes(NEAR_METAL_FLAG))).toBe(true);
    const protons = capped.resonances.filter((resonance) => resonance.nucleus === "1H");
    expect(protons.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(10);
    // Same atoms and numbering as the drawing; the metal notice points at the iron.
    expect(molecule.getAllAtoms()).toBe(raw.getAllAtoms());
    for (let atom = 0; atom < raw.getAllAtoms(); atom += 1) expect(molecule.getAtomLabel(atom)).toBe(raw.getAtomLabel(atom));
    const predicted = await gnn.predict(request(structure, ["1H"]));
    expect(predicted.warnings.find((warning) => warning.code === NmrWarningCodes.UnsupportedElement)?.atomIndices).toEqual([0]);
    expect(predicted.depiction).toEqual(buildStructureDepiction(raw));
  }, 60_000);

  const UNCHANGED: [string, ChemicalStructureInput][] = [
    ["an iron σ-phenyl", plainMolfile("Cl[Fe](Cl)c1ccccc1")],
    ["a platinum ethylene", v2000([["Pt", 0, 0], ["C", -0.7, 1], ["C", 0.7, 1], ["Cl", -1, -1], ["Cl", 1, -1]],
      [[2, 3, 2], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]])],
    ["an allyl chain on Pd", v2000([["Pd", 0, 0], ["C", -1, 1], ["C", 0, 1.5], ["C", 1, 1], ["Cl", 0, -1]],
      [[2, 3, 2], [3, 4, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]])],
    ["two ring carbons on Pd", v2000(
      [["Pd", 0, 0], ...Array.from({ length: 6 }, (_, index): [string, number, number] => ["C", Math.cos(index), 2 + Math.sin(index)])],
      [[2, 3, 2], [3, 4, 1], [4, 5, 2], [5, 6, 1], [6, 7, 2], [7, 2, 1], [1, 2, 1], [1, 3, 1]])],
    ["a pyrrolyl ring bonded through all five atoms", v2000(
      [["Fe", 0, 0], ["N", 1, 1], ["C", 0.3, 1.9], ["C", -0.8, 1.6], ["C", -0.8, 0.4], ["C", 0.3, 0.1], ["Cl", 1.5, -1]],
      [[2, 3, 1], [3, 4, 2], [4, 5, 1], [5, 6, 2], [6, 2, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1], [1, 6, 1], [1, 7, 1]])],
    ["ferrocene with coordination bonds (type 9)", sandwich({ metalBond: 9 })],
    ["cyclopentadiene drawn unattached beside iron", v2000(
      [["Fe", 3, 0], ["C", 1, 0], ["C", 0.3, -0.9], ["C", -0.8, -0.6], ["C", -0.8, 0.6], ["C", 0.3, 0.9]],
      [[2, 3, 2], [3, 4, 1], [4, 5, 2], [5, 6, 1], [6, 2, 1]])]
  ];
  for (const [name, structure] of UNCHANGED) {
    it(`leaves ${name} exactly as parsed`, () => expectAsParsed(structure));
  }

  it("leaves a molecule without a metal byte-identical", () => {
    for (const structure of [sandwich({ metal: "C", rings: 1 }), plainMolfile("Cc1ccccc1"), plainMolfile("C1=CCC=C1")]) {
      const { molecule, drawnMolecule } = normalizeStructure(structure);
      expect(drawnMolecule).toBeUndefined();
      expect(molecule.toMolfile()).toBe(parsed(structure).toMolfile());
      expect(new OCL.Canonizer(molecule).getIDCode()).toBe(new OCL.Canonizer(parsed(structure)).getIDCode());
    }
  });
});

describe("π rings on a metal: two metals, large rings, clusters, cages and radicals", () => {
  const hydrogensOn = (structure: ChemicalStructureInput, atoms: readonly number[]): number[] => {
    const { molecule } = normalizeStructure(structure);
    return atoms.map((atom) => molecule.getAllHydrogens(atom));
  };
  /** A ring of `size` carbons (atoms first…) with the given ring bond types. */
  const ring = (first: number, size: number, orders: number[]): [number, number, number][] =>
    Array.from({ length: size }, (_, index) => [first + index, first + ((index + 1) % size), orders[index % orders.length]]);
  const ringAtoms = (size: number, y = 0): [string, number, number][] =>
    Array.from({ length: size }, (_, index) => ["C", Math.cos((2 * Math.PI * index) / size), y + Math.sin((2 * Math.PI * index) / size)]);

  it("benzene between two iron atoms, all six carbons bonded to both: 6 H", () => {
    const atoms: [string, number, number][] = [["Fe", 0, 2], ["Fe", 0, -2], ...ringAtoms(6), ["Cl", 1, 3], ["Cl", 1, -3]];
    const bonds = [...ring(3, 6, [2, 1]), ...[1, 2].flatMap((metal) => Array.from({ length: 6 }, (_, index): [number, number, number] => [metal, 3 + index, 1])),
      [1, 9, 1], [2, 10, 1]] as [number, number, number][];
    const structure = v2000(atoms, bonds);
    expect(hydrogensOn(structure, [2, 3, 4, 5, 6, 7])).toEqual([1, 1, 1, 1, 1, 1]);
    expect(protonsOn(structure, [2, 3, 4, 5, 6, 7])).toMatchObject({ lookup: 6, features: 6 });
  });

  it("ferrocenyl σ-bound to CpRu(CO)2: no H on the Ru-bound ferrocene carbon, 9 ferrocene ring H, 5 on the Ru ring", () => {
    // Fe (1) on both Cp rings (2–6, 7–11); Ru (12) on its Cp (13–17), two CO (18=19, 20=21) and by
    // one bond to carbon 2 of the first ferrocene ring.
    const atoms: [string, number, number][] = [["Fe", 0, 0], ...ringAtoms(5, 1.5), ...ringAtoms(5, -1.5),
      ["Ru", 3, 2], ...ringAtoms(5, 4).map(([element, x, y]): [string, number, number] => [element, x + 3, y]),
      ["C", 4, 1], ["O", 4.8, 0.4], ["C", 2.5, 0.8], ["O", 2.2, 0]];
    const bonds = [
      ...ring(2, 5, [2, 1, 2, 1, 1]), ...ring(7, 5, [2, 1, 2, 1, 1]), ...ring(13, 5, [2, 1, 2, 1, 1]),
      ...Array.from({ length: 10 }, (_, index): [number, number, number] => [1, 2 + index, 1]),
      ...Array.from({ length: 5 }, (_, index): [number, number, number] => [12, 13 + index, 1]),
      [12, 18, 1], [18, 19, 3], [12, 20, 1], [20, 21, 3], [12, 2, 1]
    ] as [number, number, number][];
    const structure = v2000(atoms, bonds);
    const ferrocene = ringCarbons(10);
    const ruRing = [12, 13, 14, 15, 16];
    const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
    expect(hydrogensOn(structure, [1])).toEqual([0]);
    expect(sum(hydrogensOn(structure, ferrocene))).toBe(9);
    expect(hydrogensOn(structure, ruRing)).toEqual([1, 1, 1, 1, 1]);
  });

  it("cyclooctatetraene with alternating bonds, iron on 3, 5 or 8 neighboring carbons: 8 H", () => {
    for (const bound of [3, 5, 8]) {
      const atoms: [string, number, number][] = [["Fe", 0, 3], ...ringAtoms(8), ["Cl", 1, 4]];
      const bonds = [...ring(2, 8, [2, 1]), ...Array.from({ length: bound }, (_, index): [number, number, number] => [1, 2 + index, 1]), [1, 10, 1]] as [number, number, number][];
      expect(hydrogensOn(v2000(atoms, bonds), ringCarbons(8))).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    }
  });

  it("ferrocene-like Cp on one metal of a dense metal cluster, metal bonds before or after the ring bonds: 5 H", () => {
    const metals = 7;
    const atoms: [string, number, number][] = [
      ...Array.from({ length: metals }, (_, index): [string, number, number] => ["Fe", Math.cos(index), Math.sin(index)]), ...ringAtoms(5, 3)];
    const cluster: [number, number, number][] = [];
    for (let first = 1; first <= metals; first += 1) for (let second = first + 1; second <= metals; second += 1) cluster.push([first, second, 1]);
    const cp = ring(metals + 1, 5, [2, 1, 2, 1, 1]);
    const metalCarbon = Array.from({ length: 5 }, (_, index): [number, number, number] => [1, metals + 1 + index, 1]);
    const carbons = Array.from({ length: 5 }, (_, index) => metals + index);
    for (const bonds of [[...cluster, ...metalCarbon, ...cp], [...cluster, ...cp, ...metalCarbon]]) {
      expect(hydrogensOn(v2000(atoms, bonds), carbons)).toEqual([1, 1, 1, 1, 1]);
    }
  });

  it("leaves cubane with iron σ-bound on three corners of one face exactly as parsed", () => {
    const corners: [string, number, number][] = [["C", 0, 0], ["C", 1, 0], ["C", 1, 1], ["C", 0, 1], ["C", 0.4, 0.3], ["C", 1.4, 0.3], ["C", 1.4, 1.3], ["C", 0.4, 1.3]];
    const structure = v2000([["Fe", 0.5, -1], ...corners, ["Cl", 0.5, -2]], [
      ...ring(2, 4, [1]), ...ring(6, 4, [1]), [2, 6, 1], [3, 7, 1], [4, 8, 1], [5, 9, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 10, 1]
    ]);
    expectAsParsed(structure);
    expect(hydrogensOn(structure, ringCarbons(8))).toEqual([0, 0, 0, 1, 1, 1, 1, 1]);
  });

  it("keeps a drawn radical on a ring carbon and still gives the other ring carbons their hydrogens", () => {
    // Atom 6 (0-based 5) is the carbon between the two single ring bonds of the first ring.
    const plain = sandwich();
    const structure = { ...plain, value: plain.value.replace("M  END", "M  RAD  1   6   2\nM  END") };
    const raw = parsed(structure);
    expect(raw.getAtomRadical(5)).toBe(OCL.Molecule.cAtomRadicalStateD);
    const { molecule } = normalizeStructure(structure);
    expect(molecule.getAtomRadical(5)).toBe(OCL.Molecule.cAtomRadicalStateD);
    expect(molecule.getAtomAbnormalValence(5)).toBe(raw.getAtomAbnormalValence(5));
    expect(hydrogensOn(structure, ringCarbons(10))).toEqual([1, 1, 1, 1, raw.getAllHydrogens(5), 1, 1, 1, 1, 1]);
  });
});

describe("the notice for an amine on a metal", () => {
  const notices = (structure: ChemicalStructureInput): string[] =>
    renderNotices(normalizeStructure(structure).notices, { resonances: [], nuclei: ["1H"] }).map((warning) => warning.message);
  const count = (structure: ChemicalStructureInput): number =>
    notices(structure).join(" ").split(AMINE_NOTICE).length - 1;

  it("adds the sentence once for R2NH- and NH3-type nitrogen with a plain bond to platinum", () => {
    for (const smiles of ["CN(C)[Pt](Cl)Cl", "N[Pt](Cl)(Cl)N", "CN[Pt](Cl)Cl"]) {
      expect(count(plainMolfile(smiles))).toBe(1);
      expect(notices(plainMolfile(smiles))).toContain(
        `This predictor was not trained on Pt compounds. Values it gives near Pt have reduced confidence and are not corrected for the metal. ${AMINE_NOTICE}`
      );
    }
  });

  it("does not add it for drawn hydrogens, pyridine, a tertiary amine or a structure without a metal", () => {
    const structures = [
      // H3N–PtCl2–NH3 and Me2NH–PtCl2 with every N–H drawn as an atom.
      v2000([["Pt", 0, 0], ["Cl", 0, 1], ["Cl", 0, -1], ["N", -1, 0], ["N", 1, 0],
        ["H", -1.5, 0.8], ["H", -1.8, 0], ["H", -1.5, -0.8], ["H", 1.5, 0.8], ["H", 1.8, 0], ["H", 1.5, -0.8]],
      [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1], [4, 6, 1], [4, 7, 1], [4, 8, 1], [5, 9, 1], [5, 10, 1], [5, 11, 1]]),
      v2000([["Pt", 0, 0], ["Cl", 0, 1], ["Cl", 0, -1], ["N", -1, 0], ["C", -1.5, 0.8], ["C", -1.5, -0.8], ["H", -1.9, 0]],
        [[1, 2, 1], [1, 3, 1], [1, 4, 1], [4, 5, 1], [4, 6, 1], [4, 7, 1]]),
      plainMolfile("C1=CC=CC=N1[Pt](Cl)Cl"),
      aromaticRingMolfile("[Pt](Cl)(Cl)N1=CC=CC=C1"),
      plainMolfile("CN(C)(C)[Pt](Cl)Cl"),
      plainMolfile("CNC"),
      plainMolfile("N")
    ];
    expect(parsed(structures[0]).getAllAtoms()).toBe(11);
    for (const structure of structures) expect(count(structure)).toBe(0);
  });
});
