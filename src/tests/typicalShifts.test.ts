import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import * as OCL from "openchemlib";
import { describe, expect, it } from "vitest";

import {
  collectIlm,
  collectNmrexp,
  collectNmrshiftdb2,
  createCollector,
  serializeTable,
  summarize
} from "../../scripts/typical-shifts";
import { normalizeStructure } from "../application/normalizeStructure";
import { sourceReferenceBucket } from "../providers/ocl/benchmark";
import { classifyTypicalShiftAtom } from "../providers/typical/classifyAtom";
import { HAND_SET_SHIFTS } from "../providers/typical/handSetShifts";
import {
  allTableKinds,
  BELOW_BAR_KINDS,
  HAND_SET_KINDS,
  kindLabel,
  METAL_BOUND_KIND,
  parentKinds,
  TYPICAL_SHIFT_NUCLEI,
  TYPICAL_SHIFT_TABLE_KINDS,
  type TypicalShiftNucleus
} from "../providers/typical/kinds";
import {
  FAR_OUT_MINIMUM_COUNT,
  medianOfSorted,
  nearestRankOfSorted,
  sortedCopy,
  summarizeKind,
  summaryDropped,
  summaryHighAll,
  dropsFarOutValues,
  summaryLowAll,
  FAR_OUT_MINIMUM_IQR_PPM,
  summarizeNucleus,
  withoutFarOut,
  type KindSummary
} from "../providers/typical/quantiles";
import {
  kindMainSource,
  kindMainSourceOf,
  kindRange,
  kindValue,
  MAIN_SOURCE_MINIMUM,
  nucleusWideRange,
  RANGE_SOURCE_MINIMUM,
  thinKindValue,
  type TypicalShiftTable
} from "../providers/typical/rules";
import { BUNDLED_TYPICAL_SHIFTS, metalBoundRange, typicalShiftEstimate } from "../providers/typical/typicalShiftEstimate";

const ELEMENT: Record<TypicalShiftNucleus, number> = { "19F": 9, "31P": 15, "13C": 6, "1H": 1 };

/**
 * Classify one atom of a SMILES on the plugin's normalized molecule. The atom is the one with atom-map
 * number 1, else the first atom of the nucleus's element (for ¹H: the first drawn H, else the first
 * atom carrying a hydrogen).
 */
function kindOf(nucleus: TypicalShiftNucleus, smiles: string): string {
  const { molecule } = normalizeStructure({ format: "smiles", value: smiles });
  let target = -1;
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (molecule.getAtomMapNo(atom) === 1) target = atom;
  }
  for (let atom = 0; atom < molecule.getAllAtoms() && target < 0; atom += 1) {
    if (molecule.getAtomicNo(atom) === ELEMENT[nucleus]) target = atom;
  }
  for (let atom = 0; atom < molecule.getAllAtoms() && target < 0 && nucleus === "1H"; atom += 1) {
    if (molecule.getAllHydrogens(atom) > 0) target = atom;
  }
  if (target < 0) throw new Error(`no target atom in ${smiles}`);
  return classifyTypicalShiftAtom(molecule, target, nucleus);
}

/**
 * A V2000 molfile with every atom drawn, hydrogens included (OpenChemLib folds most drawn hydrogens
 * of a SMILES into implicit ones). `atoms`: element and charge; `bonds`: 1-based atom numbers and order.
 */
