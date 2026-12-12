/**
 * The diastereotopic CH2 split (src/providers/diastereotopic), on hand-made results. Ported from the
 * ChemDraft NMR game's tests (jgassens/ChemDraft-NMR-Game @ c7ad5a5,
 * games/nmr-game/src/tests/diastereotopicSplit.test.ts); the game-only tests (puzzle codes, scoring,
 * answer identity, stored-shift rounding) are not ported. The command-path tests with the real GNN and
 * HOSE predictors are in diastereotopicSplitCommand.test.ts.
 */
import * as OCL from "openchemlib";
import { describe, expect, it, vi } from "vitest";

import type { ChemicalStructureInput, NmrPredictionResult, NmrResonance } from "../domain/contracts";
import { isRuleEstimated } from "../domain/contracts";
import { NmrPredictionResultSchema } from "../domain/schemas";
import { NmrWarningCodes, type NmrPredictionWarning } from "../domain/warnings";
import {
  DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID,
  DIASTEREOTOPIC_SPLIT_FLAG,
  DIASTEREOTOPIC_SPLIT_SKIPPED_MESSAGE,
  findDiastereotopicSites,
  isPlainSource,
  isUnsplitPairCount,
  SPLIT_GAP_PPM,
  SPLIT_J_HZ,
  splitShifts,
  withDiastereotopicSplit
} from "../providers/diastereotopic";

const smiles = (value: string): ChemicalStructureInput => ({ format: "smiles", value });

/** The carbons whose CH2 is split, with each site's kind and gap. */
function splitCarbons(value: string) {
  return [...findDiastereotopicSites(smiles(value)).values()].map(({ atom, kind, gapPpm }) => ({ atom, kind, gapPpm }));
}

describe("diastereotopic CH2 detection", () => {
  it.each([
    ["2-butanol C3", "CCC(C)O", [{ atom: 1, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond }]],
    ["2-chlorobutane C3", "CCC(C)Cl", [{ atom: 1, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond }]],
    ["2-methyl-1-butanol, both CH2", "CCC(C)CO", [
      { atom: 1, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond },
      { atom: 4, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond }
    ]],
    ["1-phenyl-2-propanol benzylic CH2", "CC(O)Cc1ccccc1", [{ atom: 3, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond }]],
    ["1-penten-3-ol =CH2 and CH2", "C=CC(O)CC", [
      { atom: 0, kind: "alkene", gapPpm: SPLIT_GAP_PPM.terminalAlkene },
      { atom: 4, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond }
    ]],
    ["propene =CH2", "C=CC", [{ atom: 0, kind: "alkene", gapPpm: SPLIT_GAP_PPM.terminalAlkene }]]
  ])("splits %s", (_name, value, expected) => {
    expect(splitCarbons(value)).toEqual(expected);
  });

  it.each([
    ["ethanol", "CCO"],
    ["diethyl ether", "CCOCC"],
    ["ethyl acetate", "CCOC(C)=O"],
    ["propanoic acid", "CCC(=O)O"],
    ["ethylbenzene", "CCc1ccccc1"],
    ["toluene", "Cc1ccccc1"],
    ["2-methylpropene", "C=C(C)C"],
    ["1-chloropropane", "CCCCl"],
    ["cyclohexane", "C1CCCCC1"],
    ["ethene", "C=C"]
  ])("leaves the enantiotopic or homotopic CH2 of %s alone", (_name, value) => {
    expect(splitCarbons(value)).toEqual([]);
  });

  it("counts an undrawn stereocentre exactly like a drawn one, in either configuration", () => {
    expect(splitCarbons("CC[C@@H](C)O")).toEqual(splitCarbons("CCC(C)O"));
    expect(splitCarbons("CC[C@H](C)O")).toEqual(splitCarbons("CCC(C)O"));
  });

  it("finds the same sites in a molfile drawn without wedges", () => {
    const molecule = OCL.Molecule.fromSmiles("CCC(C)O");
    molecule.inventCoordinates();
    expect([...findDiastereotopicSites({ format: "molfile-v2000", value: molecule.toMolfile() }).keys()]).toEqual([1]);
  });

  it("takes the gap from the documented table by distance to the nearest stereocentre", () => {
    // 2-hexanol: C3 one bond, C4 two bonds, C5 three bonds from C2.
    expect(splitCarbons("CC(O)CCCC")).toEqual([
      { atom: 3, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3OneBond },
      { atom: 4, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3TwoBonds },
      { atom: 5, kind: "sp3", gapPpm: SPLIT_GAP_PPM.sp3Distant }
    ]);
    // Methylcyclohexane: no stereocentre, ring stereo only.
    const ring = splitCarbons("CC1CCCCC1");
    expect(ring.length).toBeGreaterThan(0);
    expect(ring.every((site) => site.gapPpm === SPLIT_GAP_PPM.sp3RingOnly)).toBe(true);
    expect(SPLIT_GAP_PPM).toEqual({ sp3OneBond: 0.2, sp3TwoBonds: 0.1, sp3Distant: 0.05, sp3RingOnly: 0.25, terminalAlkene: 0.15 });
    expect(SPLIT_J_HZ).toEqual({ geminalSp3: 14, geminalAlkene: 1.5, vinylTrans: 17, vinylCis: 10 });
  });
});

const GNN_PROVENANCE = {
  source: "model",
  method: "GNN prediction",
  tier: "high",
  evidence: { method: "gnn" },
  reference: { method: "HOSE lookup", deltaPpm: 1.45, matchedSphere: 3, sampleCount: 12 }
} as const;

