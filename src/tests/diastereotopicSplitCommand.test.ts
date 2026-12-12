// @vitest-environment node
/**
 * The diastereotopic split on the real command path (predictSelectedStructure), for both providers:
 * the bundled GNN (with its HOSE cross-check) and the HOSE lookup alone. The split is one
 * post-processing step in the application layer, so neither provider is changed.
 */
import { readFile } from "node:fs/promises";
import type {
  PluginAnalysisRecordInput,
  PluginCommandContext,
  PluginPanelReport,
  PluginSelectedMolecule
} from "@chemdraft/plugin-api";
import { afterAll, describe, expect, it } from "vitest";

import { predictSelectedStructure, type NmrCommandConfig } from "../application/predictSelectedStructure";
import type { NmrNucleus, NmrPredictionResult, NmrPredictor } from "../domain/contracts";
import { isRuleEstimated } from "../domain/contracts";
import { NmrPredictionResultSchema } from "../domain/schemas";
import { NmrWarningCodes } from "../domain/warnings";
import { DIASTEREOTOPIC_SPLIT_FLAG } from "../providers/diastereotopic";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import { GnnModelRuntime } from "../providers/gnn/runtime";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { SPLIT_HALF_METHOD_LABELS } from "../report/labels";

// ONNX Runtime Web's Node loader sets `global.Worker`; undo it so other test files are unaffected.
const hadWorker = "Worker" in globalThis;
const previousWorker = (globalThis as { Worker?: unknown }).Worker;
afterAll(() => {
  if (hadWorker) (globalThis as { Worker?: unknown }).Worker = previousWorker;
  else delete (globalThis as { Worker?: unknown }).Worker;
});

const readAsset = async (url: URL): Promise<Uint8Array> => new Uint8Array(await readFile(url));

/** `meanMethod`: what the estimator names as the mean's origin. The bare HOSE predictor sets no method label. */
const PROVIDERS: { name: string; predictor: NmrPredictor; meanMethod: string; meanEvidence: string; halfMethod: string }[] = [
  { name: "GNN", predictor: new GnnShiftPredictor({ models: new GnnModelRuntime({ fetchAsset: readAsset }), now: () => "t" }), meanMethod: "GNN prediction", meanEvidence: "gnn", halfMethod: SPLIT_HALF_METHOD_LABELS.gnn },
  { name: "HOSE", predictor: new OclHosePredictor({ now: () => "t" }), meanMethod: "HOSE lookup", meanEvidence: "hose-fragment", halfMethod: SPLIT_HALF_METHOD_LABELS.hose }
];

function makeContext(smiles: string) {
  const molecule: PluginSelectedMolecule = {
    objectId: "m1",
    documentId: "doc1",
    pageId: "p1",
    structureFormat: "smiles",
    structure: smiles,
    sourceFingerprint: `fp-${smiles}`
  };
  const writes: PluginAnalysisRecordInput[] = [];
  const reports: PluginPanelReport[] = [];
  const context = {
    plugin: { id: "org.chemdraft.nmr.predictor", name: "NMR", version: "0", permissions: [] },
    documents: {},
    selection: { getSelection: async () => ({ objectIds: [molecule.objectId], molecules: [molecule] }) },
    analysis: {
      write: async (input: PluginAnalysisRecordInput) => {
        writes.push(input);
        return { ...input, id: "rec", pluginId: "org.chemdraft.nmr.predictor", createdAt: "t" } as never;
      },
      list: async () => [],
      getLatest: async () => undefined
    },
    panels: { showReport: async (_panelId: string, report: PluginPanelReport) => void reports.push(report) },
    hasPermission: () => true,
    requirePermission: () => undefined
  } as unknown as PluginCommandContext;
  return { context, writes, reports };
}

async function run(predictor: NmrPredictor, smiles: string, config: Partial<NmrCommandConfig> & { nuclei: readonly NmrNucleus[] }) {
  const { context, writes, reports } = makeContext(smiles);
  const outcome = await predictSelectedStructure(context, { predictor }, { ignoreLabileHydrogens: true, ...config });
  expect(outcome, `command failed for ${smiles}`).toMatchObject({ ok: true });
  expect(writes).toHaveLength(1);
  return { result: writes[0].payload as NmrPredictionResult, record: writes[0], report: reports[reports.length - 1] };
}

