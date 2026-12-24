import { createHash } from "node:crypto";
import * as OCL from "openchemlib";
import { describe, expect, it } from "vitest";

import { determineAnalysisStatus } from "../application/determineAnalysisStatus";
import type { NmrPredictionResult } from "../domain/contracts";
import { firstOrderLines } from "../domain/firstOrderCoupling";
import { NmrWarningCodes } from "../domain/warnings";
import { collectProtonEnvironments } from "../providers/fixture/fixtureEnvironment";
import { FixtureHosePredictor } from "../providers/fixture/FixtureHosePredictor";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { prepareProductionLookup, productionEnvironmentCodes } from "../providers/ocl/productionLookup";
import { estimateProtonIncrement } from "../providers/ocl/incrementEstimator";
import { estimateCarbonShiftWithApplicability } from "../providers/ocl/functionalGroupFallback";
import { protonCount } from "../providers/ocl/hydrogenIsotopes";

// ChemDraft canvas-style V2000: planar coordinates, Kekule bonds, implicit ordinary H,
// and explicit H atoms with M ISO mass 2. Deliberately not serialized through OCL.
function hostMolfile(elements: string[], bonds: number[][], deuteriums: number[] = []) {
  const field = (value: number) => String(value).padStart(3);
  return [
    "Host isotope regression", "  ChemDraft  2D", "",
    `${field(elements.length)}${field(bonds.length)}  0  0  0  0            999 V2000`,
    ...elements.map((element, atom) =>
      `${(atom * 1.4).toFixed(4).padStart(10)}    0.0000    0.0000 ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`),
    ...bonds.map(([a, b, order]) => `${field(a)}${field(b)}${field(order)}  0  0  0  0`),
    ...(deuteriums.length ? [`M  ISO${field(deuteriums.length)}${deuteriums.map((atom) => `${String(atom).padStart(4)}   2`).join("")}`] : []),
    "M  END"
  ].join("\n");
}

const ethanol = hostMolfile(["C", "C", "O"], [[1, 2, 1], [2, 3, 1]]);
const ethanolOD = hostMolfile(["C", "C", "O", "H"], [[1, 2, 1], [2, 3, 1], [3, 4, 1]], [4]);
const methanolCD3 = hostMolfile(["C", "O", "H", "H", "H"],
  [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]], [3, 4, 5]);
const methylamineNHD = hostMolfile(["C", "N", "H"], [[1, 2, 1], [2, 3, 1]], [3]);
const ring = [[1, 2, 2], [2, 3, 1], [3, 4, 2], [4, 5, 1], [5, 6, 2], [6, 1, 1]];
const benzene = hostMolfile(Array(6).fill("C"), ring);
const benzeneD5 = hostMolfile([...Array(6).fill("C"), ...Array(5).fill("H")],
  [...ring, [2, 7, 1], [3, 8, 1], [4, 9, 1], [5, 10, 1], [6, 11, 1]], [7, 8, 9, 10, 11]);
const predictor = new OclHosePredictor({ now: () => "t" });
const fallback = new OclHosePredictor({ database: { provenance: predictor.provenance, entries: {} } });
const options = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: false };

function predict(value: string, provider = predictor) {
  return provider.predict({ structure: { format: "molfile-v2000", value },
    nuclei: ["1H", "13C"], options, sourceFingerprint: "regression" });
}

function protons(result: NmrPredictionResult) {
  return result.resonances.filter((resonance) => resonance.nucleus === "1H");
}

function assertFirstOrderDisclosure(result: NmrPredictionResult) {
  expect(determineAnalysisStatus(result)).toBe("partial");
  expect(result.warnings.map((warning) => warning.code)).not.toContain(NmrWarningCodes.IsotopeNotSupported);
  expect(result.warnings.find((warning) => warning.code === NmrWarningCodes.DeuteriumShiftNotModelled))
    .toMatchObject({ message: expect.stringContaining("treated as hydrogen for database environment matching and rule estimates") });
  expect(result.warnings.find((warning) => warning.code === NmrWarningCodes.DeuteriumShiftNotModelled)?.message)
    .toContain("isotope shifts are not modelled (first-order)");
}