function resonance(id: string, atom: number, deltaPpm: number, nH: number, couplings: [number, number][]): NmrResonance {
  return {
    id,
    nucleus: "1H",
    ...GNN_PROVENANCE,
    deltaPpm,
    atomRefs: [{ sourceAtomIndex: atom, element: "H", equivalentCount: nH }],
    equivalentNuclei: nH,
    multiplet: {
      label: "m",
      couplings: couplings.map(([jHz, partnerCount]) => ({ jHz, partnerCount, kind: "vicinal" as const }))
    },
    flags: []
  };
}

function result(resonances: NmrResonance[], backendId = "fake"): NmrPredictionResult {
  return {
    schemaVersion: "1",
    sourceFingerprint: "fp",
    backend: { id: backendId, version: "0", method: "fake" },
    resonances,
    warnings: [],
    generatedAt: "1970-01-01T00:00:00.000Z"
  };
}

/** A fake ¹H result with one resonance per proton-bearing heavy atom group, as the predictors build them. */
function resonanceOn(id: string, atoms: number[], deltaPpm: number, hPerAtom: number): NmrResonance {
  return {
    ...resonance(id, atoms[0], deltaPpm, hPerAtom * atoms.length, [[7, 1]]),
    atomRefs: atoms.map((atom) => ({ sourceAtomIndex: atom, element: "H", equivalentCount: hPerAtom }))
  };
}

const couplingsOf = (item: NmrResonance) =>
  item.multiplet?.couplings.map(({ jHz, partnerCount, toAtomIndex }) => [jHz, partnerCount, toAtomIndex]);
const isSplit = (item: NmrResonance) => item.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG);