describe.each(PROVIDERS)("diastereotopic split on the command path: $name", ({ predictor, meanMethod, meanEvidence, halfMethod }) => {
  it("splits 2-butanol's CH2 into two labelled rule estimates around the predicted mean", async () => {
    const off = (await run(predictor, "CCC(C)O", { nuclei: ["1H"], splitDiastereotopicProtons: false })).result;
    const { result, record, report } = await run(predictor, "CCC(C)O", { nuclei: ["1H"] });
    expect(NmrPredictionResultSchema.parse(result)).toEqual(result);

    const unsplit = off.resonances.find((item) => item.atomRefs.some((ref) => ref.sourceAtomIndex === 1))!;
    expect(unsplit.equivalentNuclei).toBe(2);
    expect(unsplit.evidence?.method).toBe(meanEvidence);
    const halves = result.resonances.filter((item) => item.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG));
    expect(halves.map((item) => item.id)).toEqual([`${unsplit.id}-a`, `${unsplit.id}-b`]);
    expect(halves.map((item) => item.deltaPpm)).toEqual([
      Math.round((unsplit.deltaPpm + 0.1) * 1e6) / 1e6,
      Math.round((unsplit.deltaPpm - 0.1) * 1e6) / 1e6
    ]);
    for (const half of halves) {
      expect(isRuleEstimated(half)).toBe(true);
      expect(half.source).toBe("rule-estimate");
      expect(half.evidence?.method).toBe("rule-estimated");
      expect(half.evidence?.estimator?.method).toContain(meanMethod);
      expect(half.equivalentNuclei).toBe(1);
      expect(half.diastereotopicSplit?.meanPpm).toBe(unsplit.deltaPpm);
      expect(half.diastereotopicSplit?.meanProvenance.method).toBe(unsplit.method);
      expect(half.diastereotopicSplit?.meanProvenance.source).toBe(unsplit.source);
      expect(half.diastereotopicSplit?.meanProvenance.evidence).toEqual(unsplit.evidence);
      expect(half.diastereotopicSplit?.meanProvenance.tier).toEqual(unsplit.tier);
      // Each half carries its geminal partner and its vicinal partners with their counts.
      expect(half.multiplet?.couplings.map(({ jHz, partnerCount, toAtomIndex }) => [jHz, partnerCount, toAtomIndex])).toEqual([[14, 1, 1], [7, 4, 0]]);
    }

    // Everything else is exactly what the predictor gave; the disclosure warning is kept.
    expect(result.resonances.filter((item) => !item.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG)))
      .toEqual(off.resonances.filter((item) => item !== unsplit && item.id !== unsplit.id));
    expect(result.warnings.slice(0, off.warnings.length)).toEqual(off.warnings);
    expect(off.warnings.map((warning) => warning.code)).toContain(NmrWarningCodes.PotentiallyDiastereotopicHydrogens);
    expect(result.warnings.slice(off.warnings.length).map((warning) => warning.code)).toEqual([NmrWarningCodes.DiastereotopicSplitEstimated]);
    const total = (r: NmrPredictionResult) => r.resonances.reduce((sum, item) => sum + (item.equivalentNuclei ?? 0), 0);
    expect(total(result)).toBe(total(off));

    // The analysis record and the report say "rule estimate".
    expect(record.provenance?.method).toContain("rule-estimated");
    expect(record.status).toBe("partial");
    const table = report.sections.find((section) => section.kind === "table" && section.columns.includes("J est. (Hz)"));
    if (table?.kind !== "table") throw new Error("no shift table");
    const shift = table.columns.findIndex((column) => column.startsWith("δ"));
    const confidence = table.columns.indexOf("Confidence");
    const environment = table.columns.indexOf("Environment");
    const rows = table.rows.filter((row) => row[environment]?.includes("diastereotopic CH2 split"));
    expect(rows).toHaveLength(2);
    // Every half names its method, even from the bare HOSE predictor, which labels no resonance itself.
    const method = table.columns.indexOf("Method");
    expect(method).toBeGreaterThanOrEqual(0);
    for (const row of rows) {
      expect(row[shift].startsWith("≈")).toBe(true);
      expect(row[confidence].startsWith("est.")).toBe(true);
      expect(row[method]).toBe(halfMethod);
    }
  });

  it("gives today's output exactly with the option off", async () => {
    for (const smiles of ["CCC(C)O", "C=CC(O)CC", "CC1CCCCC1"]) {
      const { result } = await run(predictor, smiles, { nuclei: ["1H"], splitDiastereotopicProtons: false });
      const direct = await predictor.predict({
        structure: { format: "smiles", value: smiles },
        nuclei: ["1H"],
        options: { statistic: "median", hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true },
        sourceFingerprint: `fp-${smiles}`
      });
      expect(JSON.stringify(result), smiles).toBe(JSON.stringify(direct));
    }
  });

  it.each(["CCOC(C)=O", "Cc1ccccc1", "CCO", "CCCCCC"])("leaves %s byte-identical", async (smiles) => {
    const on = await run(predictor, smiles, { nuclei: ["1H"] });
    const off = await run(predictor, smiles, { nuclei: ["1H"], splitDiastereotopicProtons: false });
    expect(JSON.stringify(on.result)).toBe(JSON.stringify(off.result));
    expect(on.result.resonances.some((item) => item.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG))).toBe(false);
  });

  it("never changes a ¹³C result", async () => {
    for (const smiles of ["CCC(C)O", "C=CC(O)CC"]) {
      const on = await run(predictor, smiles, { nuclei: ["13C"] });
      const off = await run(predictor, smiles, { nuclei: ["13C"], splitDiastereotopicProtons: false });
      expect(JSON.stringify(on.result), smiles).toBe(JSON.stringify(off.result));
    }
  });

  it("splits the =CH2 and CH2 of 1-penten-3-ol and rebuilds the vinylic H couplings, its shift unchanged", async () => {
    const off = (await run(predictor, "C=CC(O)CC", { nuclei: ["1H"], splitDiastereotopicProtons: false })).result;
    const { result } = await run(predictor, "C=CC(O)CC", { nuclei: ["1H"] });
    const halves = result.resonances.filter((item) => item.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG));
    expect(halves.map((item) => item.diastereotopicSplit?.site).sort()).toEqual(["alkene", "alkene", "sp3", "sp3"]);
    const vinylBefore = off.resonances.find((item) => item.atomRefs.some((ref) => ref.sourceAtomIndex === 1))!;
    const vinylAfter = result.resonances.find((item) => item.id === vinylBefore.id)!;
    expect(vinylAfter.deltaPpm).toBe(vinylBefore.deltaPpm);
    expect(vinylAfter.source).toBe(vinylBefore.source);
    expect(vinylAfter.multiplet?.couplings.slice(0, 2).map(({ jHz, partnerCount }) => [jHz, partnerCount])).toEqual([[17, 1], [10, 1]]);
  });
});
