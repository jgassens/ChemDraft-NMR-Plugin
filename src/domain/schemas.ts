/**
 * Runtime validation of the serializable request/result. `contracts.ts` remains the type source of
 * truth; these schemas exist to *prove* a value is serializable and well-formed at the boundaries
 * that matter — the worker message channel (M7) and the generic analysis store (M8) — and to back
 * the "result is schema-valid" tests.
 */
import { z } from "zod";

export const NmrNucleusSchema = z.enum(["1H", "13C", "31P", "19F"]);

export const ChemicalStructureInputSchema = z.object({
  format: z.enum(["smiles", "molfile-v2000", "molfile-v3000"]),
  value: z.string()
});

export const NmrPredictionOptionsSchema = z.object({
  statistic: z.enum(["median", "mean"]),
  hoseLevels: z.array(z.number()),
  ignoreLabileHydrogens: z.boolean(),
  splitDiastereotopicProtons: z.boolean().optional()
});

export const NmrPredictionRequestSchema = z.object({
  structure: ChemicalStructureInputSchema,
  nuclei: z.array(NmrNucleusSchema).min(1),
  options: NmrPredictionOptionsSchema,
  sourceFingerprint: z.string().optional()
});

const NmrAtomReferenceSchema = z.object({
  sourceAtomIndex: z.number(),
  element: z.string(),
  equivalentCount: z.number().optional(),
  backendAtomId: z.string().optional(),
  chemDraftAtomId: z.string().optional()
});

const NmrEstimateProvenanceSchema = z.object({ id: z.string(), version: z.string(), method: z.string() });

const NmrPredictionEvidenceSchema = z.union([
  z.object({
    method: z.enum(["rule-estimated", "typical-estimated"]),
    matchedSphere: z.number().optional(),
    sampleCount: z.number().optional(),
    environmentCode: z.string().optional(),
    estimator: NmrEstimateProvenanceSchema.optional()
  }),
  z.object({
    method: z.enum(["fixture-fragment", "hose-fragment", "gnn", "dft", "hybrid"]),
    matchedSphere: z.number().optional(),
    sampleCount: z.number().optional(),
    environmentCode: z.string().optional()
  })
]);

const NmrPredictionUncertaintySchema = z.object({
  standardDeviationPpm: z.number().optional(),
  minimumPpm: z.number().optional(),
  maximumPpm: z.number().optional()
});

const NmrCouplingSchema = z.object({
  jHz: z.number(),
  partnerCount: z.number(),
  partnerNucleus: z.literal("2H").optional(),
  kind: z.enum(["vicinal", "aromatic-ortho", "aromatic-meta", "aldehyde", "other"]),
  toAtomIndex: z.number().optional()
});

const NmrMultipletSchema = z.object({
  label: z.string(),
  couplings: z.array(NmrCouplingSchema)
});

const NmrResonanceSourceSchema = z.enum(["lookup", "rule-estimate", "typical-estimate", "model"]);
const NmrResonanceMethodSchema = z.enum(["GNN prediction", "HOSE lookup", "Typical estimate"]);
const NmrModelTierSchema = z.enum(["high", "medium", "low"]);

const NmrReferenceLookupSchema = z.object({
  method: z.literal("HOSE lookup"),
  deltaPpm: z.number(),
  matchedSphere: z.number(),
  sampleCount: z.number(),
  environmentCode: z.string().optional()
});

const NmrCrossCheckSchema = z.object({
  incrementPpm: z.number(),
  disagrees: z.boolean(),
  reason: z.enum(["routine-applicability", "weak-applicability", "high-dispersion"]).optional(),
  estimator: NmrEstimateProvenanceSchema.optional()
});