describe("diastereotopic CH2 split", () => {
  const butanol = () => result([
    resonance("h-0", 0, 0.95, 3, [[7, 2]]),
    resonance("h-1", 1, 1.42, 2, [[7, 4]]),
    resonance("h-2", 2, 3.64, 1, [[7, 5]]),
    resonance("h-3", 3, 1.15, 3, [[7, 1]])
  ]);

  it("splits 2-butanol's CH2 around the predicted mean with a geminal coupling, labelled an estimate", () => {
    const raw = butanol();
    const split = withDiastereotopicSplit(raw, smiles("CCC(C)O"));
    const pair = split.resonances.filter(isSplit);
    expect(pair.map((item) => item.id)).toEqual(["h-1-a", "h-1-b"]);
    expect(pair.map((item) => item.deltaPpm)).toEqual([1.52, 1.32]);
    expect((pair[0].deltaPpm + pair[1].deltaPpm) / 2).toBeCloseTo(1.42, 10);
    for (const item of pair) {
      expect(item.equivalentNuclei).toBe(1);
      expect(item.atomRefs).toEqual([{ sourceAtomIndex: 1, element: "H", equivalentCount: 1 }]);
      expect(item.multiplet?.couplings.map(({ jHz, partnerCount }) => [jHz, partnerCount])).toEqual([[14, 1], [7, 4]]);
      // A d plus a quintet collapses to m, as the predictor's own builder does.
      expect(item.multiplet?.label).toBe("m");
      expect(isRuleEstimated(item)).toBe(true);
      expect(item.flags).toEqual([DIASTEREOTOPIC_SPLIT_FLAG, `${DIASTEREOTOPIC_SPLIT_FLAG}:sp3`]);
    }
    // Every other resonance is untouched (the same objects), and the proton count is kept.
    expect(split.resonances.filter((item) => !isSplit(item))).toEqual(raw.resonances.filter((item) => item.id !== "h-1"));
    for (const item of split.resonances.filter((entry) => !isSplit(entry))) expect(raw.resonances).toContain(item);
    const protons = (r: NmrPredictionResult) => r.resonances.reduce((sum, item) => sum + (item.equivalentNuclei ?? 0), 0);
    expect(protons(split)).toBe(protons(raw));
    expect(split.warnings).toEqual([
      expect.objectContaining({
        code: NmrWarningCodes.DiastereotopicSplitEstimated,
        severity: "info",
        atomIndices: [1],
        details: { methyleneSiteCount: 1, estimator: DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID, gapPpm: { 1: 0.2 } }
      })
    ]);
    expect(split.warnings[0].message).toMatch(/rule estimate, not a model prediction or a measured value/);
    expect(NmrPredictionResultSchema.parse(split)).toEqual(split);
    // The input is not mutated.
    expect(raw).toEqual(butanol());
  });

  it("labels each half a rule estimate and keeps the predicted mean's provenance on it", () => {
    const pair = withDiastereotopicSplit(butanol(), smiles("CCC(C)O")).resonances.filter(isSplit);
    expect(pair).toHaveLength(2);
    pair.forEach((item, index) => {
      expect(item.source).toBe("rule-estimate");
      expect(item.evidence).toEqual({
        method: "rule-estimated",
        estimator: {
          id: DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID,
          version: "1",
          method: "rule-of-thumb diastereotopic CH2 split around the GNN prediction mean"
        }
      });
      // The half claims no model method, tier or reference match of its own.
      expect(item.method).toBeUndefined();
      expect(item.tier).toBeUndefined();
      expect(item.reference).toBeUndefined();
      expect(item.diastereotopicSplit).toEqual({
        half: index === 0 ? "a" : "b",
        site: "sp3",
        meanPpm: 1.42,
        gapPpm: 0.2,
        meanProvenance: GNN_PROVENANCE
      });
    });
  });

  it("keeps a HOSE lookup mean's provenance (rule-estimated means included)", () => {
    const hose: NmrResonance = {
      id: "h-1", nucleus: "1H", source: "lookup", method: "HOSE lookup", deltaPpm: 1.4,
      evidence: { method: "hose-fragment", matchedSphere: 3, sampleCount: 9, environmentCode: "x" },
      uncertainty: { standardDeviationPpm: 0.1 },
      crossCheck: { incrementPpm: 1.5, disagrees: false, reason: "routine-applicability" },
      atomRefs: [{ sourceAtomIndex: 1, element: "H", equivalentCount: 2 }], equivalentNuclei: 2, flags: []
    };
    const [a] = withDiastereotopicSplit(result([hose]), smiles("CCC(C)O")).resonances;
    expect(a.evidence?.estimator?.method).toBe("rule-of-thumb diastereotopic CH2 split around the HOSE lookup mean");
    expect(a.uncertainty).toBeUndefined();
    expect(a.crossCheck).toBeUndefined();
    expect(a.diastereotopicSplit?.meanProvenance).toEqual({
      source: "lookup", method: "HOSE lookup", evidence: hose.evidence, uncertainty: hose.uncertainty, crossCheck: hose.crossCheck
    });
    const rule: NmrResonance = { ...hose, source: "rule-estimate", evidence: { method: "rule-estimated" } };
    const [b] = withDiastereotopicSplit(result([rule]), smiles("CCC(C)O")).resonances;
    expect(b.evidence?.estimator?.method).toBe("rule-of-thumb diastereotopic CH2 split around the rule-estimated mean");
  });

  it("gives a split =CH2 its geminal, trans and cis couplings and relabels the vinylic partner", () => {
    const raw = result([
      resonance("h-0", 0, 5.1, 2, [[7, 1]]),
      resonance("h-1", 1, 5.77, 1, [[7, 5]]),
      resonance("h-2", 2, 1.67, 3, [[7, 1]])
    ]);
    const split = withDiastereotopicSplit(raw, smiles("C=CC"));
    const [a, b, vinyl, methyl] = split.resonances;
    expect([a.deltaPpm, b.deltaPpm]).toEqual([5.175, 5.025]);
    expect(a.flags).toContain(`${DIASTEREOTOPIC_SPLIT_FLAG}:alkene`);
    expect(a.multiplet).toMatchObject({ label: "dd", couplings: [{ jHz: 17, partnerCount: 1 }, { jHz: 1.5, partnerCount: 1 }] });
    expect(b.multiplet).toMatchObject({ label: "dd", couplings: [{ jHz: 10, partnerCount: 1 }, { jHz: 1.5, partnerCount: 1 }] });
    expect(vinyl.multiplet).toMatchObject({
      label: "ddq", couplings: [{ jHz: 17, partnerCount: 1 }, { jHz: 10, partnerCount: 1 }, { jHz: 7, partnerCount: 3 }]
    });
    // The vinylic H keeps its own predicted shift and provenance: only its first-order couplings changed.
    expect({ ...vinyl, multiplet: undefined }).toEqual({ ...raw.resonances[1], multiplet: undefined });
    expect(methyl).toBe(raw.resonances[2]);
  });

  it("splits a pair of equivalent CH2 carbons into two peaks of one H per carbon", () => {
    const raw = result([
      { ...resonance("h-1", 1, 1.54, 2, [[7, 4]]), atomRefs: [
        { sourceAtomIndex: 1, element: "H", equivalentCount: 2 }, { sourceAtomIndex: 4, element: "H", equivalentCount: 2 }
      ], equivalentNuclei: 4 }
    ]);
    const split = withDiastereotopicSplit(raw, smiles("CCC(O)CC"));
    expect(split.resonances.map((item) => [item.deltaPpm, item.equivalentNuclei])).toEqual([[1.565, 2], [1.515, 2]]);
  });

  it("returns the very same result when nothing is diastereotopic", () => {
    for (const [value, raw] of [
      ["CCO", result([resonance("h-0", 0, 1.2, 3, [[7, 2]]), resonance("h-1", 1, 3.6, 2, [[7, 3]])])],
      ["CCOC(C)=O", result([resonanceOn("h-0", [0], 1.26, 3), resonanceOn("h-1", [1], 4.12, 2), resonanceOn("h-4", [4], 2.04, 3)])],
      ["Cc1ccccc1", result([resonanceOn("h-0", [0], 2.34, 3), resonanceOn("h-2", [2, 6], 7.17, 1)])]
    ] as const) {
      expect(withDiastereotopicSplit(raw, smiles(value)), value).toBe(raw);
    }
  });

  it("never touches a ¹³C result or the ¹³C resonances of a mixed result", () => {
    const carbon: NmrResonance = {
      id: "c-1", nucleus: "13C", source: "model", method: "GNN prediction", deltaPpm: 32.1,
      atomRefs: [{ sourceAtomIndex: 1, element: "C" }], flags: []
    };
    const carbonOnly = result([carbon]);
    expect(withDiastereotopicSplit(carbonOnly, smiles("CCC(C)O"))).toBe(carbonOnly);
    const mixed = withDiastereotopicSplit(result([carbon, resonanceOn("h-1", [1], 1.42, 2)]), smiles("CCC(C)O"));
    expect(mixed.resonances.map((item) => item.id)).toEqual(["c-1", "h-1-a", "h-1-b"]);
    expect(mixed.resonances[0]).toBe(carbon);
  });

  it("does not split a resonance that also covers a carbon that is not a split site", () => {
    // 2-hexanol, with the C5 resonance covering a CH3 too.
    const raw = result([resonanceOn("h-5", [5, 6], 1.3, 2)]);
    expect(withDiastereotopicSplit(raw, smiles("CC(O)CCCC"))).toBe(raw);
  });
});