describe("deuterated host molfile environments", () => {
  it("CH3CH2OD keeps both C–H environments and drops only OH", async () => {
    const plain = await predict(ethanol);
    const result = await predict(ethanolOD);
    expect(protons(plain).map((r) => r.equivalentNuclei).sort()).toEqual([1, 2, 3]);
    expect(protons(result)).toHaveLength(2);
    expect(protons(result).map((r) => r.equivalentNuclei).sort()).toEqual([2, 3]);
    for (const host of [0, 1]) {
      const atHost = (prediction: NmrPredictionResult) => protons(prediction).find((r) =>
        r.atomRefs.some((ref) => ref.sourceAtomIndex === host))!;
      expect(atHost(result)).toBeDefined();
      expect(Math.abs(atHost(result).deltaPpm - atHost(plain).deltaPpm)).toBeLessThan(0.01);
      expect(atHost(result).source).toBe(atHost(plain).source);
      expect(atHost(result).atomRefs).toEqual(atHost(plain).atomRefs);
    }
    expect(protons(result).flatMap((r) => r.atomRefs.map((ref) => ref.sourceAtomIndex)).sort()).toEqual([0, 1]);
    expect(protons(result).map((r) => r.deltaPpm)).toEqual([1.09, 3.5]);
    expect(protons(result).map((r) => r.multiplet)).toEqual([
      { label: "t", couplings: [{ jHz: 7, partnerCount: 2, kind: "vicinal", toAtomIndex: 1 }] },
      { label: "q", couplings: [{ jHz: 7, partnerCount: 3, kind: "vicinal", toAtomIndex: 0 }] }
    ]);
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumCouplingNotShown))
      .toMatchObject({ atomIndices: [1], message: expect.stringContaining("H–D coupling not shown") });
    expect(result.warnings.map((w) => w.code)).not.toContain(NmrWarningCodes.CarbonDeuteriumSplittingNotModelled);
    assertFirstOrderDisclosure(result);
  });

  it("CD3OH has no ¹H estimate at CD3 but keeps the real OH estimate and its diagnostic", async () => {
    const result = await predict(methanolCD3);
    const plain = await predict(hostMolfile(["C", "O"], [[1, 2, 1]]));
    expect(protons(result)).toHaveLength(1);
    expect(protons(result)[0]).toMatchObject({
      source: "typical-estimate", estimateKind: "on-O/other", equivalentNuclei: 1
    });
    expect(protons(result)[0].range).toBeDefined();
    expect(protons(result)[0].basis).toBeTruthy();
    expect(protons(result)[0].atomRefs.map((ref) => ref.sourceAtomIndex)).toEqual([1]);
    const unmatchedOH = plain.warnings.find((warning) =>
      warning.code === NmrWarningCodes.NoFragmentMatch && warning.atomIndices?.includes(1));
    expect(unmatchedOH).toBeDefined();
    expect(result.warnings.find((warning) =>
      warning.code === NmrWarningCodes.NoFragmentMatch && warning.atomIndices?.includes(1))).toEqual(unmatchedOH);
    expect(result.warnings.map((w) => w.code)).not.toContain(NmrWarningCodes.DeuteriumCouplingNotShown);
    assertFirstOrderDisclosure(result);
  });

  it("CD3OH predicts the methyl carbon without C–D splitting", async () => {
    const result = await predict(methanolCD3);
    const plain = await predict(hostMolfile(["C", "O"], [[1, 2, 1]]));
    expect(protons(result).some((r) => r.atomRefs.some((ref) => ref.sourceAtomIndex === 0))).toBe(false);
    const carbons = result.resonances.filter((r) => r.nucleus === "13C");
    expect(carbons).toHaveLength(1);
    expect(carbons[0].deltaPpm).toBe(plain.resonances.find((r) => r.nucleus === "13C")?.deltaPpm);
    expect(carbons[0].equivalentNuclei).toBe(1);
    expect(carbons[0].multiplet).toBeUndefined();
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.CarbonDeuteriumSplittingNotModelled))
      .toMatchObject({ atomIndices: [0], message: expect.stringContaining("C–D splitting and isotope shifts are not modelled") });
    assertFirstOrderDisclosure(result);
  });

  it("C6D5H retains one benzene-like proton with estimated ortho H–D coupling and all six carbons", async () => {
    const result = await predict(benzeneD5);
    const plain = await predict(benzene);
    expect(protons(result)).toHaveLength(1);
    const proton = protons(result)[0];
    expect(proton.equivalentNuclei).toBe(1);
    expect(proton.atomRefs).toMatchObject([{ sourceAtomIndex: 0, equivalentCount: 1 }]);
    expect(proton.deltaPpm).toBe(protons(plain)[0].deltaPpm);
    expect(proton.deltaPpm).toBeGreaterThan(7);
    expect(proton.deltaPpm).toBeLessThan(8);
    expect(proton.deltaPpm).toBeCloseTo(7.36, 2);
    expect(proton.multiplet).toMatchObject({ label: "quint", couplings: [
      { partnerNucleus: "2H", kind: "aromatic-ortho", partnerCount: 2, jHz: 7.8 * 0.1535 }
    ] });
    expect(firstOrderLines(proton.multiplet!.couplings).map((line) => Math.round(line.intensity * 9)))
      .toEqual([1, 2, 3, 2, 1]);
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumShiftNotModelled)?.message)
      .toContain("H–D couplings are typical first-order estimates");
    expect(result.warnings.map((w) => w.code)).not.toContain(NmrWarningCodes.DeuteriumCouplingNotShown);
    // The quintet holds only the two ortho D. The two meta D (⁴J) and the para D (⁵J) are not
    // computed (coupling.ts adds meta coupling for ordinary H only), so the shown pattern must
    // carry a notice saying those splittings are missing.
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumLongRangeCouplingNotShown))
      .toMatchObject({ atomIndices: [0], message: expect.stringContaining("aromatic meta or para") });
    const carbons = result.resonances.filter((r) => r.nucleus === "13C");
    expect(carbons.reduce((sum, r) => sum + r.equivalentNuclei, 0)).toBe(6);
    expect(carbons.flatMap((r) => r.atomRefs.map((ref) => ref.sourceAtomIndex)).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    for (const carbon of carbons) expect(carbon.deltaPpm).toBe(plain.resonances.find((r) => r.nucleus === "13C")?.deltaPpm);
    assertFirstOrderDisclosure(result);
  });

  it("matches the unlabelled ethanol serialization baseline", async () => {
    const result = await predict(ethanol);
    expect(createHash("sha256").update(JSON.stringify(result)).digest("hex"))
      .toBe("b3cb0f3c3c4872044feb1e0975de34ca6fce2e7482c97b37ab431bc6297055fd");
  });

  it("CH3NHD retains the methyl shift byte for byte and estimates its one remaining NH", async () => {
    const result = await predict(methylamineNHD);
    const before = await new OclHosePredictor({ now: () => "t", typicalEstimates: false }).predict({
      structure: { format: "molfile-v2000", value: methylamineNHD },
      nuclei: ["1H", "13C"], options, sourceFingerprint: "regression"
    });
    const plain = await predict(hostMolfile(["C", "N"], [[1, 2, 1]]));
    expect(protons(result).map((r) => r.deltaPpm)).toEqual(protons(plain).map((r) => r.deltaPpm));
    expect(protons(result)[0]).toEqual(protons(before)[0]);
    expect(protons(result).map((r) => r.equivalentNuclei)).toEqual([3, 1]);
    expect(protons(result)[1]).toMatchObject({ source: "typical-estimate", estimateKind: "on-N/other" });
    expect(protons(result)[1].range).toEqual(protons(plain)[1].range);
    expect(protons(result)[1].basis).toBe(protons(plain)[1].basis);
    const molecule = OCL.Molecule.fromMolfile(methylamineNHD);
    molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
    expect(protonCount(molecule, 1)).toBe(1);
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.NoFragmentMatch && w.atomIndices?.includes(1)))
      .toEqual(plain.warnings.find((w) => w.code === NmrWarningCodes.NoFragmentMatch && w.atomIndices?.includes(1)));
    expect(protons(result).find((r) => r.atomRefs[0].sourceAtomIndex === 0)?.multiplet)
      .toMatchObject({ label: "d", couplings: [{ partnerCount: 1 }] });
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumCouplingNotShown)?.atomIndices)
      .toEqual([0]);
    assertFirstOrderDisclosure(result);
  });

  it("matches a literal molfile D label the same way as H with M ISO 2", async () => {
    const literalD = hostMolfile(["C", "C", "O", "D"], [[1, 2, 1], [2, 3, 1], [3, 4, 1]]);
    expect(await predict(literalD)).toEqual(await predict(ethanolOD));
  });

  it("warns for omitted geminal coupling, excluding shown vicinal coupling and more distant protons", async () => {
    const result = await predict(hostMolfile(["C", "C", "O", "H"],
      [[1, 2, 1], [2, 3, 1], [1, 4, 1]], [4])); // CH2DCH2OH
    expect(protons(result).map((r) => r.equivalentNuclei).sort()).toEqual([1, 2, 2]);
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumCouplingNotShown)?.atomIndices)
      .toEqual([0]);
    expect(protons(result).find((r) => r.atomRefs[0].sourceAtomIndex === 1)?.multiplet?.couplings)
      .toContainEqual(expect.objectContaining({ partnerNucleus: "2H", partnerCount: 1, jHz: 7 * 0.1535 }));
  });

  it("keeps isotopomer equivalence classes distinct and excludes D from H–H splitting", async () => {
    const result = await predict(hostMolfile(["C", "C", "H", "H"],
      [[1, 2, 1], [2, 3, 1], [2, 4, 1]], [3, 4])); // CH3CHD2
    expect(protons(result).map((r) => r.equivalentNuclei).sort()).toEqual([1, 3]);
    expect(protons(result).find((r) => r.atomRefs[0].sourceAtomIndex === 0)?.multiplet)
      .toMatchObject({ label: "dquint", couplings: [
        { partnerCount: 1, jHz: 7 },
        { partnerNucleus: "2H", partnerCount: 2, jHz: 7 * 0.1535 }
      ] });
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumCouplingNotShown)?.atomIndices)
      .toEqual([1]);
    const fullyDeuterated = await predict(hostMolfile(["C", "C", "H", "H", "H"],
      [[1, 2, 1], [2, 3, 1], [2, 4, 1], [2, 5, 1]], [3, 4, 5])); // CH3CD3
    expect(protons(fullyDeuterated)).toHaveLength(1);
    expect(protons(fullyDeuterated)[0]).toMatchObject({ equivalentNuclei: 3, multiplet: {
      label: "sept", couplings: [{ partnerNucleus: "2H", partnerCount: 3, jHz: 7 * 0.1535 }]
    } });
    expect(fullyDeuterated.warnings.map((w) => w.code)).not.toContain(NmrWarningCodes.DeuteriumCouplingNotShown);
  });

  it("discloses D four bonds away as long-range, not as a geminal/vicinal omission", async () => {
    const result = await predict(hostMolfile(["C", "C", "C", "C", "O", "H"],
      [[1, 2, 1], [2, 3, 1], [2, 4, 1], [2, 5, 1], [5, 6, 1]], [6])); // (CH3)3COD
    expect(protons(result).reduce((sum, r) => sum + r.equivalentNuclei, 0)).toBe(9);
    expect(result.warnings.map((w) => w.code)).not.toContain(NmrWarningCodes.DeuteriumCouplingNotShown);
    // H–C–C–O–D is a ⁴J path the model does not compute: the methyl singlet carries that notice.
    expect(result.warnings.find((w) => w.code === NmrWarningCodes.DeuteriumLongRangeCouplingNotShown)?.atomIndices)
      .toEqual([0, 2, 3]);
    assertFirstOrderDisclosure(result);
  });

  it("emits the C–D warning only for 13C requests and the H–D warning only for 1H", async () => {
    for (const nuclei of [["1H"], ["13C"]] as const) {
      const result = await predictor.predict({ structure: {
        format: "molfile-v2000", value: hostMolfile(["C", "H"], [[1, 2, 1]], [2]) // CH3D: omitted geminal H–D
      },
        nuclei: [...nuclei], options, sourceFingerprint: "regression" });
      expect(result.warnings.some((w) => w.code === NmrWarningCodes.CarbonDeuteriumSplittingNotModelled))
        .toBe(nuclei[0] === "13C");
      expect(result.warnings.some((w) => w.code === NmrWarningCodes.DeuteriumCouplingNotShown))
        .toBe(nuclei[0] === "1H");
    }
  });

  it.each([["CH3CH2OD", ethanolOD], ["CD3OH", methanolCD3], ["C6D5H", benzeneD5], ["CH3NHD", methylamineNHD]])
  ("matches database codes and rule applicability as if each D were H: %s", (_name, molfile) => {
    const original = OCL.Molecule.fromMolfile(molfile);
    original.ensureHelperArrays(OCL.Molecule.cHelperRings);
    const parent = original.getCompactCopy();
    for (let atom = 0; atom < parent.getAllAtoms(); atom += 1) {
      if (parent.getAtomicNo(atom) === 1) parent.setAtomMass(atom, 0);
    }
    parent.removeExplicitHydrogens();
    const deuterated = prepareProductionLookup(original);
    const hydrogenated = prepareProductionLookup(parent);
    for (let atom = 0; atom < parent.getAllAtoms(); atom += 1) {
      if (parent.getAtomicNo(atom) === 1) continue;
      expect(productionEnvironmentCodes(deuterated, "1H", atom)).toEqual(productionEnvironmentCodes(hydrogenated, "1H", atom));
      for (const estimate of [estimateProtonIncrement, estimateCarbonShiftWithApplicability]) {
        expect(estimate(deuterated._shiftMolecule, deuterated._inputToShift[atom])).toEqual(estimate(parent, atom));
      }
    }
  });

  it("falls back to the same C–H and carbon estimates when the database has no match for CH3CH2OD", async () => {
    const plain = await predict(ethanol, fallback);
    const before = await predict(ethanolOD, new OclHosePredictor({
      database: { provenance: predictor.provenance, entries: {} }, typicalEstimates: false
    }));
    const result = await predict(ethanolOD, fallback);
    expect(result.resonances).toEqual(before.resonances);
    expect(protons(result)).toHaveLength(2);
    expect(protons(result).map((r) => r.deltaPpm).sort())
      .toEqual(protons(plain).filter((r) => r.atomRefs[0].sourceAtomIndex !== 2).map((r) => r.deltaPpm).sort());
    expect(result.resonances.every((r) => r.source === "rule-estimate")).toBe(true);
    expect(result.resonances.filter((r) => r.nucleus === "13C"))
      .toEqual(plain.resonances.filter((r) => r.nucleus === "13C"));
    assertFirstOrderDisclosure(result);
  });

  it.each([
    ["[13CH3]CO[2H]", 4],
    ["C[15NH][2H]", 3],
    ["CCO[3H]", 4]
  ] as const)(
    "retains rule-refusal diagnostics for other isotopes and estimates only real nuclei: %s", async (smiles, count) => {
      const result = await predict(OCL.Molecule.fromSmiles(smiles).toMolfile(), fallback);
      expect(result.resonances).toHaveLength(count);
      for (const resonance of result.resonances) {
        expect(resonance.source).toBe("typical-estimate");
        expect(resonance.range).toBeDefined();
        expect(resonance.basis).toBeTruthy();
        expect((resonance.equivalentNuclei ?? 0) > 0).toBe(true);
      }
      if (smiles === "CCO[3H]") {
        expect(protons(result).some((r) => r.atomRefs.some((ref) => ref.sourceAtomIndex === 2))).toBe(false);
        const tritiumDiagnostic = result.warnings.find((w) =>
          w.code === NmrWarningCodes.NoFragmentMatch && w.atomIndices?.includes(2));
        expect(tritiumDiagnostic).toBeDefined();
        expect(tritiumDiagnostic?.message).not.toContain("typical-value estimate is shown");
      }
      expect(result.warnings.map((w) => w.code)).toContain(NmrWarningCodes.IsotopeNotSupported);
      expect(result.warnings.some((w) => w.details?.estimateInapplicableReason === "isotopically-labeled-structure"))
        .toBe(true);
      for (const warning of result.warnings.filter((w) =>
        w.code === NmrWarningCodes.NoFragmentMatch && !(smiles === "CCO[3H]" && w.atomIndices?.includes(2)))) {
        expect(warning.message).toContain("typical-value estimate is shown");
        expect(warning.message).not.toMatch(/omitted|no shift is shown/i);
      }
    }
  );
});