const NmrResonanceSchema = z.object({
  id: z.string(),
  nucleus: NmrNucleusSchema,
  source: NmrResonanceSourceSchema.optional(),
  method: NmrResonanceMethodSchema.optional(),
  tier: NmrModelTierSchema.optional(),
  reference: NmrReferenceLookupSchema.optional(),
  disagreesWithReference: z.boolean().optional(),
  modelDeclines: z.array(z.string()).optional(),
  deltaPpm: z.number(),
  range: z.object({ lowPpm: z.number(), highPpm: z.number() }).optional(),
  basis: z.string().optional(),
  estimateSource: z.string().optional(),
  estimateRule: z.string().optional(),
  estimateKind: z.string().optional(),
  atomRefs: z.array(NmrAtomReferenceSchema),
  equivalentNuclei: z.number().optional(),
  uncertainty: NmrPredictionUncertaintySchema.optional(),
  evidence: NmrPredictionEvidenceSchema.optional(),
  multiplet: NmrMultipletSchema.optional(),
  crossCheck: NmrCrossCheckSchema.optional(),
  diastereotopicSplit: z.object({
    half: z.enum(["a", "b"]),
    site: z.enum(["sp3", "alkene"]),
    meanPpm: z.number(),
    gapPpm: z.number(),
    meanProvenance: z.object({
      source: NmrResonanceSourceSchema.optional(),
      method: NmrResonanceMethodSchema.optional(),
      tier: NmrModelTierSchema.optional(),
      evidence: NmrPredictionEvidenceSchema.optional(),
      reference: NmrReferenceLookupSchema.optional(),
      disagreesWithReference: z.boolean().optional(),
      modelDeclines: z.array(z.string()).optional(),
      uncertainty: NmrPredictionUncertaintySchema.optional(),
      crossCheck: NmrCrossCheckSchema.optional()
    })
  }).optional(),
  flags: z.array(z.string())
});

const NmrReferenceDatabaseSchema = z.object({
  version: z.string(),
  dataVersion: z.string().optional(),
  license: z.string().optional(),
  attribution: z.string().optional(),
  source: z.string().optional(),
  dataChecksum: z.string().optional()
});

const NmrPredictionModelSchema = z.object({
  id: z.string(),
  version: z.string(),
  nuclei: z.array(NmrNucleusSchema),
  trainingData: z.string(),
  dataLicense: z.string()
});

const NmrPredictionBackendSchema = z.object({
  id: z.string(),
  version: NmrReferenceDatabaseSchema.shape.version,
  dataVersion: NmrReferenceDatabaseSchema.shape.dataVersion,
  method: z.string(),
  license: NmrReferenceDatabaseSchema.shape.license,
  attribution: NmrReferenceDatabaseSchema.shape.attribution,
  source: NmrReferenceDatabaseSchema.shape.source,
  dataChecksum: NmrReferenceDatabaseSchema.shape.dataChecksum,
  phosphorusDatabase: NmrReferenceDatabaseSchema.optional(),
  model: NmrPredictionModelSchema.optional(),
  fluorineDatabase: NmrReferenceDatabaseSchema.optional(),
  fluorineModel: NmrPredictionModelSchema.optional()
});

const NmrPredictionWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
  severity: z.enum(["info", "warning", "error"]),
  atomIndices: z.array(z.number()).optional(),
  details: z.record(z.string(), z.unknown()).optional()
});

const NmrStructureDepictionSchema = z.object({
  atoms: z.array(z.object({
    index: z.number(),
    x: z.number(),
    y: z.number(),
    element: z.string(),
    charge: z.number().optional(),
    radical: z.enum(["singlet", "doublet", "triplet"]).optional(),
    isotopeMass: z.number().optional()
  })),
  bonds: z.array(z.object({ from: z.number(), to: z.number(), order: z.number() }))
});

export const NmrPredictionResultSchema = z.object({
  schemaVersion: z.literal("1"),
  sourceFingerprint: z.string(),
  backend: NmrPredictionBackendSchema,
  resonances: z.array(NmrResonanceSchema),
  warnings: z.array(NmrPredictionWarningSchema),
  generatedAt: z.string(),
  depiction: NmrStructureDepictionSchema.optional()
});