describe("diastereotopic split: atom order and explicit hydrogens", () => {
  /** The split sites as kind and gap only, sorted: independent of how the atoms are numbered. */
  const shape = (value: string) => splitCarbons(value).map(({ kind, gapPpm }) => `${kind}:${gapPpm}`).sort();

  it.each([
    ["2,4-pentanediol, undrawn", ["CC(O)CC(O)C", "CC(O)CC(C)O", "OC(C)CC(C)O", "C(C(C)O)C(C)O"], []],
    ["2-butanol, undrawn", ["CCC(C)O", "OC(C)CC", "C(C)(O)CC", "C(CC)(C)O"], ["sp3:0.2"]],
    ["1-penten-3-ol, undrawn", ["C=CC(O)CC", "CCC(O)C=C", "OC(CC)C=C"], ["alkene:0.15", "sp3:0.2"]]
  ])("gives the same sites for %s in every atom order", (_name, orders, expected) => {
    for (const value of orders) expect(shape(value), value).toEqual(expected);
  });

  it("splits 2,4-pentanediol's CH2 only where the drawn diastereomer makes it diastereotopic", () => {
    // meso: the C3 hydrogens lie on either side of the mirror plane (diastereotopic); dl: a C2 axis swaps them.
    for (const meso of ["C[C@H](O)C[C@@H](C)O", "O[C@@H](C)C[C@@H](C)O"]) expect(shape(meso), meso).toEqual(["sp3:0.2"]);
    for (const dl of ["C[C@H](O)C[C@H](C)O", "C[C@@H](O)C[C@@H](C)O", "O[C@@H](C)C[C@H](C)O"]) expect(shape(dl), dl).toEqual([]);
  });

  it("gives the same split peaks for every atom order of the same molecule", () => {
    const peaksFor = (value: string) => {
      const molecule = OCL.Molecule.fromSmiles(value);
      const resonances: NmrResonance[] = [];
      for (let atom = 0; atom < molecule.getAtoms(); atom++) {
        const count = molecule.getAllHydrogens(atom);
        const ppm = ({ 1: 3.7, 2: 1.5, 3: 0.9 } as Record<number, number>)[count];
        if (ppm !== undefined && molecule.getAtomicNo(atom) === 6) resonances.push(resonanceOn(`h-${atom}`, [atom], ppm, count));
      }
      return withDiastereotopicSplit(result(resonances), smiles(value)).resonances
        .map((item) => [item.deltaPpm, item.equivalentNuclei, item.multiplet?.label, item.multiplet?.couplings.map((c) => c.jHz)])
        .sort((x, y) => Number(y[0]) - Number(x[0]));
    };
    for (const orders of [["CC(O)CC(O)C", "CC(O)CC(C)O", "OC(C)CC(C)O"], ["CCC(C)O", "OC(C)CC", "C(CC)(C)O"]]) {
      const expected = peaksFor(orders[0]);
      for (const value of orders.slice(1)) expect(peaksFor(value), value).toEqual(expected);
    }
  });

  it("reads wedges drawn to explicit hydrogens (meso-2,4-pentanediol)", () => {
    const molfile = [
      "", "  test", "",
      "  9  8  0  0  1  0  0  0  0  0999 V2000",
      "    2.2321    0.3660    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
      "    1.7321   -0.5000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
      "    2.5981   -1.0000    0.0000 H   0  0  0  0  0  0  0  0  0  0  0  0",
      "    1.2321   -1.3660    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0",
      "    0.8660    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
      "    0.0000   -0.5000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
      "    0.5000   -1.3660    0.0000 H   0  0  0  0  0  0  0  0  0  0  0  0",
      "   -0.8660   -1.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
      "   -0.5000    0.3660    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0",
      "  2  1  1  0  0  0  0", "  2  3  1  1  0  0  0", "  2  4  1  0  0  0  0", "  2  5  1  0  0  0  0",
      "  5  6  1  0  0  0  0", "  6  7  1  6  0  0  0", "  6  8  1  0  0  0  0", "  6  9  1  0  0  0  0",
      "M  END", ""
    ].join("\n");
    // OpenChemLib moves the two hydrogens behind the heavy atoms; C3 (the file's fifth atom) becomes atom 4.
    expect([...findDiastereotopicSites({ format: "molfile-v2000", value: molfile }).values()].map((site) => site.atom)).toEqual([4]);
  });
});