describe("fixture provider with deuterium", () => {
  function environments(molfile: string) {
    const molecule = OCL.Molecule.fromMolfile(molfile);
    molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
    return collectProtonEnvironments(molecule);
  }

  it("excludes D from ¹H counts: CD3Cl has no ¹H environment, CH2DCl has two protons", () => {
    const chloromethane = ["C", "Cl", "H", "H", "H"];
    const bonds = [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]];
    expect(environments(hostMolfile(chloromethane, bonds, [3, 4, 5]))).toEqual([]); // CD3Cl
    expect(environments(hostMolfile(chloromethane.slice(0, 3), bonds.slice(0, 2), [3])) // CH2DCl
      .map(({ atomIndex, protonCount: count }) => [atomIndex, count])).toEqual([[0, 2]]);
  });

  it("predicts only the CH3 of acetone-d3 and none of its D", async () => {
    const acetoneD3 = hostMolfile(["C", "C", "O", "C", "H", "H", "H"],
      [[1, 2, 1], [2, 3, 2], [2, 4, 1], [4, 5, 1], [4, 6, 1], [4, 7, 1]], [5, 6, 7]); // CH3C(O)CD3
    const result = await new FixtureHosePredictor({ now: () => "t" }).predict({
      structure: { format: "molfile-v2000", value: acetoneD3 }, nuclei: ["1H"], options, sourceFingerprint: "regression"
    });
    expect(protons(result).map((r) => [r.equivalentNuclei, r.atomRefs])).toEqual([
      [3, [{ sourceAtomIndex: 0, element: "H", equivalentCount: 3 }]]
    ]);
  });
});