function v2000(atoms: readonly (string | readonly [string, number])[], bonds: readonly (readonly [number, number, number])[], extra: readonly string[] = []): string {
  const fixed = (value: number) => value.toFixed(4).padStart(10);
  const pad = (value: number) => String(value).padStart(3);
  const atomLines = atoms.map((atom, index) => {
    const symbol = typeof atom === "string" ? atom : atom[0];
    return `${fixed(index * 1.2)}${fixed((index % 2) * 0.7)}${fixed(0)} ${symbol.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`;
  });
  const charged = atoms.flatMap((atom, index) => (typeof atom === "string" || atom[1] === 0 ? [] : [[index + 1, atom[1]] as const]));
  const chargeLines = charged.length > 0 ? [`M  CHG${pad(charged.length)}${charged.map(([atom, charge]) => `${pad(atom).padStart(4)}${pad(charge).padStart(4)}`).join("")}`] : [];
  return [
    "fixture", "  hand-written      2D", "",
    `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atomLines,
    ...bonds.map(([a, b, order]) => `${pad(a)}${pad(b)}${pad(order)}  0`),
    ...chargeLines,
    ...extra,
    "M  END"
  ].join("\n");
}

/** The plugin's normalized molecule of a V2000 molfile. */
function moleculeOfMolfile(molfile: string): OCL.Molecule {
  expect(molfile).toContain("V2000");
  return normalizeStructure({ format: "molfile-v2000", value: molfile }).molecule;
}

/** Atoms of one element in a molecule. */
function atomsOf(molecule: OCL.Molecule, atomicNo: number): number[] {
  return Array.from({ length: molecule.getAllAtoms() }, (_, atom) => atom).filter((atom) => molecule.getAtomicNo(atom) === atomicNo);
}

/** [nucleus, SMILES, expected kind]; every kind the classifier can return appears at least once. */
const CASES: readonly (readonly [TypicalShiftNucleus, string, string])[] = [
  // ¹⁹F: CF3 by the atom it is on
  ["19F", "FC(F)(F)c1ccccc1", "CF3/on-C/aryl"],
  ["19F", "FC(F)(F)C(=O)OCC", "CF3/on-C/carbonyl"],
  ["19F", "FC(F)(F)CCO", "CF3/on-C/sp3"],
  ["19F", "FC(F)(F)C(F)C", "CF3/on-C/sp3"],
  ["19F", "FC(F)(F)C#CC", "CF3/on-C/other"],
  ["19F", "FC(F)(F)C(F)(F)C(F)(F)F", "CF3/on-CF2"],
  ["19F", "FC(F)(F)N1CCCC1", "CF3/on-N"],
  ["19F", "FC(F)(F)Oc1ccccc1", "CF3/on-O"],
  ["19F", "FC(F)(F)S(=O)(=O)Oc1ccccc1", "CF3/on-S/sulfonyl"],
  ["19F", "FC(F)(F)Sc1ccccc1", "CF3/on-S/other"],
  ["19F", "FC(F)(F)[Si](C)(C)C", "CF3/on-Si"],
  ["19F", "FC(F)(F)[Se]c1ccccc1", "CF3/on-other"],
  ["19F", "FC(F)(F)[Cu]", "CF3/on-other"],
  ["19F", "FC(F)(F)[S+2]([O-])([O-])[O-]", "CF3/on-S/sulfonyl"],
  ["19F", "FC(F)(F)C(F)(F)F", "CF3/on-CF2"],
  // CF2, CHF2, CHF, CH2F, tertiary CF: plain, on N/O/S, next to CF, another halogen, other element
  ["19F", "FC1(F)CCCCC1", "CF2/plain"],
  ["19F", "FC(F)(Oc1ccccc1)c1ccccc1", "CF2/on-NOS/on-O"],
  ["19F", "FC(F)(Sc1ccccc1)c1ccccc1", "CF2/on-NOS/on-S"],
  ["19F", "FC(F)(N1CCCC1)c1ccccc1", "CF2/on-NOS/on-N"],
  ["19F", "FC(F)(OC)N(C)C", "CF2/on-NOS/mixed"],
  ["19F", "FC(F)(CC)C(F)CC", "CF2/next-to-CF"],
  ["19F", "FC(F)(F)C(F)(F)C", "CF3/on-CF2"],
  ["19F", "FC(F)(Cl)c1ccccc1", "CF2/halogen"],
  ["19F", "FC(F)(P(=O)(OCC)OCC)c1ccccc1", "CF2/on-other"],
  ["19F", "FC(F)c1ccccc1", "CHF2/plain"],
  ["19F", "FC(F)Oc1ccccc1", "CHF2/on-NOS/on-O"],
  ["19F", "FC(F)SC", "CHF2/on-NOS/on-S"],
  ["19F", "FC(F)N1CCCC1", "CHF2/on-NOS/on-N"],
  ["19F", "FC(F)C(F)(F)C", "CHF2/next-to-CF"],
  ["19F", "FC(F)Cl", "CHF2/halogen"],
  ["19F", "FC(F)P(=O)(OCC)OCC", "CHF2/on-other"],
  ["19F", "FC(C)c1ccccc1", "CHF/plain"],
  ["19F", "FC(C)OC", "CHF/on-NOS/on-O"],
  ["19F", "FC(C)SC", "CHF/on-NOS/on-S"],
  ["19F", "FC(C)N(C)C", "CHF/on-NOS/on-N"],
  ["19F", "FC(OC)SC", "CHF/on-NOS/mixed"],
  ["19F", "FC(C)C(F)(F)F", "CHF/next-to-CF"],
  ["19F", "FC(Cl)c1ccccc1", "CHF/halogen"],
  ["19F", "FC(C)[Si](C)(C)C", "CHF/on-other"],
  ["19F", "FCc1ccccc1", "CH2F/plain"],
  ["19F", "FCN1CCCC1", "CH2F/on-NOS/on-N"],
  ["19F", "FCOC", "CH2F/on-NOS/on-O"],
  ["19F", "FCSC", "CH2F/on-NOS/on-S"],
  ["19F", "FCC(F)(F)F", "CH2F/next-to-CF"],
  ["19F", "FCCl", "CH2F/halogen"],
  ["19F", "FC[Si](C)(C)C", "CH2F/on-other"],
  ["19F", "CF", "CH2F/CH3F"],
  ["19F", "FC(C)(C)c1ccccc1", "CF-tertiary/plain"],
  ["19F", "FC(C)(C)OC", "CF-tertiary/on-NOS/on-O"],
  ["19F", "FC(C)(C)SC", "CF-tertiary/on-NOS/on-S"],
  ["19F", "FC(C)(C)N(C)C", "CF-tertiary/on-NOS/on-N"],
  ["19F", "FC(C)(OC)SC", "CF-tertiary/on-NOS/mixed"],
  ["19F", "FC(C)(C)C(F)(F)F", "CF-tertiary/next-to-CF"],
  ["19F", "FC(C)(C)Cl", "CF-tertiary/halogen"],
  ["19F", "FC(C)(C)[Si](C)(C)C", "CF-tertiary/on-other"],
  // aryl F: carbon ring with or without an ortho F; heteroaromatic by ring size and a next aromatic N
  ["19F", "Fc1ccc(F)cc1", "aryl-F/no-ortho-F"],
  ["19F", "Fc1ccccc1F", "aryl-F/ortho-F"],
  ["19F", "Fc1c(F)c(F)c(F)c(F)c1F", "aryl-F/ortho-F"],
  ["19F", "Fc1ccccn1", "aryl-F/heteroaromatic/six-ring/next-to-N"],
  ["19F", "Fc1ncccn1", "aryl-F/heteroaromatic/six-ring/next-to-N"],
  ["19F", "Fc1ccc2ccccc2n1", "aryl-F/heteroaromatic/six-ring/next-to-N"],
  ["19F", "Fc1cccnc1", "aryl-F/heteroaromatic/six-ring/not-next-to-N"],
  ["19F", "Fc1nccs1", "aryl-F/heteroaromatic/five-ring/next-to-N"],
  ["19F", "Fc1ccco1", "aryl-F/heteroaromatic/five-ring/not-next-to-N"],
  ["19F", "Fc1cn[nH]c1", "aryl-F/heteroaromatic/five-ring/not-next-to-N"],
  ["19F", "Fc1ccc2ncccc2c1", "aryl-F/no-ortho-F"],
  ["19F", "CC(=O)F", "acyl-F/on-C"],
  ["19F", "O=C(F)c1ccccc1", "acyl-F/on-C"],
  ["19F", "CN(C)C(=O)F", "acyl-F/on-hetero"],
  ["19F", "COC(=O)F", "acyl-F/on-hetero"],
  ["19F", "FC(F)=Cc1ccccc1", "vinyl-F/=CF2/partner-no-F"],
  ["19F", "FC(F)=C(F)C(F)(F)F", "vinyl-F/=CF2/partner-F"],
  ["19F", "FC(C)=CC", "vinyl-F/=CF/partner-no-F/other"],
  ["19F", "FC=Cc1ccccc1", "vinyl-F/=CF/partner-no-F/=CHF"],
  ["19F", "FC(OC)=CC", "vinyl-F/=CF/partner-no-F/on-hetero"],
  ["19F", "FC(N(C)C)=CC", "vinyl-F/=CF/partner-no-F/on-hetero"],
  ["19F", "FC(C)=C(F)C", "vinyl-F/=CF/partner-F"],
  ["19F", "FC(C)=NC", "vinyl-F/other"],
  // F on other elements
  ["19F", "FS(=O)(=O)c1ccccc1", "hetero-F/SO2F/on-C"],
  ["19F", "FS(=O)(=O)Oc1ccccc1", "hetero-F/SO2F/on-O"],
  ["19F", "FS(=O)(=O)N(C)C", "hetero-F/SO2F/on-N"],
  ["19F", "FS(F)(=O)=O", "hetero-F/SO2F/other"],
  ["19F", "FS(F)(F)(F)(F)c1ccccc1", "hetero-F/SF5"],
  ["19F", "FS(F)(F)(F)(F)F", "hetero-F/S-other"],
  ["19F", "C[S+]([O-])(=O)F", "hetero-F/SO2F/on-C"],
  ["19F", "CCN(CC)S(F)(F)F", "hetero-F/S-other"],
  ["19F", "F[B-](F)(F)F", "hetero-F/BF4-"],
  ["19F", "F[B-](F)(F)c1ccccc1", "hetero-F/BF3-"],
  ["19F", "FB(F)c1ccccc1", "hetero-F/BF2"],
  ["19F", "FB(F)F", "hetero-F/B-other"],
  ["19F", "F[P-](F)(F)(F)(F)F", "hetero-F/P-F/PF6-"],
  ["19F", "CCOP(=O)(F)OCC", "hetero-F/P-F/other"],
  ["19F", "FN(S(=O)(=O)c1ccccc1)S(=O)(=O)c1ccccc1", "hetero-F/N-F/on-sulfonyl"],
  ["19F", "FN1CCCCC1", "hetero-F/N-F/other"],
  ["19F", "F[n+]1ccccc1", "hetero-F/N-F/cationic"],
  ["19F", "F[N+]12CC[N+](CCl)(CC1)CC2", "hetero-F/N-F/cationic"],
  ["19F", "F[Si](C)(C)C", "hetero-F/Si-F"],
  ["19F", "FI(F)c1ccccc1", "hetero-F/other"],
  ["19F", "F", "hetero-F/other"],
  ["19F", "FC(F)(F)F", "other"],
  ["19F", "F[C]C", "other"],
  ["19F", "[F-]", "other"],
  ["19F", "F[Pd](P(C)(C)C)P(C)(C)C", METAL_BOUND_KIND],
  // ³¹P
  ["31P", "O=P(c1ccccc1)(c1ccccc1)c1ccccc1", "P=O/phosphine-oxide"],
  ["31P", "C[P+](C)(C)[O-]", "P=O/phosphine-oxide"],
  ["31P", "CCOP(=O)(C)c1ccccc1", "P=O/phosphinate"],
  ["31P", "CCOP(=O)(OCC)Cc1ccccc1", "P=O/phosphonate"],
  ["31P", "COP(=O)(OC)OC", "P=O/phosphate"],
  ["31P", "OP(=O)([O-])[O-]", "P=O/phosphate"],
  ["31P", "CN(C)P(=O)(N(C)C)N(C)C", "P=O/with-N"],
  ["31P", "CCOP(=O)(OCC)Cl", "P=O/other"],
  ["31P", "S=P(c1ccccc1)(c1ccccc1)c1ccccc1", "P=S"],
  ["31P", "[Se]=P(C)(C)C", "P=Se"],
  ["31P", "CP(C)(C)=Nc1ccccc1", "P=N"],
  ["31P", "C=P(c1ccccc1)(c1ccccc1)c1ccccc1", "ylide"],
  ["31P", "C[P+](C)(C)[CH2-]", "ylide"],
  ["31P", "C[P+](C)(C)C", "phosphonium"],
  ["31P", "B[P+](C)(C)C", "P-borane"],
  ["31P", "[BH3-][P+](C)(C)C", "P-borane"],
  ["31P", "BP(C)(C)C", "P-borane"],
  ["31P", "CP(C)(C)->[BH3]", "P-borane"],
  // P=O, P=S drawn with four single bonds (OpenChemLib would add a hydrogen): read as drawn
  ["31P", "CP(C)(C)O", "P=O/phosphine-oxide"],
  ["31P", "CP(C)(OC)O", "P=O/phosphinate"],
  ["31P", "CP(C)(C)S", "P=S"],
  ["31P", "CP(C)(C)C", "phosphonium"],
  ["31P", "OP(O)(O)Oc1ccccc1", "P=O/phosphate"],
  ["31P", "CP(C)C", "P(III)/R3P/all-alkyl"],
  ["31P", "c1ccc(cc1)P(c1ccccc1)c1ccccc1", "P(III)/R3P/all-aryl"],
  ["31P", "CP(C)c1ccccc1", "P(III)/R3P/mixed"],
  ["31P", "C=CP(C)C", "P(III)/R3P/mixed"],
  ["31P", "CPC", "P(III)/R2PH-RPH2/secondary"],
  ["31P", "CP", "P(III)/R2PH-RPH2/primary"],
  ["31P", "P", "P(III)/R2PH-RPH2/primary"],
  ["31P", "COP(OC)OC", "P(III)/phosphite"],
  ["31P", "COP(C)C", "P(III)/phosphinite-phosphonite"],
  ["31P", "COP(OC)C", "P(III)/phosphinite-phosphonite"],
  ["31P", "CN(C)P(C)C", "P(III)/N/one-N-two-C"],
  ["31P", "CN(C)P(OC)OC", "P(III)/N/phosphoramidite"],
  ["31P", "CN(C)P(N(C)C)C", "P(III)/N/two-N"],
  ["31P", "CN(C)P(N(C)C)N(C)C", "P(III)/N/three-N"],
  ["31P", "CN(C)P(OC)C", "P(III)/N/other"],
  ["31P", "ClP(c1ccccc1)c1ccccc1", "P(III)/halogen/one"],
  ["31P", "ClP(Cl)c1ccccc1", "P(III)/halogen/two"],
  ["31P", "ClP(Cl)Cl", "P(III)/halogen/three"],
  ["31P", "CN(C)P(Cl)Cl", "P(III)/halogen/two"],
  ["31P", "CSP(C)C", "P(III)/other"],
  ["31P", "c1ccpcc1", "aromatic-P/six-ring"],
  ["31P", "c1cpc[nH]1", "aromatic-P/five-ring"],
  ["31P", "[P-]1C=CC=C1", "aromatic-P/five-ring"],
  ["31P", "NP1(N)=NP(N)(N)=NP(N)(N)=N1", "P=N"],
  ["31P", "FP(F)(F)(F)F", "pentacoordinate"],
  ["31P", "F[P-](F)(F)(F)(F)F", "hexacoordinate"],
  ["31P", "CP=C(C)C", "other"],
  // phosphorus on a transition metal (PR3 only) versus a main-group metal
  ["31P", "CP(C)(C)[Pd](Cl)(Cl)P(C)(C)C", "PR3-on-transition-metal"],
  ["31P", "c1ccc(cc1)P(c1ccccc1)(c1ccccc1)[Au]Cl", "PR3-on-transition-metal"],
  ["31P", "CP(C)(C)->[Pt](Cl)Cl", "PR3-on-transition-metal"],
  ["31P", "CP(C)(C)[Sn](C)(C)C", METAL_BOUND_KIND],
  ["31P", "CP(C)(C)[Al](C)(C)C", METAL_BOUND_KIND],
  ["31P", "COP(OC)(OC)[Pd](Cl)Cl", METAL_BOUND_KIND],
  ["31P", "CP(C)(C)([Pd]Cl)[Pd]Cl", METAL_BOUND_KIND],
  // ¹³C
  ["13C", "[CH3:1]CC", "sp3/CH3"],
  ["13C", "C[CH2:1]C", "sp3/CH2"],
  ["13C", "C[CH:1](C)C", "sp3/CH"],
  ["13C", "C[C:1](C)(C)C", "sp3/C"],
  ["13C", "C[CH2:1]O", "sp3/on-O"],
  ["13C", "C[CH2:1]N", "sp3/on-N"],
  ["13C", "C[CH2:1]Cl", "sp3/on-halogen"],
  ["13C", "[cH:1]1ccccc1", "aromatic/CH"],
  ["13C", "C[c:1]1ccccc1", "aromatic/C"],
  ["13C", "C[CH:1]=CC", "alkene"],
  ["13C", "C[C:1]#CC", "alkyne"],
  ["13C", "C[C:1]#N", "nitrile"],
  ["13C", "C[CH:1]=NO", "C=N"],
  ["13C", "C[CH:1]=O", "C=O/aldehyde"],
  ["13C", "C[C:1](C)=O", "C=O/ketone"],
  ["13C", "C[C:1](=O)OC", "C=O/acid-ester"],
  ["13C", "C[C:1](=O)[O-]", "C=O/acid-ester"],
  ["13C", "C[C:1](=O)N", "C=O/amide"],
  ["13C", "CO[C:1](=O)N", "C=O/carbamate-urea-carbonate"],
  ["13C", "N[C:1](=O)N", "C=O/carbamate-urea-carbonate"],
  ["13C", "C[C:1](=O)Cl", "C=O/other"],
  ["13C", "[CH4:1]", "sp3/CH4"],
  ["13C", "C=[C:1]=C", "other"],
  ["13C", "CN1[C:1]N(C)C=C1", "other"],
  ["13C", "CN#[C:1]", "other"],
  ["13C", "C[N+]#[C-:1]", "other"],
  ["13C", "C[C:1]([O-])=[NH2+]", "C=O/amide"],
  ["13C", "CO[C:1]([O-])=[NH2+]", "C=O/carbamate-urea-carbonate"],
  ["13C", "C[C:1](N)=[NH2+]", "C=N"],
  // CO on metals, in the three drawings
  ["13C", "O=[C:1][Fe](C=O)(C=O)(C=O)C=O", "metal-CO/terminal"],
  ["13C", "O#[C:1][Ni](C#O)(C#O)C#O", "metal-CO/terminal"],
  ["13C", "[O+]#[C-:1][Ni]([C-]#[O+])([C-]#[O+])[C-]#[O+]", "metal-CO/terminal"],
  ["13C", "O=[C:1]1[Fe][Fe]1", "metal-CO/bridging"],
  ["13C", "O#[C:1]([Fe])[Fe]", "metal-CO/bridging"],
  ["13C", "[O+]#[C-:1]([Fe])[Fe]", "metal-CO/bridging"],
  ["13C", "[CH3:1][Pt](Cl)Cl", METAL_BOUND_KIND],
  ["13C", "O=[C:1](C)[Fe]", METAL_BOUND_KIND],
  ["13C", "[Li][CH2:1]OC", METAL_BOUND_KIND],
  ["13C", "[Fe][CH2:1]O", METAL_BOUND_KIND],
  ["13C", "[Fe][CH:1](O)[Fe]", METAL_BOUND_KIND],
  // ¹H (atom-map number on the host, or a drawn H)
  ["1H", "[CH3:1]CC", "on-C/sp3/CH3"],
  ["1H", "C[CH2:1]C", "on-C/sp3/CH2"],
  ["1H", "C[CH:1](C)C", "on-C/sp3/CH"],
  ["1H", "C[CH2:1]O", "on-C/sp3/on-O"],
  ["1H", "C[CH2:1]N", "on-C/sp3/on-N"],
  ["1H", "C[CH2:1]Cl", "on-C/sp3/on-halogen"],
  ["1H", "[cH:1]1ccccc1", "on-C/aromatic/CH"],
  ["1H", "C[CH:1]=CC", "on-C/alkene"],
  ["1H", "CC#[CH:1]", "on-C/alkyne"],
  ["1H", "C[CH:1]=NO", "on-C/C=N"],
  ["1H", "C[CH:1]=O", "on-C/C=O/aldehyde"],
  ["1H", "[CH:1](=O)OC", "on-C/C=O/acid-ester"],
  ["1H", "[CH:1](=O)N(C)C", "on-C/C=O/amide"],
  ["1H", "[CH:1](=O)F", "on-C/C=O/other"],
  ["1H", "[CH4:1]", "on-C/sp3/CH4"],
  ["1H", "[CH:1]#N", "on-C/nitrile"],
  ["1H", "CN#[CH:1]", "on-C/other"],
  ["1H", "CC(=O)[NH2:1]", "on-N/amide"],
  ["1H", "CC([O-])=[NH2+:1]", "on-N/amide"],
  ["1H", "[nH:1]1cccc1", "on-N/aromatic"],
  ["1H", "CC[NH2:1]", "on-N/other"],
  ["1H", "CC(=O)[OH:1]", "on-O/carboxylic-acid"],
  ["1H", "c1ccccc1[OH:1]", "on-O/phenol"],
  ["1H", "CC[OH:1]", "on-O/other"],
  ["1H", "CC[SH:1]", "on-S"],
  ["1H", "C[SiH2:1]C", "on-other"],
  // hydride: the drawn H, and the metal as its host atom
  ["1H", "[H][Rh](Cl)(P(C)(C)C)P(C)(C)C", "on-metal"],
  ["1H", "[H][Rh:1](Cl)(P(C)(C)C)P(C)(C)C", "on-metal"],
  ["1H", "[Rh][H][Rh]", "on-metal"],
  ["1H", "[Fe]<-[H-]->[Fe]", "on-metal"],
  ["1H", "[CH3:1][Pt](Cl)Cl", METAL_BOUND_KIND]
];

describe("typical-shift atom kinds", () => {
  it.each(CASES)("%s %s is %s", (nucleus, smiles, expected) => {
    expect(kindOf(nucleus, smiles)).toBe(expected);
  });

  it("has a structure for every kind the classifier can return", () => {
    const v2000RingKinds = new Set(["metal-ring/five-iron", "metal-ring/five", "metal-ring/six"]);
    for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
      const covered = new Set([
        ...CASES.filter(([n]) => n === nucleus).map(([, , kind]) => kind),
        ...(nucleus === "13C" || nucleus === "1H" ? v2000RingKinds : [])
      ]);
      const expected = [
        ...TYPICAL_SHIFT_TABLE_KINDS[nucleus],
        ...((HAND_SET_KINDS as Partial<Record<string, readonly string[]>>)[nucleus] ?? []),
        METAL_BOUND_KIND
      ];
      expect(expected.filter((kind) => !covered.has(kind)), nucleus).toEqual([]);
      for (const kind of covered) {
        expect(expected, `${nucleus} ${kind}`).toContain(kind);
      }
    }
  });

  it("classifies a drawn hydrogen like its host atom (V2000, every H drawn)", () => {
    // Acetic acid with its four hydrogens drawn: C1 C2 O3 (=O) O4 H5 H6 H7 (on C1) H8 (on O4).
    const molecule = moleculeOfMolfile(v2000(["C", "C", "O", "O", "H", "H", "H", "H"],
      [[1, 2, 1], [2, 3, 2], [2, 4, 1], [1, 5, 1], [1, 6, 1], [1, 7, 1], [4, 8, 1]]));
    const hydrogens = atomsOf(molecule, 1);
    expect(hydrogens).toHaveLength(4); // the drawn hydrogens are atoms, not folded
    const kinds = hydrogens.map((atom) => classifyTypicalShiftAtom(molecule, atom, "1H"));
    for (const [index, atom] of hydrogens.entries()) {
      expect(kinds[index]).toBe(classifyTypicalShiftAtom(molecule, molecule.getConnAtom(atom, 0), "1H"));
    }
    expect(kinds.sort()).toEqual(["on-C/sp3/CH3", "on-C/sp3/CH3", "on-C/sp3/CH3", "on-O/carboxylic-acid"]);
    expect(kinds).not.toContain("on-metal");
  });

  it("reads a drawn H on a metal as on-metal, and an H bridging two metals too (point 4)", () => {
    // [Rh]–H–[Rh] drawn with plain bonds, and a terminal Rh–H.
    const bridged = moleculeOfMolfile(v2000(["Rh", "H", "Rh"], [[1, 2, 1], [2, 3, 1]]));
    expect(classifyTypicalShiftAtom(bridged, atomsOf(bridged, 1)[0], "1H")).toBe("on-metal");
    const terminal = moleculeOfMolfile(v2000(["Rh", "Cl", "H"], [[1, 2, 1], [1, 3, 1]]));
    expect(classifyTypicalShiftAtom(terminal, atomsOf(terminal, 1)[0], "1H")).toBe("on-metal");
    expect(kindOf("1H", "[Fe]<-[H-]->[Fe]")).toBe("on-metal");
    // An H shared between a metal and a non-metal is one on-metal hydrogen.
    const mixed = moleculeOfMolfile(v2000(["Rh", "H", "B"], [[1, 2, 1], [2, 3, 1]]));
    expect(classifyTypicalShiftAtom(mixed, atomsOf(mixed, 1)[0], "1H")).toBe("on-metal");
  });

  it("reads an H-phosphonate (RO)₂P(=O)H as P=O in every drawing, never as a phosphite", () => {
    for (const smiles of ["COP(=O)OC", "CO[PH](=O)OC", "[H]P(=O)(OCC)OCC", "CCOP(=O)OCC", "CO[PH+]([O-])OC", "[H]P(O)(OC)OC",
      "COP(O)OC", "CCOP(OCC)O"]) {
      expect(kindOf("31P", smiles), smiles).toBe("P=O/phosphonate");
    }
    // Other P–OH drawings are read as their P(=O)H tautomer too; a true phosphite stays one.
    expect(kindOf("31P", "OP(O)O")).toBe("P=O/phosphonate");
    expect(kindOf("31P", "CP(C)O")).toBe("P=O/phosphine-oxide");
    expect(kindOf("31P", "COP(C)O")).toBe("P=O/phosphinate");
    expect(kindOf("31P", "COP(OC)OC")).toBe("P(III)/phosphite");
    expect(kindOf("31P", "COP(OC)[O-]")).toBe("P(III)/phosphite");
  });

  it("refuses an atom of the wrong element", () => {
    const { molecule } = normalizeStructure({ format: "smiles", value: "CF" });
    expect(() => classifyTypicalShiftAtom(molecule, 0, "19F")).toThrow();
    expect(() => classifyTypicalShiftAtom(molecule, 5, "13C")).toThrow();
  });
});

/** Every kind the classifier returns for any atom of a molecule (¹H: every drawn H and every host). */
function allKinds(molecule: OCL.Molecule): [TypicalShiftNucleus, string][] {
  const kinds: [TypicalShiftNucleus, string][] = [];
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    const atomicNo = molecule.getAtomicNo(atom);
    for (const nucleus of ["19F", "31P", "13C"] as const) {
      if (atomicNo === ELEMENT[nucleus]) kinds.push([nucleus, classifyTypicalShiftAtom(molecule, atom, nucleus)]);
    }
    if (atomicNo === 1 || molecule.getAllHydrogens(atom) > 0) kinds.push(["1H", classifyTypicalShiftAtom(molecule, atom, "1H")]);
  }
  return kinds;
}

/** Molecules beyond CASES for the registry check: the review's examples and common small molecules. */
const WIDE_LIST = [
  "C#N", "C", "P", "N", "O", "S", "CF", "FC(F)(F)C(F)(F)F", "FS(F)(F)(F)(F)F", "FC(F)(F)[Si](C)(C)C", "NP", "CC#N", "C#C",
  "C=O", "OC=O", "NC=O", "FC=O", "ClC=O", "SC=O", "CC(=O)S", "[CH3-]", "[CH3+]", "C[N+]#[C-]", "CN#C", "CN1[C]N(C)C=C1",
  "[C]", "[CH2]", "C=C=C", "C=C=O", "O=C=O", "S=C=S", "N#CC#N", "OC#N", "N=C=O", "C1CC1", "c1ccccc1", "c1ccncc1", "c1cc[nH]c1",
  "c1ccoc1", "c1ccsc1", "[P-]1C=CC=C1", "c1ccpcc1", "CC([O-])=[NH2+]", "COC([O-])=[NH2+]", "NC([O-])=[NH2+]", "[CH]([O-])=[NH2+]",
  "CC(N)=[NH2+]", "CC(O)=N", "C[S+]([O-])(=O)F", "FC(F)(F)[S+2]([O-])([O-])[O-]", "FC(F)(F)S(=O)(=O)[O-]", "FC(F)(F)[S+]([O-])C",
  "[O-][P+]([S-])(OC)OC", "[S-][P+]([O-])(OC)OC", "CP(C)(C)->[BH3]", "C[P+](C)(C)[BH3-]", "O=P(O)(O)O", "OP(O)O", "[PH4+]",
  "P(Cl)(Cl)(Cl)(Cl)Cl", "[Li]COC", "[Fe]CO", "[Fe]C(O)[Fe]", "O=C[Fe]", "[Rh][H][Rh]", "[Fe]<-[H-]->[Fe]", "C[Pt]Cl", "C[Mg]Br",
  "[H][H]", "[H]F", "[H-]", "[Na+].[F-]", "F[Xe]F", "FOF", "FN=NF", "FC#N", "FC#C", "F[C-](F)F", "F[N+](F)(F)F", "FB1OB(F)OB(F)O1",
  "C[Si](C)(C)[H]", "C[SiH3]", "[SiH4]", "B", "[BH4-]", "C[N+](C)(C)C", "C[N+](=O)[O-]", "CS(C)=O", "C[S+](C)[O-]"
];

describe("typical-shift atom kinds: the review's points", () => {
  it("registers every kind the classifier returns over a wide list of molecules, hydrogens drawn and not", () => {
    const registered = (nucleus: TypicalShiftNucleus) => new Set<string>([
      ...TYPICAL_SHIFT_TABLE_KINDS[nucleus],
      ...((HAND_SET_KINDS as Partial<Record<string, readonly string[]>>)[nucleus] ?? []),
      METAL_BOUND_KIND
    ]);
    const seen = new Set<string>();
    let drawnHydrogens = 0;
    for (const smiles of [...new Set([...CASES.map(([, value]) => value), ...WIDE_LIST])]) {
      const plain = normalizeStructure({ format: "smiles", value: smiles }).molecule;
      // The same molecule as a V2000 molfile with every hydrogen drawn.
      const drawn = OCL.Molecule.fromSmiles(smiles);
      drawn.addImplicitHydrogens();
      const withHydrogens = moleculeOfMolfile(drawn.toMolfile());
      drawnHydrogens += atomsOf(withHydrogens, 1).length;
      for (const molecule of [plain, withHydrogens]) {
        for (const [nucleus, kind] of allKinds(molecule)) {
          expect(registered(nucleus).has(kind), `${nucleus} ${kind} (${smiles})`).toBe(true);
          seen.add(`${nucleus} ${kind}`);
        }
      }
    }
    expect(drawnHydrogens).toBeGreaterThan(500);
    // The kinds the review found unregistered or missing are among those seen.
    for (const kind of ["1H on-C/nitrile", "1H on-C/sp3/CH4", "13C sp3/CH4", "19F CH2F/CH3F", "19F CF3/on-Si", "1H on-metal"]) {
      expect(seen, kind).toContain(kind);
    }
  });

  it("finds a CO on a metal only with a C=O or C≡O, no drawn hydrogen and nothing else (point 3)", () => {
    for (const smiles of ["[Li]COC", "[Fe]CO", "[Fe]C(O)[Fe]"]) {
      const kinds = allKinds(normalizeStructure({ format: "smiles", value: smiles }).molecule).filter(([nucleus]) => nucleus === "13C").map(([, kind]) => kind);
      expect(kinds, smiles).not.toContain("metal-CO/terminal");
      expect(kinds, smiles).not.toContain("metal-CO/bridging");
    }
    // M–C(=O)–H with the hydrogen drawn (V2000): a formyl, not a CO.
    const formyl = moleculeOfMolfile(v2000(["Fe", "C", "O", "H"], [[1, 2, 1], [2, 3, 2], [2, 4, 1]]));
    expect(classifyTypicalShiftAtom(formyl, 1, "13C")).toBe(METAL_BOUND_KIND);
    // The same drawing without the H is a CO (OpenChemLib's implicit H is ignored).
    const carbonyl = moleculeOfMolfile(v2000(["Fe", "C", "O"], [[1, 2, 1], [2, 3, 2]]));
    expect(classifyTypicalShiftAtom(carbonyl, 1, "13C")).toBe("metal-CO/terminal");
    expect(kindOf("13C", "[O+]#[C-:1]([Fe])[Fe]")).toBe("metal-CO/bridging");
  });

  it("counts S⁺–O⁻ as S=O for CF₃ on S, SO₂F and N–F on a sulfonyl (point 5)", () => {
    expect(kindOf("19F", "FC(F)(F)[S+2]([O-])([O-])[O-]")).toBe(kindOf("19F", "FC(F)(F)S(=O)(=O)[O-]"));
    expect(kindOf("19F", "FC(F)(F)[S+]([O-])C")).toBe("CF3/on-S/sulfonyl");
    expect(kindOf("19F", "C[S+]([O-])(=O)F")).toBe(kindOf("19F", "CS(=O)(=O)F"));
    expect(kindOf("19F", "C[S+2]([O-])([O-])F")).toBe("hetero-F/SO2F/on-C");
    expect(kindOf("19F", "CO[S+2]([O-])([O-])F")).toBe("hetero-F/SO2F/on-O");
    expect(kindOf("19F", "FN([S+2]([O-])([O-])C)[S+2]([O-])([O-])C")).toBe("hetero-F/N-F/on-sulfonyl");
    // An O⁻ on a neutral S is not an S=O.
    expect(kindOf("19F", "FC(F)(F)S[O-]")).toBe("CF3/on-S/other");
  });

  it("reads O⁻–C=N⁺ as the amide, carbamate or urea it stands for, for C and N–H, not amidines (point 6)", () => {
    expect(kindOf("13C", "C[C:1]([O-])=[NH2+]")).toBe(kindOf("13C", "C[C:1](=O)N"));
    expect(kindOf("13C", "CO[C:1]([O-])=[NH2+]")).toBe(kindOf("13C", "CO[C:1](=O)N"));
    expect(kindOf("13C", "N[C:1]([O-])=[NH2+]")).toBe(kindOf("13C", "N[C:1](=O)N"));
    expect(kindOf("1H", "CC([O-])=[NH2+:1]")).toBe(kindOf("1H", "CC(=O)[NH2:1]"));
    expect(kindOf("1H", "[CH:1]([O-])=[NH2+]")).toBe("on-C/C=O/amide");
    expect(kindOf("19F", "[O-]C(F)=[N+](C)C")).toBe(kindOf("19F", "O=C(F)N(C)C"));
    // Amidinium, imidic acid and imine stay C=N; their N–H is not an amide N–H.
    expect(kindOf("13C", "C[C:1](N)=[NH2+]")).toBe("C=N");
    expect(kindOf("13C", "C[C:1](O)=N")).toBe("C=N");
    expect(kindOf("13C", "C[CH:1]=NC")).toBe("C=N");
    expect(kindOf("1H", "CC(N)=[NH2+:1]")).toBe("on-N/other");
  });

  it("keeps charge-separated oxides with metal-bound oxygens in their resonance kinds", () => {
    const carbonyl = kindOf("13C", "C[C:1](=O->[Li+])N");
    expect(kindOf("13C", "C[C:1]([O-]->[Li+])=[NH2+]")).toBe(carbonyl);
    expect(kindOf("13C", "C[C:1]([O-][Li+])=[NH2+]")).toBe(carbonyl);
    const amideNH = kindOf("1H", "CC(=O->[Li+])[NH2:1]");
    expect(kindOf("1H", "CC([O-]->[Li+])=[NH2+:1]")).toBe(amideNH);
    expect(kindOf("1H", "CC([O-][Li+])=[NH2+:1]")).toBe(amideNH);
    expect(kindOf("19F", "F[S+](=O)([O-]->[Li+])C")).toBe("hetero-F/SO2F/on-C");
    expect(kindOf("19F", "F[S+](=O)([O-][Li+])C")).toBe("hetero-F/SO2F/on-C");
    for (const partner of ["C", "[Si](C)(C)C", "P(C)(C)C"]) {
      expect(kindOf("13C", `C[C:1]([O-]${partner})=[NH2+]`), partner).toBe("C=N");
    }
  });

  it("puts a carbene center (two partners, no H, no multiple bond) in other, not sp³ (point 7)", () => {
    expect(kindOf("13C", "CN1[C:1]N(C)C=C1")).toBe("other");
    expect(kindOf("13C", "Cl[C:1]Cl")).toBe("other");
    expect(kindOf("13C", "C[C-:1]C")).toBe("other");
    expect(kindOf("19F", "F[C]C")).toBe("other");
    // A V2000 singlet carbene (RAD 1) in the imidazolylidene ring: C1 N2 C3(carbene) N4 C5 C6 C7.
    const carbene = moleculeOfMolfile(v2000(["C", "N", "C", "N", "C", "C", "C"],
      [[1, 2, 1], [2, 3, 1], [3, 4, 1], [4, 5, 1], [4, 6, 1], [6, 7, 2], [7, 2, 1]], ["M  RAD  1   3   1"]));
    expect(classifyTypicalShiftAtom(carbene, 2, "13C")).toBe("other");
    expect(classifyTypicalShiftAtom(carbene, 0, "13C")).toBe("sp3/on-N");
  });

  it("reads C–N≡C drawn without charges as an isocyanide, not a nitrile (point 8)", () => {
    // V2000 methyl isocyanide, no charges: C1 N2 C3, C1 with its hydrogens drawn.
    const isocyanide = moleculeOfMolfile(v2000(["C", "N", "C", "H", "H", "H"], [[1, 2, 1], [2, 3, 3], [1, 4, 1], [1, 5, 1], [1, 6, 1]]));
    expect(classifyTypicalShiftAtom(isocyanide, 2, "13C")).toBe("other");
    expect(classifyTypicalShiftAtom(isocyanide, 2, "13C")).toBe(kindOf("13C", "C[N+]#[C-:1]"));
    expect(kindOf("13C", "C[C:1]#N")).toBe("nitrile");
  });

  it("keeps a nitrile bonded to a metal through nitrogen, by a plain or an arrow bond", () => {
    expect(kindOf("13C", "C[C:1]#N[Cu]")).toBe("nitrile");
    expect(kindOf("13C", "C[C:1]#N->[Cu]")).toBe("nitrile");
    expect(kindOf("13C", "C[C:1]#N[Si](C)(C)C")).toBe("other");
  });

  it("reads a phospholide as aromatic, P→BH₃ as P-borane, and P with S⁻ and O⁻ the same in any order (point 9)", () => {
    expect(kindOf("31P", "[P-]1C=CC=C1")).toBe("aromatic-P/five-ring");
    expect(kindOf("31P", "c1ccc2c(c1)-c1ccccc1[P-]2")).toBe("aromatic-P/five-ring");
    expect(kindOf("31P", "[P-]1CCCC1")).not.toBe("aromatic-P/five-ring");
    expect(kindOf("31P", "CP(C)(C)->[BH3]")).toBe(kindOf("31P", "C[P+](C)(C)[BH3-]"));
    expect(kindOf("31P", "CP(C)->[BH3]")).toBe("P-borane");
    const orders = ["[O-][P+]([S-])(OC)OC", "[S-][P+]([O-])(OC)OC", "CO[P+]([O-])([S-])OC", "CO[P+]([S-])([O-])OC"].map((smiles) => kindOf("31P", smiles));
    expect(new Set(orders).size).toBe(1);
    expect(orders[0]).toBe("P=O/other"); // O⁻ before S⁻, as a terminal O comes before S
  });

  it("registers HCN's proton and reads SF₆ as other S–F (point 10)", () => {
    expect(kindOf("1H", "C#N")).toBe("on-C/nitrile");
    expect(TYPICAL_SHIFT_TABLE_KINDS["1H"]).toContain("on-C/nitrile");
    // An explicit-H V2000 HCN.
    const hcn = moleculeOfMolfile(v2000(["H", "C", "N"], [[1, 2, 1], [2, 3, 3]]));
    expect(classifyTypicalShiftAtom(hcn, atomsOf(hcn, 1)[0], "1H")).toBe("on-C/nitrile");
    expect(kindOf("19F", "FS(F)(F)(F)(F)F")).toBe("hetero-F/S-other");
    expect(kindOf("19F", "FS(F)(F)(F)(F)C")).toBe("hetero-F/SF5");
  });

  it("has finer kinds for CF₃ on Si, CH₃F and CH₄, and leaves PH₃ with the primary phosphines (point 11)", () => {
    expect(kindOf("19F", "FC(F)(F)[Si](C)(C)C")).toBe("CF3/on-Si");
    expect(parentKinds("CF3/on-Si")).toEqual(["CF3"]);
    expect(kindOf("19F", "CF")).toBe("CH2F/CH3F");
    expect(parentKinds("CH2F/CH3F")).toEqual(["CH2F"]);
    expect(kindOf("13C", "C")).toBe("sp3/CH4");
    expect(kindOf("1H", "C")).toBe("on-C/sp3/CH4");
    expect(kindOf("31P", "P")).toBe("P(III)/R2PH-RPH2/primary");
    // Their estimates are not the nucleus-wide value: at worst the broader kind.
    for (const [nucleus, kind] of [["19F", "CF3/on-Si"], ["19F", "CH2F/CH3F"], ["13C", "sp3/CH4"], ["1H", "on-C/sp3/CH4"]] as const) {
      expect(typicalShiftEstimate(nucleus, kind).rule, `${nucleus} ${kind}`).not.toBe("nucleus-wide");
    }
  });
});

describe("typical-shift quantiles", () => {
  it("takes the median and nearest-rank points of a small made-up set", () => {
    const values = [5, 1, 4, 2, 3, 10, 7, 6, 9, 8]; // 1…10
    const sorted = [...values].sort((a, b) => a - b);
    expect(medianOfSorted(sorted)).toBe(5.5);
    expect(medianOfSorted([3, 1, 2].sort())).toBe(2);
    expect(nearestRankOfSorted(sorted, 0.05)).toBe(1); // ceil(0.5) − 1 = 0
    expect(nearestRankOfSorted(sorted, 0.95)).toBe(10); // ceil(9.5) − 1 = 9
    expect(nearestRankOfSorted(sorted, 0.5)).toBe(5);
    expect(nearestRankOfSorted(sorted, 0.01)).toBe(1);
    expect(nearestRankOfSorted(sorted, 1)).toBe(10);
    expect(summarizeKind(values, "19F")).toEqual([10, 1, 5.5, 10, 0, 1, 10]);
    const hundred = Array.from({ length: 100 }, (_, index) => 100 - index); // 1…100
    expect(summarizeKind(hundred, "19F")).toEqual([100, 5, 50.5, 95, 0, 5, 95]);
    expect(summarizeNucleus(hundred)).toEqual([100, 1, 5, 50.5, 95, 99]);
    expect(summarizeKind([-0.004, 1.236, 2.555], "19F")).toEqual([3, 0, 1.24, 2.56, 0, 0, 2.56]);
    expect(() => medianOfSorted([])).toThrow();
  });

  it("drops far-out values from the 5% and 95% points only, from 20 values in one source", () => {
    expect(FAR_OUT_MINIMUM_COUNT).toBe(20);
    // 1…19 and 1000: quartiles 5 and 15 (nearest rank), IQR 10, so the limits are −25 and 45.
    const twenty = [...Array.from({ length: 19 }, (_, index) => index + 1), 1000];
    expect(withoutFarOut(twenty, 10)).toEqual(twenty.slice(0, 19));
    expect(withoutFarOut([...twenty.slice(0, 19), 45], 10)).toHaveLength(20); // on the limit: kept
    expect(withoutFarOut([-40, ...twenty.slice(0, 19)], 10)).toHaveLength(19);
    // n and the median stay on all values; p5 and p95 lose the far-out value; dropped counts it.
    expect(summarizeKind(twenty, "19F")).toEqual([20, 1, 10.5, 19, 1, 1, 19]);
    // Under 20 values nothing is dropped.
    expect(summarizeKind(twenty.slice(1), "19F")).toEqual([19, 2, 11, 1000, 0, 2, 1000]);
  });

  it("uses an interquartile range of at least 10 ppm for 19F and 31P, and drops nothing for 13C and 1H", () => {
    // Eighteen equal values and two others: the measured IQR is 0, so the limits are 5 ± 30.
    const near = [...Array.from({ length: 18 }, () => 5), -20, 30];
    expect(summarizeKind(near, "19F")[4]).toBe(0);
    expect(summarizeKind(near, "31P")[4]).toBe(0);
    const far = [...Array.from({ length: 18 }, () => 5), -26, 36];
    expect(summarizeKind(far, "19F")).toEqual([20, 5, 5, 5, 2, -26, 5]);
    expect(summarizeKind(far, "31P")[4]).toBe(2);
    expect(withoutFarOut(sortedCopy(far), 10)).toEqual(Array.from({ length: 18 }, () => 5));
    expect(Object.keys(FAR_OUT_MINIMUM_IQR_PPM)).toEqual(["19F", "31P"]);
    // 13C and 1H: all values count, and the summary has no dropped count.
    expect(summarizeKind(far, "13C")).toEqual([20, -26, 5, 5]);
    expect(summarizeKind(far, "1H")).toEqual([20, -26, 5, 5]);
    expect(summaryDropped(summarizeKind(far, "1H"))).toBe(0);
    expect(summaryLowAll(summarizeKind(far, "13C"))).toBe(-26);
  });

  it("uses the measured interquartile range when it is over 10 ppm", () => {
    // Ten values at 0 and ten at 20: quartiles 0 and 20, IQR 20, limits −60 and 80. A constant 10 ppm
    // would put the limits at −30 and 50 and drop 70 and −50.
    const wide = [...Array.from({ length: 9 }, () => 0), -50, ...Array.from({ length: 9 }, () => 20), 70];
    expect(withoutFarOut(sortedCopy(wide), 10)).toHaveLength(20);
    expect(summarizeKind(wide, "19F")[4]).toBe(0);
    expect(withoutFarOut(sortedCopy([...wide.slice(0, 19), 81]), 10)).toHaveLength(19);
  });

  it("keeps a value exactly on a limit even where the arithmetic rounds the limit (point 12)", () => {
    // Quartiles 2.24, IQR floor 10: limits 2.24 ∓ 30, and 2.24 − 30 is −27.759999999999998 in floating point.
    const values = [...Array.from({ length: 18 }, () => 2.24), -27.76, 32.24];
    expect(summarizeKind(values, "31P")).toEqual([20, -27.76, 2.24, 2.24, 0, -27.76, 2.24]);
    expect(withoutFarOut(sortedCopy(values), 10)).toHaveLength(20);
    expect(withoutFarOut(sortedCopy([...values.slice(0, 18), -27.77, 32.25]), 10)).toHaveLength(18);
  });
});

/** A kind summary with nothing dropped: `[n, p5, median, p95, 0, p5, p95]`. */
function kept(n: number, p5: number, median: number, p95: number): KindSummary {
  return [n, p5, median, p95, 0, p5, p95];
}

/** A made-up table: ¹⁹F has CF3 and CF3/on-C/aryl, nothing for aryl F. */
function madeUpTable(): TypicalShiftTable {
  const all = { "nmrshiftdb2": [500, -1, 0, 5, 10, 11] as const };
  const plain = { main: "nmrshiftdb2" as const, sources: ["nmrshiftdb2" as const], all, kinds: {} };
  return {
    schema: 1,
    nuclei: {
      "1H": plain,
      "13C": plain,
      "31P": {
        main: "ilm-nmr-p31",
        sources: ["ilm-nmr-p31", "nmrshiftdb2"],
        all: { "ilm-nmr-p31": [5000, -120, -30, 24, 110, 180], nmrshiftdb2: [1000, -190, -70, 24, 150, 230] },
        kinds: { "PR3-on-transition-metal": { "ilm-nmr-p31": kept(18, 21.72, 26.4, 58) } }
      },
      "19F": {
        main: "nmrexp",
        sources: ["nmrexp", "nmrshiftdb2"],
        all: { nmrexp: [1000, -200, -180, -100, -50, -40], nmrshiftdb2: [300, -210, -170, -110, -45, -30] },
        kinds: {
          CF3: { nmrexp: kept(400, -80, -65, -55), nmrshiftdb2: kept(19, -90, -60, -40) },
          "CF3/on-C/aryl": { nmrexp: kept(200, -64, -63, -61), nmrshiftdb2: kept(25, -66, -62.5, -60) },
          // NMRShiftDB2 stands in as main source: NMRexp has fewer than 90 values.
          "CF2/next-to-CF": { nmrexp: kept(7, -153, -120, -101), nmrshiftdb2: kept(392, -132, -121.7, -107) },
          "CF3/on-CF2": { nmrshiftdb2: kept(160, -89, -83, -75) },
          // Thin kinds under hetero-F (range −160 to 150, 310 wide): Si-F is tight (47 wide); SF5 is
          // tight only once its 7 far-out values are dropped (all values span 216.6).
          "hetero-F": { nmrexp: kept(400, -160, 50, 150) },
          // Two of Si–F's NMRexp values are far out (all values from −195).
          "hetero-F/Si-F": { nmrexp: [29, -189.5, -173.6, -142.5, 2, -195, -142.5], nmrshiftdb2: kept(6, -163.6, -150.5, -143) },
          "hetero-F/SF5": { nmrexp: [33, -93, -41.8, -21.8, 7, -93, 123.6], nmrshiftdb2: kept(8, 37, 46.5, 61.8) },
          // A thin kind without a broader kind that ships: measured against the wide value (−180 to −45).
          "acyl-F/on-C": { nmrexp: kept(50, -10, 20, 30) }
        }
      }
    }
  };
}

describe("typical-shift estimates and the fallback chain", () => {
  const table = madeUpTable();

  it("uses the kind's own values: main median, range over sources with 20 or more values", () => {
    expect(typicalShiftEstimate("19F", "CF3/on-C/aryl", table)).toMatchObject({
      rule: "kind", basisKind: "CF3/on-C/aryl", positionPpm: -63, lowPpm: -66, highPpm: -60, valueCount: 200,
      source: "NMRexp and NMRShiftDB2"
    });
  });

  it("lets a second source stand in as the kind's main source: its median is the position, its count and name are in the basis", () => {
    const estimate = typicalShiftEstimate("19F", "CF3/on-CF2", table);
    expect(estimate).toMatchObject({
      rule: "kind", basisKind: "CF3/on-CF2", positionPpm: -83, lowPpm: -89, highPpm: -75, valueCount: 160, source: "NMRShiftDB2"
    });
    // No value of this kind was left out as far out, so the basis does not say any was (point 14).
    expect(estimate.basis).toBe("Typical value for CF₃ on an sp³ carbon with two or more F (CF₂ in a perfluoroalkyl chain, CF₃ in C₂F₆): median of 160 NMRShiftDB2 values; range from the 5% and 95% points of NMRShiftDB2.");
    // NMRexp's 7 values are neither the position nor part of the range (a source needs 20 values).
    const next = typicalShiftEstimate("19F", "CF2/next-to-CF", table);
    expect(next).toMatchObject({ rule: "kind", positionPpm: -121.7, lowPpm: -132, highPpm: -107, valueCount: 392, source: "NMRShiftDB2" });
    expect(next.basis).toContain("median of 392 NMRShiftDB2 values");
    expect(next.basis).not.toContain("NMRexp");
  });

  it("falls back to the nearest broader kind, skipping missing ones; a source below 20 values stays out of the range", () => {
    const estimate = typicalShiftEstimate("19F", "CF3/on-C/sp3", table);
    expect(estimate).toMatchObject({ rule: "broader-kind", basisKind: "CF3", positionPpm: -65, lowPpm: -80, highPpm: -55, valueCount: 400, source: "NMRexp" });
    expect(estimate.basis).toContain("broader kind CF₃");
  });

  it("falls back to the nucleus's wide value (5% to 95% of all values)", () => {
    const wide = typicalShiftEstimate("19F", "aryl-F/ortho-F", table);
    expect(wide).toMatchObject({
      rule: "nucleus-wide", basisKind: "*", positionPpm: -100, lowPpm: -180, highPpm: -45, valueCount: 1000, source: "NMRexp and NMRShiftDB2"
    });
    // The median and its count are the nucleus's main source's (NMRexp: −100 of 1,000), not NMRShiftDB2's (−110 of 300).
    expect(wide.basis).toBe("Too few values for aryl F, carbon ring, with an ortho F; wide value for any ¹⁹F: median of all 1,000 NMRexp ¹⁹F values; range from the 5% and 95% points of NMRexp and NMRShiftDB2.");
    expect(nucleusWideRange("19F", table)).toMatchObject({ positionPpm: -100, valueCount: 1000, rangeSources: ["nmrexp", "nmrshiftdb2"] });
    expect(typicalShiftEstimate("19F", "not-a-kind", table).rule).toBe("nucleus-wide");
  });

  it("gives a thin kind its own median and a range that takes in its broader kind's range, and says so", () => {
    const siF = typicalShiftEstimate("19F", "hetero-F/Si-F", table);
    expect(siF).toMatchObject({
      rule: "thin-kind", basisKind: "hetero-F/Si-F", rangeKind: "hetero-F", positionPpm: -173.6, lowPpm: -189.5, highPpm: 150,
      valueCount: 29, source: "NMRexp"
    });
    expect(siF.basis).toBe("Few values for Si–F: median of 29 NMRexp values; range from the lowest to the highest of its own 5% and 95% points (NMRexp, far-out values left out) and the range of the broader kind F on an element other than carbon.");
    const acyl = typicalShiftEstimate("19F", "acyl-F/on-C", table);
    expect(acyl).toMatchObject({ rule: "thin-kind", rangeKind: "*", positionPpm: 20, lowPpm: -180, highPpm: 30, source: "NMRexp and NMRShiftDB2" });
    expect(acyl.basis).toContain("and the wide range of all ¹⁹F values.");
  });

  it("judges a thin kind's spread on all its values: SF5's scatter keeps the fallback", () => {
    const sf5 = typicalShiftEstimate("19F", "hetero-F/SF5", table);
    expect(sf5).toMatchObject({ rule: "broader-kind", basisKind: "hetero-F", positionPpm: 50, lowPpm: -160, highPpm: 150 });
    expect(sf5.basis).toContain("Too few values for SF₅");
    // The same kind with its far-out values counted as ordinary ones would be thin.
    const tidy = { nmrexp: kept(33, -93, -41.8, -21.8) };
    expect(thinKindValue("19F", "hetero-F/SF5", tidy, table)?.rule).toBe("thin-kind");
  });

  it("makes a kind thin only from 20 to 89 values in its best source and a spread at most half its fallback's", () => {
    const summaries = (n: number, p5: number, p95: number) => ({ nmrexp: kept(n, p5, -170, p95) });
    expect(thinKindValue("19F", "hetero-F/Si-F", summaries(20, -180, -160), table)?.rule).toBe("thin-kind");
    expect(thinKindValue("19F", "hetero-F/Si-F", summaries(19, -180, -160), table)).toBeUndefined();
    expect(thinKindValue("19F", "hetero-F/Si-F", summaries(90, -180, -160), table)).toBeUndefined(); // ships instead
    expect(thinKindValue("19F", "hetero-F/Si-F", summaries(50, -200, -45), table)?.rule).toBe("thin-kind"); // 155 = half of 310
    expect(thinKindValue("19F", "hetero-F/Si-F", summaries(50, -200, -44.99), table)).toBeUndefined();
    // The best source is the one with the most values, here NMRShiftDB2.
    const best = thinKindValue("19F", "hetero-F/Si-F", { nmrexp: kept(10, -150, -140, -130), nmrshiftdb2: kept(60, -180, -170, -160) }, table);
    expect(best).toMatchObject({ main: "nmrshiftdb2", positionPpm: -170, valueCount: 60 });
    // On a tie the nucleus's source order decides: NMRexp before NMRShiftDB2.
    const tie = thinKindValue("19F", "hetero-F/Si-F", { nmrexp: kept(50, -150, -140, -130), nmrshiftdb2: kept(50, -180, -170, -160) }, table);
    expect(tie).toMatchObject({ main: "nmrexp", positionPpm: -140, valueCount: 50 });
  });

  it("lets a spread of exactly half the fallback's range qualify despite floating point (point 12)", () => {
    // ¹H: on-C ships with 1.06 to 8.12; 4.59 − 1.06 is 3.53 while half of 8.12 − 1.06 is 3.5299999999999994.
    const hydrogen: TypicalShiftTable = {
      ...table,
      nuclei: { ...table.nuclei, "1H": { ...table.nuclei["1H"], kinds: { "on-C": { nmrshiftdb2: [500, 1.06, 4, 8.12] } } } }
    };
    expect(thinKindValue("1H", "on-C/other", { nmrshiftdb2: [20, 1.06, 3, 4.59] }, hydrogen)?.rule).toBe("thin-kind");
    expect(thinKindValue("1H", "on-C/other", { nmrshiftdb2: [20, 1.06, 3, 4.6] }, hydrogen)).toBeUndefined();
  });

  it("never falls back to a thin kind: a narrower kind skips it", () => {
    expect(kindValue("19F", "hetero-F/Si-F", table)?.rule).toBe("thin-kind");
    expect(typicalShiftEstimate("19F", "hetero-F/Si-F/narrower", table)).toMatchObject({ rule: "broader-kind", basisKind: "hetero-F" });
  });

  it("gives PR₃ on a transition metal its own median and the metal-bound range", () => {
    const estimate = typicalShiftEstimate("31P", "PR3-on-transition-metal", table);
    expect(estimate).toMatchObject({ rule: "kind", basisKind: "PR3-on-transition-metal", positionPpm: 26.4, lowPpm: -190, highPpm: 230, valueCount: 18 });
    expect(estimate.basis).toBe("Typical value for PR₃ on a transition metal: median of 18 Ilm-NMR-P31 values; too few for a range of its own, so the range of an atom bonded to a metal: the 1% and 99% points of all ³¹P values of Ilm-NMR-P31 and NMRShiftDB2.");
  });

  it("gives an atom bonded to a metal the 1% to 99% points of all values", () => {
    expect(metalBoundRange("19F", table)).toMatchObject({ positionPpm: -100, lowPpm: -210, highPpm: -30 });
    const metal = typicalShiftEstimate("19F", METAL_BOUND_KIND, table);
    expect(metal).toMatchObject({ rule: "metal-bound", lowPpm: -210, highPpm: -30, valueCount: 1000 });
    expect(metal.basis).toBe("Bonded to a metal: median of all 1,000 NMRexp ¹⁹F values; range from the 1% and 99% points of NMRexp and NMRShiftDB2.");
    // ¹H: the host atom is bonded to the metal, not the hydrogen (point 14).
    const proton = typicalShiftEstimate("1H", METAL_BOUND_KIND, table);
    expect(proton.basis).toMatch(/^On an atom bonded to a metal: median of all 500 NMRShiftDB2 ¹H values/);
    expect(kindOf("1H", "[CH3:1][Pt](Cl)Cl")).toBe(METAL_BOUND_KIND);
  });

  it("says far-out values were left out only where some were, and labels kinds truly (point 14)", () => {
    // Si–F has 2 far-out NMRexp values; CF₃ on CF₂ (NMRShiftDB2) and the aryl CF₃ have none.
    expect(typicalShiftEstimate("19F", "hetero-F/Si-F", table).basis).toContain("(NMRexp, far-out values left out)");
    expect(typicalShiftEstimate("19F", "CF3/on-CF2", table).basis).not.toContain("far-out");
    expect(typicalShiftEstimate("19F", "CF3/on-C/aryl", table).basis).not.toContain("far-out");
    const dropped: TypicalShiftTable = {
      ...table,
      nuclei: { ...table.nuclei, "19F": { ...table.nuclei["19F"], kinds: { ...table.nuclei["19F"].kinds, "CF3/on-C/aryl": { nmrexp: [200, -64, -63, -61, 3, -70, -61], nmrshiftdb2: kept(25, -66, -62.5, -60) } } } }
    };
    expect(typicalShiftEstimate("19F", "CF3/on-C/aryl", dropped).basis).toContain("NMRexp and NMRShiftDB2, far-out values left out.");
    // ¹³C and ¹H never drop a value and never say so.
    expect(typicalShiftEstimate("13C", "sp3/CH3", table).basis).not.toContain("far-out");
    // Labels that hold for every member: NP's P has one N and two H; C₂F₆'s CF₃ is on a CF₃.
    expect(kindOf("31P", "NP")).toBe("P(III)/N/one-N-two-C");
    expect(kindLabel("31P", "P(III)/N/one-N-two-C")).toBe("P(III) with one N and two C or H");
    expect(kindOf("19F", "FC(F)(F)C(F)(F)F")).toBe("CF3/on-CF2");
    expect(kindLabel("19F", "CF3/on-CF2")).toContain("CF₃ in C₂F₆");
    expect(kindLabel("1H", METAL_BOUND_KIND)).toBe("hydrogen on an atom bonded to a metal");
    expect(kindLabel("13C", METAL_BOUND_KIND)).toBe("atom bonded to a metal");
  });

  it("gives the nine hand-set lines exactly as set", () => {
    expect(typicalShiftEstimate("13C", "metal-CO/terminal", table)).toMatchObject({
      rule: "hand-set", positionPpm: 200, lowPpm: 150, highPpm: 250,
      source: "Organometallic HyperTextbook gives 180 to 250; the range here is widened"
    });
    expect(typicalShiftEstimate("13C", "metal-CO/terminal", table).basis).toContain("middle of the range");
    expect(typicalShiftEstimate("13C", "metal-CO/bridging", table)).toMatchObject({
      rule: "hand-set", positionPpm: 260, lowPpm: 230, highPpm: 290,
      source: "Wikipedia, Metal carbonyl, gives 230 to 280 (as cited there: Elschenbroich, Organometallics); diiron compounds in doi 10.1039/DT9740002398 give 273 to 282; the range here is widened"
    });
    expect(typicalShiftEstimate("13C", "metal-CO/bridging", table).basis).toContain("middle of the range");
    expect(typicalShiftEstimate("1H", "on-metal", table)).toMatchObject({
      rule: "hand-set", positionPpm: -17.5, lowPpm: -60, highPpm: 25, source: "Organometallic HyperTextbook"
    });
    expect(Object.keys(HAND_SET_SHIFTS["13C"]).sort()).toEqual([...HAND_SET_KINDS["13C"]].sort());
    expect(Object.keys(HAND_SET_SHIFTS["1H"])).toEqual([...HAND_SET_KINDS["1H"]]);
  });

  it("always returns an estimate from the bundled table, for every kind of every nucleus, with no tier or percentage", () => {
    for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
      const kinds = [
        ...allTableKinds(nucleus),
        ...((HAND_SET_KINDS as Partial<Record<string, readonly string[]>>)[nucleus] ?? []),
        METAL_BOUND_KIND,
        "unknown-kind"
      ];
      for (const kind of kinds) {
        const estimate = typicalShiftEstimate(nucleus, kind);
        expect(Number.isFinite(estimate.positionPpm), `${nucleus} ${kind}`).toBe(true);
        expect(estimate.lowPpm, `${nucleus} ${kind}`).toBeLessThanOrEqual(estimate.positionPpm);
        expect(estimate.highPpm, `${nucleus} ${kind}`).toBeGreaterThanOrEqual(estimate.positionPpm);
        expect(estimate.basis.length).toBeGreaterThan(0);
        expect(Object.keys(estimate).filter((key) => /tier|confidence|percent/i.test(key))).toEqual([]);
        expect(estimate.basis).not.toMatch(/\bmatch|confidence|tier/i);
      }
    }
  });

  it("names broader kinds by path", () => {
    expect(parentKinds("CF3/on-C/aryl")).toEqual(["CF3/on-C", "CF3"]);
    expect(parentKinds("acyl-F")).toEqual([]);
  });
});

describe("which source is a kind's main source", () => {
  const sources = ["nmrexp", "nmrshiftdb2"] as const;

  it("is the nucleus's main source from 90 values, else a second source with 90 or more, else none", () => {
    expect(kindMainSource("19F", "CF3", { nmrexp: 90, nmrshiftdb2: 5000 }, "nmrexp", sources)).toBe("nmrexp");
    expect(kindMainSource("19F", "CF3", { nmrexp: 89, nmrshiftdb2: 90 }, "nmrexp", sources)).toBe("nmrshiftdb2");
    expect(kindMainSource("19F", "CF3", { nmrshiftdb2: 160 }, "nmrexp", sources)).toBe("nmrshiftdb2");
    expect(kindMainSource("19F", "CF3", { nmrexp: 89, nmrshiftdb2: 89 }, "nmrexp", sources)).toBeUndefined();
    expect(kindMainSource("19F", "CF3", { nmrexp: 7 }, "nmrexp", sources)).toBeUndefined();
    expect(kindMainSource("19F", "CF3", {}, "nmrexp", sources)).toBeUndefined();
    expect(MAIN_SOURCE_MINIMUM).toBe(90);
  });

  it("never lets the second source replace a main source that has enough values, and ignores a nucleus with one source", () => {
    expect(kindMainSource("31P", "P=O", { "ilm-nmr-p31": 100, nmrshiftdb2: 9000 }, "ilm-nmr-p31", ["ilm-nmr-p31", "nmrshiftdb2"])).toBe("ilm-nmr-p31");
    expect(kindMainSource("13C", "sp3", { nmrshiftdb2: 89 }, "nmrshiftdb2", ["nmrshiftdb2"])).toBeUndefined();
  });

  it("keeps the PR₃-on-transition-metal exception: the main source's few values, whatever the second source has", () => {
    const ilm = ["ilm-nmr-p31", "nmrshiftdb2"] as const;
    expect(kindMainSource("31P", "PR3-on-transition-metal", { "ilm-nmr-p31": 18 }, "ilm-nmr-p31", ilm)).toBe("ilm-nmr-p31");
    expect(kindMainSource("31P", "PR3-on-transition-metal", { "ilm-nmr-p31": 18, nmrshiftdb2: 500 }, "ilm-nmr-p31", ilm)).toBe("ilm-nmr-p31");
    expect(kindMainSource("31P", "PR3-on-transition-metal", { nmrshiftdb2: 50 }, "ilm-nmr-p31", ilm)).toBeUndefined();
    expect(kindMainSource("31P", "P=S", { "ilm-nmr-p31": 18 }, "ilm-nmr-p31", ilm)).toBeUndefined();
  });

  it("reads the counts of kind summaries", () => {
    expect(kindMainSourceOf("19F", "CF2/next-to-CF", { nmrexp: kept(7, -153, -120, -101), nmrshiftdb2: kept(392, -132, -121.7, -107) }, "nmrexp", sources)).toBe("nmrshiftdb2");
    expect(kindRange("nmrshiftdb2", { nmrexp: kept(7, -153, -120, -101), nmrshiftdb2: kept(392, -132, -121.7, -107) })).toMatchObject({
      positionPpm: -121.7, lowPpm: -132, highPpm: -107, valueCount: 392, rangeSources: ["nmrshiftdb2"]
    });
    // A stand-in main source's range still takes in the other source when it has 20 values.
    expect(kindRange("nmrshiftdb2", { nmrexp: kept(30, -153, -120, -101), nmrshiftdb2: kept(392, -132, -121.7, -107) })).toMatchObject({
      lowPpm: -153, highPpm: -101, rangeSources: ["nmrshiftdb2", "nmrexp"]
    });
  });

  it("takes a second source into the range from exactly 20 values, not from 19", () => {
    expect(RANGE_SOURCE_MINIMUM).toBe(20);
    const main = kept(400, -80, -65, -55);
    expect(kindRange("nmrexp", { nmrexp: main, nmrshiftdb2: kept(20, -90, -70, -40) })).toMatchObject({
      lowPpm: -90, highPpm: -40, rangeSources: ["nmrexp", "nmrshiftdb2"]
    });
    expect(kindRange("nmrexp", { nmrexp: main, nmrshiftdb2: kept(19, -90, -70, -40) })).toMatchObject({
      lowPpm: -80, highPpm: -55, rangeSources: ["nmrexp"]
    });
  });
});

describe("perfluorobutyl fluorines (bundled table)", () => {
  const chain = "FC(F)(F)C(F)(F)C(F)(F)C(F)(F)CCO";

  it("are CF3/on-CF2 for the CF₃ and CF2/next-to-CF for every CF₂", () => {
    const { molecule } = normalizeStructure({ format: "smiles", value: chain });
    const kinds: string[] = [];
    for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
      if (molecule.getAtomicNo(atom) === 9) kinds.push(classifyTypicalShiftAtom(molecule, atom, "19F"));
    }
    expect(kinds.filter((kind) => kind === "CF3/on-CF2")).toHaveLength(3);
    expect(kinds.filter((kind) => kind === "CF2/next-to-CF")).toHaveLength(6);
    expect(kinds).toHaveLength(9);
    expect(kindOf("19F", "FC(F)(F)C(F)(F)C(F)(F)C(F)(F)I")).toBe("CF3/on-CF2");
    expect(kindOf("19F", "C(F)(F)(I)C(F)(F)C(F)(F)C(F)(F)F")).toBe("CF2/halogen");
  });

  it("ship from NMRShiftDB2 with its median as the position, and the basis says so", () => {
    const cf3 = typicalShiftEstimate("19F", "CF3/on-CF2");
    expect(cf3).toMatchObject({ rule: "kind", basisKind: "CF3/on-CF2", positionPpm: -82.9, lowPpm: -89.06, highPpm: -75.42, valueCount: 153, source: "NMRShiftDB2" });
    expect(cf3.basis).toContain("median of 153 NMRShiftDB2 values");
    const cf2 = typicalShiftEstimate("19F", "CF2/next-to-CF");
    expect(cf2).toMatchObject({ rule: "kind", basisKind: "CF2/next-to-CF", positionPpm: -121.7, lowPpm: -131.18, highPpm: -107, valueCount: 341, source: "NMRShiftDB2" });
    expect(cf2.basis).toContain("median of 341 NMRShiftDB2 values");
    // Neither kind lost a value to the far-out rule, so neither basis says so.
    expect(cf3.basis).not.toContain("far-out");
  });
});

/** The kinds that are thin in the bundled table (`thinKindValue`). */
const THIN_KINDS = [
  "19F CF-tertiary/next-to-CF", "19F CF2/on-NOS/mixed", "19F CH2F/on-NOS/on-N", "19F CHF/next-to-CF", "19F CHF2/next-to-CF",
  "19F acyl-F/on-hetero", "19F hetero-F/B-other", "19F hetero-F/P-F/PF6-", "19F hetero-F/Si-F",
  "1H on-C/C=O/acid-ester",
  "31P aromatic-P/six-ring"
];

describe("thin kinds, SF5 and PR₃ on a transition metal (bundled table)", () => {
  it("gives Si–F, PF₆⁻ and other B–F their own median with the broader kind's range taken in", () => {
    const siF = typicalShiftEstimate("19F", "hetero-F/Si-F");
    expect(siF).toMatchObject({ rule: "thin-kind", basisKind: "hetero-F/Si-F", rangeKind: "hetero-F", positionPpm: -173.6, valueCount: 29 });
    expect(siF.basis).toContain("Few values for Si–F: median of 29 NMRexp values; range from the lowest to the highest of its own 5% and 95% points");
    const broader = typicalShiftEstimate("19F", "hetero-F");
    expect(siF.highPpm).toBe(broader.highPpm);
    expect(siF.lowPpm).toBeLessThan(broader.lowPpm); // its own 5% point is lower
    const pf6 = typicalShiftEstimate("19F", "hetero-F/P-F/PF6-");
    expect(pf6).toMatchObject({ rule: "thin-kind", rangeKind: "hetero-F/P-F", positionPpm: -71.59, valueCount: 22 });
    const pF = typicalShiftEstimate("19F", "hetero-F/P-F");
    expect([pf6.lowPpm, pf6.highPpm]).toEqual([pF.lowPpm, pF.highPpm]);
    expect(typicalShiftEstimate("19F", "hetero-F/B-other")).toMatchObject({ rule: "thin-kind", rangeKind: "hetero-F", positionPpm: -157.56 });
  });

  it("keeps the fallback for SF₅, whose values scatter", () => {
    const sf5 = typicalShiftEstimate("19F", "hetero-F/SF5");
    expect(sf5).toMatchObject({ rule: "broader-kind", basisKind: "hetero-F" });
    expect(kindValue("19F", "hetero-F/SF5", BUNDLED_TYPICAL_SHIFTS)).toBeUndefined();
  });

  it("gives PR₃ on a transition metal the median of its 16 values and the metal-bound range", () => {
    const estimate = typicalShiftEstimate("31P", "PR3-on-transition-metal");
    const metal = metalBoundRange("31P");
    expect(estimate).toMatchObject({ rule: "kind", basisKind: "PR3-on-transition-metal", positionPpm: 26.4, valueCount: 16, lowPpm: metal.lowPpm, highPpm: metal.highPpm });
    expect(estimate.basis).toContain("median of 16 Ilm-NMR-P31 values");
  });
});

/** An NMReDATA SD record: a V2000 molfile, its assignments and spectrum blocks (tag → lines). */
function nmredataRecord(molfile: string, assignments: readonly string[], spectra: Readonly<Record<string, readonly string[]>>): string {
  const blocks = Object.entries(spectra).map(([tag, lines]) => `> <${tag}>\n${lines.join("\n")}\n`);
  return `${molfile}\n> <NMREDATA_ASSIGNMENT>\n${assignments.join("\n")}\n\n${blocks.join("\n")}\n$$$$\n`;
}

// 1,2-Difluoroethane with its hydrogens drawn: C1 C2 F3 F4, H5 H6 on C1, H7 H8 on C2. Both carbons,
// both fluorines and all four hydrogens are one symmetry class each.
const DIFLUOROETHANE = v2000(["C", "C", "F", "F", "H", "H", "H", "H"],
  [[1, 2, 1], [1, 3, 1], [2, 4, 1], [1, 5, 1], [1, 6, 1], [2, 7, 1], [2, 8, 1]]);

describe("the collectors count one value per record and symmetry class (point 1)", () => {
  it("NMRShiftDB2: combines the assignments of one class, over two spectrum tags too, into their median", () => {
    const record = nmredataRecord(DIFLUOROETHANE, [
      "C1, 82, 1", "C2, 84, 2", // two lines for the two equivalent carbons
      "H1, 4.6, 5 6", "H2, 4.7, 7",
      "F1, -225, 3", "F2, -226, 4" // equivalent fluorines, in 19F and in 19F#2
    ], {
      NMREDATA_1D_13C: ["82, L=C1", "84, L=C2"],
      NMREDATA_1D_1H: ["4.6, L=H1", "4.7, L=H2"],
      NMREDATA_1D_19F: ["-225, L=F1"],
      "NMREDATA_1D_19F#2": ["-226, L=F2"]
    });
    const { collected, add } = createCollector();
    const counts = collectNmrshiftdb2(record, add);
    expect(counts).toMatchObject({ records: 1, parsed: 1 });
    // Before: one value per class per assignment (2 each); now one per record and class.
    expect(counts.observations).toEqual({ "13C": 2, "1H": 2, "19F": 2 });
    expect(counts.values).toEqual({ "13C": 1, "1H": 1, "19F": 1 });
    const values = (nucleus: TypicalShiftNucleus) => [...(collected.get(nucleus)?.get("nmrshiftdb2")?.values() ?? [])].flat();
    expect(values("13C")).toEqual([83]);
    expect(values("1H")).toEqual([4.65]);
    // NMRShiftDB2's ¹⁹F values are ingested (its second-source role), here as one value.
    expect(collected.get("19F")?.get("nmrshiftdb2")?.get("CH2F/next-to-CF")).toEqual([-225.5]);
    expect(collected.get("13C")?.get("nmrshiftdb2")?.get("sp3/on-halogen")).toEqual([83]);
    expect(collected.get("1H")?.get("nmrshiftdb2")?.get("on-C/sp3/on-halogen")).toEqual([4.65]);
  });

  it("NMRShiftDB2: keeps two classes of one record apart, and leaves out ¹⁹F outside −300 to 250 ppm", () => {
    // CF₃–CH₂–CH₂F: two fluorine classes in one record, and one shift out of range.
    const molfile = v2000(["C", "C", "F", "F", "F", "C", "F"], [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1], [2, 6, 1], [6, 7, 1]]);
    const record = nmredataRecord(molfile, ["F1, -80, 3 4 5", "F2, -230, 7", "F3, -400, 7"], { NMREDATA_1D_19F: ["-80, L=F1", "-230, L=F2", "-400, L=F3"] });
    const { collected, add } = createCollector();
    const counts = collectNmrshiftdb2(record, add);
    expect(counts.values).toEqual({ "19F": 2 });
    const byKind = collected.get("19F")?.get("nmrshiftdb2");
    expect(byKind?.get("CF3/on-C/sp3")).toEqual([-80]);
    expect(byKind?.get("CH2F/plain")).toEqual([-230]);
  });

  it("Ilm-NMR-P31: combines bare and numbered spectrum tags into the median of one phosphorus class", () => {
    const molfile = v2000(["P", "P"], [[1, 2, 1]]);
    const record = nmredataRecord(molfile, ["P1, 5, 1", "P2, 7, 2"], {
      NMREDATA_1D_31P: ["5, L=P1"],
      "NMREDATA_1D_31P#2": ["7, L=P2"]
    });
    const { collected, add } = createCollector();
    const counts = collectIlm([record], add);
    expect(counts.observations).toEqual({ "31P": 2 });
    expect(counts.values).toEqual({ "31P": 1 });
    expect([...(collected.get("31P")?.get("ilm-nmr-p31")?.values() ?? [])].flat()).toEqual([6]);
  });
});

describe("NMRexp's held-out test rows (point 2)", () => {
  it("hashes the cleaned source key as it is, without normalizing it again", () => {
    // The cleaner turned paper-9_si_001_si_002 into paper-9_si_001 (bucket 74: test). Normalizing
    // again would give paper-9 (bucket 511) and let the held-out row in.
    expect(sourceReferenceBucket("paper-9_si_001")).toBeLessThan(100);
    expect(sourceReferenceBucket("paper-9")).toBeGreaterThanOrEqual(100);
    const { molecule } = normalizeStructure({ format: "smiles", value: "FC(F)(F)c1ccccc1" });
    const content = JSON.stringify({ sourceKey: "paper-9_si_001", stereoFreeIdcode: molecule.getIDCode(), shift: -63 });
    const { collected, add } = createCollector();
    expect(collectNmrexp(content, add)).toMatchObject({ rows: 1, testRows: 1, pairs: 0 });
    expect(collected.size).toBe(0);
  });
});

describe("strict TypeScript on the typical-shift files (point 13)", () => {
  it("type-checks src/providers/typical with --strict", () => {
    const require = createRequire(import.meta.url);
    const tsc = require.resolve("typescript/bin/tsc");
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const files = ["classifyAtom", "dataLicense", "handSetShifts", "kinds", "quantiles", "rules", "typicalShiftEstimate"]
      .map((name) => `src/providers/typical/${name}.ts`);
    const result = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--target", "es2022", "--module", "esnext",
      "--moduleResolution", "bundler", "--resolveJsonModule", "--skipLibCheck", ...files], { cwd: root, encoding: "utf8" });
    expect(`${result.stdout}${result.stderr}`).toBe("");
    expect(result.status).toBe(0);
  }, 60_000);
});

describe("the generated typical-shift module", () => {
  const path = fileURLToPath(new URL("../providers/typical/typical-shifts.json", import.meta.url));
  const raw = JSON.parse(readFileSync(path, "utf8")) as TypicalShiftTable & {
    sources: Record<string, { inputSha256: string; inputBytes: number; license: string }>;
  };

  it("is a few kB of values", () => {
    expect(statSync(path).size).toBeLessThan(32_000);
  });

  it("has, per nucleus, the main source and sorted summaries of all values", () => {
    expect(raw.schema).toBe(1);
    expect(raw).toEqual(expect.objectContaining({ nuclei: BUNDLED_TYPICAL_SHIFTS.nuclei }));
    for (const source of Object.values(raw.sources)) {
      expect(source.inputSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(source.inputBytes).toBeGreaterThan(0);
      expect(source.license.length).toBeGreaterThan(0);
    }
    const standIns: string[] = [];
    const thin: string[] = [];
    for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
      const { main, sources, all, kinds } = raw.nuclei[nucleus];
      expect(sources[0]).toBe(main);
      for (const summary of Object.values(all)) {
        expect(summary).toHaveLength(6);
        const [, ...points] = summary!;
        expect([...points].sort((a, b) => a - b)).toEqual(points);
      }
      expect(all[main]![0]).toBeGreaterThan(0);
      const knownKinds = allTableKinds(nucleus);
      for (const [kind, summaries] of Object.entries(kinds)) {
        expect(knownKinds, `${nucleus} ${kind}`).toContain(kind);
        for (const [source, summary] of Object.entries(summaries)) {
          expect(sources).toContain(source);
          expect(summary).toHaveLength(dropsFarOutValues(nucleus) ? 7 : 4);
          const [n, p5, median, p95] = summary!;
          const dropped = summaryDropped(summary!);
          const p5All = summaryLowAll(summary!);
          const p95All = summaryHighAll(summary!);
          expect(p5).toBeLessThanOrEqual(median);
          expect(median).toBeLessThanOrEqual(p95);
          // Dropping values on one side can move the other point inward or outward, so p5All and
          // p95All are only ordered between themselves.
          expect(p5All).toBeLessThanOrEqual(p95All);
          expect(dropped).toBeGreaterThanOrEqual(0);
          if (n < FAR_OUT_MINIMUM_COUNT) expect([dropped, p5All, p95All]).toEqual([0, p5, p95]);
        }
        // A kind is in the module because it ships or because it is thin.
        const value = kindValue(nucleus, kind, BUNDLED_TYPICAL_SHIFTS);
        expect(value, `${nucleus} ${kind}`).toBeDefined();
        expect(value!.lowPpm).toBeLessThanOrEqual(value!.positionPpm);
        expect(value!.highPpm).toBeGreaterThanOrEqual(value!.positionPpm);
        if (value!.rule === "thin-kind") {
          thin.push(`${nucleus} ${kind}`);
          continue;
        }
        // The kind's main source: the nucleus's, or a second source standing in; it has 90 values.
        const kindMain = kindMainSourceOf(nucleus, kind, summaries, main, sources);
        expect(kindMain, `${nucleus} ${kind}`).toBeDefined();
        const mainSummary = summaries[kindMain!];
        if (!BELOW_BAR_KINDS[nucleus]?.includes(kind)) expect(mainSummary![0], `${nucleus} ${kind}`).toBeGreaterThanOrEqual(MAIN_SOURCE_MINIMUM);
        if (kindMain !== main) {
          expect(summaries[main]?.[0] ?? 0, `${nucleus} ${kind}`).toBeLessThan(MAIN_SOURCE_MINIMUM);
          standIns.push(`${nucleus} ${kind}`);
        }
      }
    }
    // The kinds a second source stands in for: NMRShiftDB2 for three ¹⁹F kinds, nothing else.
    expect(standIns.sort()).toEqual(["19F CF2/next-to-CF", "19F CF3/on-CF2", "19F vinyl-F/=CF/partner-F"]);
    expect(thin.sort()).toEqual(THIN_KINDS);
  });

  it("matches the tables printed in docs/typical-shifts.md: counts, medians, peaks and ranges", () => {
    const docs = readFileSync(fileURLToPath(new URL("../../docs/typical-shifts.md", import.meta.url)), "utf8");
    const headings: Record<string, TypicalShiftNucleus> = { "¹⁹F": "19F", "³¹P": "31P", "¹³C": "13C", "¹H": "1H" };
    let nucleus: TypicalShiftNucleus | undefined;
    const rows = new Map<string, string[]>();
    for (const line of docs.split("\n")) {
      const heading = /^### (\S+) \(main source/.exec(line);
      if (heading) nucleus = headings[heading[1]];
      if (nucleus && line.startsWith("| `")) rows.set(`${nucleus} ${/`([^`]+)`/.exec(line)![1]}`, line.split("|").slice(1, -1).map((cell) => cell.trim()));
      if (line.startsWith("## Where the sources disagree")) break;
    }
    for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
      const { sources, kinds, all } = raw.nuclei[nucleus];
      const perSource = dropsFarOutValues(nucleus) ? 4 : 3;
      for (const kind of allTableKinds(nucleus)) {
        const cells = rows.get(`${nucleus} ${kind}`);
        expect(cells, `${nucleus} ${kind} has a row`).toBeDefined();
        const value = kindValue(nucleus, kind, BUNDLED_TYPICAL_SHIFTS);
        const [peak, range] = cells!.slice(3 + perSource * sources.length, 5 + perSource * sources.length);
        expect(peak, `${nucleus} ${kind} peak`).toBe(value ? String(value.positionPpm) : "");
        expect(range, `${nucleus} ${kind} range`).toBe(value ? `${value.lowPpm} to ${value.highPpm}` : "");
        for (const [index, source] of sources.entries()) {
          const summary = kinds[kind]?.[source];
          if (!summary) continue; // a kind outside the module (it falls back) is printed but not stored
          const [n, median] = cells!.slice(2 + perSource * index, 4 + perSource * index);
          expect([n, median], `${nucleus} ${kind} ${source}`).toEqual([String(summary[0]), String(summary[2])]);
        }
      }
      const summaryLine = docs.split("\n").find((line) => line.startsWith(`All ${Object.keys(headings).find((key) => headings[key] === nucleus)} values:`));
      for (const source of sources) expect(summaryLine, `${nucleus} ${source}`).toContain(` n ${all[source]![0]}, 1% ${all[source]![1]},`);
    }
  });

  it("ships phosphorus on a transition metal below the usual bar", () => {
    const entry = raw.nuclei["31P"].kinds["PR3-on-transition-metal"];
    expect(entry?.["ilm-nmr-p31"]?.[0]).toBeGreaterThan(0);
  });

  it("is rebuilt byte for byte from the same values (script pipeline on a small made-up set)", () => {
    // Benzotrifluoride's stereo-free idcode, so every row is one molecule of kind CF3/on-C/aryl.
    const { molecule } = normalizeStructure({ format: "smiles", value: "FC(F)(F)c1ccccc1" });
    const idcode = molecule.getIDCode();
    const keys = ["paper-a", "paper-b", "paper-c", "paper-d", "paper-0", "paper-1"]; // paper-0 and paper-1 are in-source test keys
    const rows = [
      ...keys.flatMap((sourceKey, index) => [0, 0.2, 0.4].map((offset) => ({ sourceKey, stereoFreeIdcode: idcode, shift: -63 - index - offset }))),
      { sourceKey: "paper-x", stereoFreeIdcode: "not-an-idcode", shift: 0 }
    ];
    const content = rows.map((row) => JSON.stringify(row)).join("\n");
    const build = () => {
      const { collected, add } = createCollector();
      const counts = collectNmrexp(content, add);
      add("1H", "nmrshiftdb2", "on-C/sp3/CH3", 1);
      add("13C", "nmrshiftdb2", "sp3/CH3", 20);
      add("31P", "ilm-nmr-p31", "P(III)/R3P", -20);
      return { counts, collected, text: serializeTable(summarize(collected).table) };
    };
    const first = build();
    expect(first.text).toBe(build().text);
    // One value per (molecule, source key) pair, the median of its rows; in-source test keys left out.
    const kept = keys.filter((key) => sourceReferenceBucket(key) >= 100);
    expect(kept).toEqual(["paper-a", "paper-b", "paper-c", "paper-d"]);
    const expected = kept.map((key) => -63 - keys.indexOf(key) - 0.2);
    expect(first.counts.rows).toBe(rows.length);
    expect(first.counts.testRows).toBe((keys.length - kept.length) * 3 + (sourceReferenceBucket("paper-x") < 100 ? 1 : 0));
    expect(first.collected.get("19F")?.get("nmrexp")?.get("CF3/on-C/aryl")).toEqual(expected);
    const nuclei = JSON.parse(first.text) as TypicalShiftTable["nuclei"];
    expect(nuclei["19F"].all.nmrexp?.[0]).toBe(kept.length);
    // Below the bar of 90 values: no kind ships, the wide value still exists.
    expect(nuclei["19F"].kinds).toEqual({});
    expect(typicalShiftEstimate("19F", "CF3/on-C/aryl", { schema: 1, nuclei }).rule).toBe("nucleus-wide");
  });
});