describe("diastereotopic split: reuse of the predictor's own disclosure", () => {
  const disclosure = (atoms: number[]): NmrPredictionWarning => ({
    code: NmrWarningCodes.PotentiallyDiastereotopicHydrogens,
    severity: "info",
    message: `${atoms.length} methylene site(s) have distinct OpenChemLib diastereotopic hydrogen IDs; when predicted, this model reports one carbon-hosted shift per site and does not predict separate diastereotopic values.`,
    atomIndices: atoms,
    details: { methyleneSiteCount: atoms.length }
  });

  it("reuses the GNN/HOSE predictor's analysis instead of repeating it on a long chain", () => {
    const chain = smiles("C".repeat(110));
    const ids = vi.spyOn(OCL.Molecule.prototype, "getDiastereotopicAtomIDs");
    try {
      const raw = result([resonanceOn("h-1", [1], 1.25, 2)], "chemdraft.gnn-hose");
      const started = performance.now();
      expect(withDiastereotopicSplit(raw, chain)).toBe(raw);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(ids).not.toHaveBeenCalled();
      // With the predictor's disclosure the listed site splits, still without a second analysis.
      const disclosed = { ...raw, warnings: [disclosure([1])] };
      expect(withDiastereotopicSplit(disclosed, chain).resonances.map((item) => item.id)).toEqual(["h-1-a", "h-1-b"]);
      expect(ids).not.toHaveBeenCalled();
    } finally {
      ids.mockRestore();
    }
  });

  it("does not trust a disclosure from any other backend, or one whose check did not run in full", () => {
    const disclosed = { ...result([resonanceOn("h-1", [1], 1.25, 2)], "chemdraft.fixture-hose"), warnings: [disclosure([1])] };
    // Butane: its CH2 hydrogens are enantiotopic, whatever the warning says.
    expect(withDiastereotopicSplit(disclosed, smiles("CCCC"))).toBe(disclosed);
    const partial = {
      ...result([resonanceOn("h-1", [1], 1.25, 2)], "chemdraft.ocl-hose"),
      warnings: [disclosure([1]), { code: "NMR_DISCLOSURE_ANALYSIS_UNAVAILABLE", severity: "warning" as const, message: "x", details: { check: "diastereotopic-hydrogen" } }]
    };
    expect(withDiastereotopicSplit(partial, smiles("CCCC"))).toBe(partial);
  });

  it("does its own analysis where the predictor's list could be wrong: undrawn configuration", () => {
    // The predictor's list says C3 of unwedged 2,4-pentanediol is diastereotopic (true of meso only).
    const disclosed = { ...result([resonanceOn("h-3", [3], 1.6, 2)], "chemdraft.ocl-hose"), warnings: [disclosure([3])] };
    expect(withDiastereotopicSplit(disclosed, smiles("CC(O)CC(C)O")).resonances.map((item) => item.id)).toEqual(["h-3"]);
    expect(withDiastereotopicSplit(disclosed, smiles("C[C@H](O)C[C@@H](C)O")).resonances.map((item) => item.id)).toEqual(["h-3-a", "h-3-b"]);
  });

  it("keeps the predictor's disclosure warning as it was: the model still predicts one shift per carbon", () => {
    const raw = { ...result([resonanceOn("h-1", [1], 1.42, 2), resonanceOn("h-2", [2], 3.64, 1)]), warnings: [disclosure([1])] };
    const split = withDiastereotopicSplit(raw, smiles("CCC(C)O"));
    expect(split.warnings.map((warning) => warning.code)).toEqual([
      NmrWarningCodes.PotentiallyDiastereotopicHydrogens,
      NmrWarningCodes.DiastereotopicSplitEstimated
    ]);
    expect(split.warnings[0]).toBe(raw.warnings[0]);
  });
});

/** X–C=Y–Z drawn flat; a V2000 molfile from atoms [x, y, z, element] and bond lines. */
function v2000(atoms: readonly (readonly [number, number, number, string])[], bonds: readonly string[], chiral = false): ChemicalStructureInput {
  const atomLine = ([x, y, z, element]: readonly [number, number, number, string]) =>
    `${x.toFixed(4).padStart(10)}${y.toFixed(4).padStart(10)}${z.toFixed(4).padStart(10)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`;
  const counts = `${String(atoms.length).padStart(3)}${String(bonds.length).padStart(3)}  0  0  ${chiral ? 1 : 0}  0  0  0  0  0999 V2000`;
  return { format: "molfile-v2000", value: ["", "  test", "", counts, ...atoms.map(atomLine), ...bonds, "M  END", ""].join("\n") };
}

/** A 3D conformer of (S)-2-butanol with every hydrogen (from the game's unusualStructures.ts). */
const BUTANOL_3D_ATOMS = [
  [5.6061, -1.7181, -3.2743, "C"], [5.6702, -2.5291, -1.9538, "C"], [6.6675, -3.7106, -2.098, "C"],
  [6.6597, -4.5683, -0.806, "C"], [7.9935, -3.1894, -2.3309, "O"], [6.5692, -1.3186, -3.51, "H"],
  [5.2888, -2.3606, -4.0709, "H"], [4.9128, -0.9094, -3.1766, "H"], [5.9751, -1.8848, -1.1572, "H"],
  [4.6912, -2.9052, -1.7331, "H"], [6.3736, -4.3192, -2.9286, "H"], [7.3581, -5.376, -0.8978, "H"],
  [6.9334, -3.9595, 0.0309, "H"], [5.6794, -4.9692, -0.6427, "H"], [8.6193, -3.8984, -2.4965, "H"]
] as const;
const BUTANOL_3D_BONDS = [[1, 2], [2, 3], [3, 4], [3, 5], [1, 6], [1, 7], [1, 8], [2, 9], [2, 10], [3, 11], [4, 12], [4, 13], [4, 14], [5, 15]];
const butanol3d = (wedge: boolean) => v2000(
  BUTANOL_3D_ATOMS,
  BUTANOL_3D_BONDS.map(([from, to]) => `${String(from).padStart(3)}${String(to).padStart(3)}  1  ${wedge && from === 3 && to === 5 ? 1 : 0}  0  0  0`),
  wedge
);

/** 2-butanol as a flat molfile (V2000 or V3000) whose header line marks it 3D; every z is still 0. */
function butanolMarked3d(format: "molfile-v2000" | "molfile-v3000"): ChemicalStructureInput {
  const molecule = OCL.Molecule.fromSmiles("CCC(C)O");
  molecule.inventCoordinates();
  const lines = (format === "molfile-v2000" ? molecule.toMolfile() : molecule.toMolfileV3()).split("\n");
  // Header line 2, dimension code in columns 21–22, as RDKit writes it for a conformer.
  lines[1] = "     RDKit          3D";
  return { format, value: lines.join("\n") };
}

describe("diastereotopic split: no split for unusual inputs", () => {
  const skipped = { code: NmrWarningCodes.DiastereotopicSplitSkipped, severity: "info", message: DIASTEREOTOPIC_SPLIT_SKIPPED_MESSAGE };

  it.each([
    ["3D coordinates", butanol3d(false)],
    ["3D coordinates with a wedge and the chiral flag", butanol3d(true)],
    ["an isotope label (13C)", smiles("C[13CH2]C(C)O")],
    ["deuterium", smiles("[2H]C(C)C(C)O")],
    ["more than one molecule", smiles("CCC(C)O.CCO")],
    // Annotations OpenChemLib discards on parsing: the source text itself must decline them.
    ["a CXSMILES AND group (&1)", smiles("CC[C@H](C)O |&1:2|")],
    ["a CXSMILES OR group (o1)", smiles("CC[C@H](C)O |o1:2|")],
    ["CXSMILES conformer coordinates with a nonzero z", smiles("CCC(C)O |(0,0,0;1.5,0,0;2.2,1.3,0.4;3.7,1.3,0;1.5,2.5,0)|")],
    ["a V2000 molfile marked 3D with planar coordinates", butanolMarked3d("molfile-v2000")],
    ["a V3000 molfile marked 3D with planar coordinates", butanolMarked3d("molfile-v3000")]
  ])("does not split 2-butanol drawn with %s, and says so once", (_name, structure) => {
    const molecule = structure.format === "smiles" ? OCL.Molecule.fromSmiles(structure.value) : OCL.Molecule.fromMolfile(structure.value);
    molecule.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
    // The CH2 carbon of the 2-butanol part, in this structure's own indexing.
    let ch2 = -1;
    for (let atom = 0; atom < molecule.getAtoms() && ch2 < 0; atom++) {
      if (molecule.getAtomicNo(atom) !== 6 || molecule.getAllHydrogens(atom) !== 2) continue;
      for (let index = 0; index < molecule.getConnAtoms(atom); index++) {
        const neighbour = molecule.getConnAtom(atom, index);
        if (molecule.getConnAtoms(neighbour) === 3) ch2 = atom;
      }
    }
    expect(ch2).toBeGreaterThanOrEqual(0);
    const raw = result([resonanceOn(`h-${ch2}`, [ch2], 1.42, 2)]);
    const split = withDiastereotopicSplit(raw, structure);
    expect(split.resonances).toBe(raw.resonances);
    expect(split.warnings).toEqual([skipped]);
  });

  it("reads the source text for what OpenChemLib discards, and still splits the plain forms", () => {
    // OpenChemLib parses each of these to the same flat, absolute molecule: only the text tells them apart.
    for (const value of ["CC[C@H](C)O |&1:2|", "CC[C@H](C)O |o1:2|", "CC[C@H](C)O |&1:2,o2:3|", "CC[C@H](C)O |r|", "CCC(C)O |(0,0,0;1,0,-0.2;2,0,0;3,0,0;4,0,0)|"]) {
      const molecule = OCL.Molecule.fromSmiles(value);
      for (let atom = 0; atom < molecule.getAllAtoms(); atom++) expect(molecule.getAtomZ(atom), value).toBe(0);
      expect(isPlainSource(smiles(value)), value).toBe(false);
      expect(findDiastereotopicSites(smiles(value)).size, value).toBe(0);
    }
    expect(isPlainSource(butanolMarked3d("molfile-v2000"))).toBe(false);
    expect(isPlainSource(butanolMarked3d("molfile-v3000"))).toBe(false);
    // Plain forms: no extension, an absolute group, flat coordinates, a molfile marked 2D.
    const molecule = OCL.Molecule.fromSmiles("CCC(C)O");
    molecule.inventCoordinates();
    const marked2d = molecule.toMolfile().split("\n");
    marked2d[1] = "     RDKit          2D";
    for (const structure of [
      smiles("CC[C@H](C)O"),
      smiles("CC[C@H](C)O |a:2|"),
      smiles("CCC(C)O |(0,0,0;1,0,0;2,0,0;3,0,0;4,0,0)|"),
      { format: "molfile-v2000", value: marked2d.join("\n") } as const,
      { format: "molfile-v3000", value: molecule.toMolfileV3() } as const
    ]) {
      expect(isPlainSource(structure), structure.value).toBe(true);
      expect([...findDiastereotopicSites(structure).keys()], structure.value).toEqual([1]);
    }
  });

  it("reads a molfile's dimension code, not a \"3D\" in its program name (V2000 and V3000)", () => {
    const molecule = OCL.Molecule.fromSmiles("CCC(C)O");
    molecule.inventCoordinates();
    // Header line 2: user initials (2), program (8, here containing "3D"), date and time (10), dimension code.
    const withHeader = (format: "molfile-v2000" | "molfile-v3000", dimension: string): ChemicalStructureInput => {
      const lines = (format === "molfile-v2000" ? molecule.toMolfile() : molecule.toMolfileV3()).split("\n");
      lines[1] = `  Dsgn 3D 1212261051${dimension}`;
      return { format, value: lines.join("\n") };
    };
    for (const format of ["molfile-v2000", "molfile-v3000"] as const) {
      expect(isPlainSource(withHeader(format, "2D")), `${format} 2D`).toBe(true);
      expect([...findDiastereotopicSites(withHeader(format, "2D")).keys()], `${format} 2D`).toEqual([1]);
      expect(isPlainSource(withHeader(format, "3D")), `${format} 3D`).toBe(false);
      expect(findDiastereotopicSites(withHeader(format, "3D")).size, `${format} 3D`).toBe(0);
      // No dimension code: a "3D" token anywhere in the line remains a doubt, and a doubt declines.
      expect(isPlainSource(withHeader(format, "")), `${format} no code`).toBe(false);
    }
  });

  it("does not split a drawing with a V3000 enhanced stereo AND/OR group", () => {
    const molecule = OCL.Molecule.fromSmiles("C[C@H](O)C[C@@H](C)O");
    molecule.inventCoordinates();
    expect(findDiastereotopicSites({ format: "molfile-v3000", value: molecule.toMolfileV3() }).size).toBe(1);
    for (const type of [OCL.Molecule.cESRTypeAnd, OCL.Molecule.cESRTypeOr]) {
      const grouped = molecule.getCompactCopy();
      grouped.ensureHelperArrays(OCL.Molecule.cHelperParities);
      for (let atom = 0; atom < grouped.getAtoms(); atom++) if (grouped.isAtomStereoCenter(atom)) grouped.setAtomESR(atom, type, 0);
      const text = grouped.toMolfileV3();
      expect(text, String(type)).toMatch(/MDLV30\/STE(RAC|REL)\d/);
      expect(findDiastereotopicSites({ format: "molfile-v3000", value: text }).size, String(type)).toBe(0);
    }
  });

  it("does not split, and says so once, when the analysis would need more than eight stereoisomers", () => {
    // Four undrawn stereocentres: 16 fills. Atom 9 is the CH2.
    const raw = result([resonanceOn("h-9", [9], 1.5, 2)]);
    const split = withDiastereotopicSplit(raw, smiles("CC(O)C(O)C(O)C(O)CC"));
    expect(split.resonances).toEqual(raw.resonances);
    expect(split.warnings).toEqual([skipped]);
    // Three undrawn centres (eight fills) are still analysed.
    const eight = withDiastereotopicSplit(result([resonanceOn("h-1", [1], 1.5, 2)]), smiles("CCC(O)C(O)C(O)C"));
    expect(eight.warnings.some((warning) => warning.code === skipped.code)).toBe(false);
  });

  it("says nothing when a skipped structure has no CH2 resonance that could have split", () => {
    const raw = result([resonanceOn("h-0", [0], 0.9, 3)]);
    expect(withDiastereotopicSplit(raw, smiles("CCC(C)O.CCO"))).toBe(raw);
  });

  it.each([49, 99])("returns at once for %i heavy atoms with undrawn stereocentres, without splitting", (heavy) => {
    const value = `CC(O)${"C".repeat(heavy - 6)}C(C)O`;
    expect(OCL.Molecule.fromSmiles(value).getAtoms()).toBe(heavy);
    const ids = vi.spyOn(OCL.Molecule.prototype, "getDiastereotopicAtomIDs");
    try {
      const raw = result([resonanceOn("h-3", [3], 1.4, 2)], "chemdraft.gnn-hose");
      const started = performance.now();
      const split = withDiastereotopicSplit(raw, smiles(value));
      expect(performance.now() - started).toBeLessThan(500);
      expect(ids).not.toHaveBeenCalled();
      expect(split.resonances).toEqual(raw.resonances);
      expect(split.warnings.filter((warning) => warning.code === skipped.code)).toHaveLength(1);
    } finally {
      ids.mockRestore();
    }
  });

  it("leaves the result as it was when the structure cannot be parsed", () => {
    const raw = result([resonanceOn("h-1", [1], 1.42, 2)]);
    expect(withDiastereotopicSplit(raw, { format: "molfile-v2000", value: "not a molfile" })).toBe(raw);
  });
});

describe("diastereotopic split: couplings", () => {
  it("couples a split ring CH2 hydrogen to the now-distinct hydrogen of its equivalent neighbour (methylcyclopropane)", () => {
    expect(splitCarbons("CC1CC1").map((site) => site.atom)).toEqual([2, 3]);
    const raw = result([resonanceOn("h-0", [0], 1.05, 3), resonanceOn("h-1", [1], 0.65, 1), resonanceOn("h-2", [2, 3], 0.3, 2)]);
    const pair = withDiastereotopicSplit(raw, smiles("CC1CC1")).resonances.filter(isSplit);
    expect(pair).toHaveLength(2);
    for (const item of pair) {
      // Geminal partner, the CH, and the other-half H on the other ring CH2 (its same-half H is equivalent).
      expect(item.multiplet?.label).toBe("dt");
      expect(item.multiplet?.couplings.map(({ jHz, partnerCount }) => [jHz, partnerCount])).toEqual([[SPLIT_J_HZ.geminalSp3, 1], [7, 2]]);
    }
  });

  it("keeps 2-butanol's split CH2 coupled to the CH3 and the CH, with partner counts, and the CH multiplet unchanged", () => {
    const raw = result([
      resonanceOn("h-0", [0], 0.95, 3), resonanceOn("h-1", [1], 1.42, 2), resonanceOn("h-2", [2], 3.64, 1), resonanceOn("h-3", [3], 1.15, 3)
    ]);
    const split = withDiastereotopicSplit(raw, smiles("CCC(C)O"));
    for (const item of split.resonances.filter(isSplit)) {
      expect(item.multiplet?.label).toBe("m");
      // Geminal (one partner on C1), then the CH3 (three) and the CH (one) merged at 7 Hz: four partners.
      expect(couplingsOf(item)).toEqual([[14, 1, 1], [7, 4, 0]]);
    }
    expect(split.resonances.find((item) => item.id === "h-2")).toBe(raw.resonances[2]);
  });

  it("drops a labile partner only when labile hydrogens are ignored (2-methyl-1-butanol CH2OH)", () => {
    const raw = result([resonanceOn("h-4", [4], 3.45, 2)]);
    const ignored = withDiastereotopicSplit(raw, smiles("CCC(C)CO"));
    expect(couplingsOf(ignored.resonances[0])).toEqual([[14, 1, 4], [7, 1, 2]]);
    const kept = withDiastereotopicSplit(raw, smiles("CCC(C)CO"), { ignoreLabileHydrogens: false });
    expect(couplingsOf(kept.resonances[0])).toEqual([[14, 1, 4], [7, 2, 2]]);
  });

  it("points each coupling at its partner carbon (propene)", () => {
    const raw = result([resonanceOn("h-0", [0], 5.1, 2), resonanceOn("h-1", [1], 5.77, 1), resonanceOn("h-2", [2], 1.67, 3)]);
    const [a, b, vinyl] = withDiastereotopicSplit(raw, smiles("C=CC")).resonances;
    expect(couplingsOf(vinyl)).toEqual([[17, 1, 0], [10, 1, 0], [7, 3, 2]]);
    expect(couplingsOf(a)).toEqual([[17, 1, 1], [1.5, 1, 0]]);
    expect(couplingsOf(b)).toEqual([[10, 1, 1], [1.5, 1, 0]]);
  });
});

describe("diastereotopic split: only an unsplit two-proton pair is split", () => {
  it("gives two signals of two protons each for the equivalent =CH2 pair of 1,3-butadiene", () => {
    expect(splitCarbons("C=CC=C").map((site) => site.atom)).toEqual([0, 3]);
    const raw = result([resonanceOn("h-0", [0, 3], 5.1, 2), resonanceOn("h-1", [1, 2], 6.3, 1)]);
    const halves = withDiastereotopicSplit(raw, smiles("C=CC=C")).resonances.filter(isSplit);
    expect(halves.map((item) => item.equivalentNuclei)).toEqual([2, 2]);
    expect(halves.map((item) => item.atomRefs.map((ref) => ref.equivalentCount))).toEqual([[1, 1], [1, 1]]);
  });

  const butanolCh2 = (over: Partial<NmrResonance>): NmrPredictionResult => result([{ ...resonanceOn("h-1", [1], 1.42, 2), ...over }]);

  it("splits a pair whose per-atom count is missing only when equivalentNuclei says two per carbon", () => {
    const counted = butanolCh2({ atomRefs: [{ sourceAtomIndex: 1, element: "H" }], equivalentNuclei: 2 });
    expect(withDiastereotopicSplit(counted, smiles("CCC(C)O")).resonances.filter(isSplit)).toHaveLength(2);
  });

  it.each([
    ["a missing per-atom count with equivalentNuclei 1", { atomRefs: [{ sourceAtomIndex: 1, element: "H" }], equivalentNuclei: 1 }],
    ["no count at all", { atomRefs: [{ sourceAtomIndex: 1, element: "H" }], equivalentNuclei: undefined }],
    ["equivalentCount 2 but equivalentNuclei 1", { equivalentNuclei: 1 }],
    ["equivalentCount 1", { atomRefs: [{ sourceAtomIndex: 1, element: "H", equivalentCount: 1 }], equivalentNuclei: 1 }]
  ])("leaves a CH2 resonance with %s unchanged", (_name, over) => {
    const raw = butanolCh2(over as Partial<NmrResonance>);
    expect(isUnsplitPairCount(raw.resonances[0])).toBe(false);
    const split = withDiastereotopicSplit(raw, smiles("CCC(C)O"));
    expect(split.resonances).toEqual(raw.resonances);
    expect(split.warnings.map((warning) => warning.code)).not.toContain(NmrWarningCodes.DiastereotopicSplitEstimated);
  });

  it("keeps two individually predicted protons on one CH2 as two signals, not four", () => {
    const proton = (id: string, deltaPpm: number): NmrResonance => ({
      ...resonanceOn(id, [1], deltaPpm, 1),
      atomRefs: [{ sourceAtomIndex: 1, element: "H" }],
      equivalentNuclei: 1
    });
    const raw = result([proton("h-1a", 1.5), proton("h-1b", 1.35)]);
    expect(NmrPredictionResultSchema.safeParse(raw).success).toBe(true);
    const split = withDiastereotopicSplit(raw, smiles("CCC(C)O"));
    expect(split.resonances).toEqual(raw.resonances);
    expect(split.resonances.reduce((sum, item) => sum + (item.equivalentNuclei ?? 0), 0)).toBe(2);
  });
});

describe("diastereotopic split: the halves average to the reported mean", () => {
  it.each([
    [1.42, SPLIT_GAP_PPM.sp3OneBond],
    [5.38, SPLIT_GAP_PPM.terminalAlkene],
    [0.3, SPLIT_GAP_PPM.sp3Distant],
    [1.2345675, SPLIT_GAP_PPM.sp3OneBond],
    [2.0000005, SPLIT_GAP_PPM.sp3RingOnly],
    [3.14159265, SPLIT_GAP_PPM.sp3TwoBonds]
  ])("mean %f, gap %f", (mean, gap) => {
    const [a, b] = splitShifts(mean, gap);
    expect(Math.abs((a + b) / 2 - mean)).toBeLessThan(1e-12);
    expect(a - b).toBeCloseTo(gap, 9);
    // A mean on the 1e-6 grid gives halves on it too (no floating-point noise such as 1.3199999…).
    if (Math.round(mean * 1e6) / 1e6 === mean) {
      expect([a, b].map((value) => Math.round(value * 1e6) / 1e6)).toEqual([a, b]);
      expect(Math.round(((a + b) / 2) * 1e6) / 1e6).toBe(mean);
    }
  });

  it("keeps an off-grid mean where rounding each half on its own would move it", () => {
    const mean = 1.2345675;
    const naive = [mean + 0.1, mean - 0.1].map((value) => Math.round(value * 1e6) / 1e6);
    expect(Math.abs((naive[0] + naive[1]) / 2 - mean)).toBeGreaterThan(1e-7);
    const raw = result([resonanceOn("h-1", [1], mean, 2)]);
    const halves = withDiastereotopicSplit(raw, smiles("CCC(C)O")).resonances.filter(isSplit);
    expect(halves).toHaveLength(2);
    expect(halves[0].diastereotopicSplit?.meanPpm).toBe(mean);
    expect(Math.abs((halves[0].deltaPpm + halves[1].deltaPpm) / 2 - mean)).toBeLessThan(1e-12);
  });
});
