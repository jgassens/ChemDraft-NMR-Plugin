/**
 * The plugin's ¹H/¹³C predictor: the trained GNN first, the HOSE lookup as cross-check and fallback.
 * ³¹P is HOSE-only and passes through unchanged.
 *
 * For each requested ¹H/¹³C constitutional class (the same classes the HOSE engine reports):
 *
 * 1. The GNN declines the class when ABSTENTION.md rules 1-5 decline any member atom
 *    (`domainRules.assessNode`, a port of the experiment's evaluator). A declined class, and every
 *    class when the model is missing, fails its checksum, fails to load or fails at inference, shows
 *    the HOSE engine's own resonance for it, unchanged except for the label "HOSE lookup" (section 2).
 *    With no HOSE resonance either, the final step gives the class a marked typical-value estimate
 *    with its range and basis.
 * 2. Otherwise the class shows the GNN value of its canonical representative atom, labeled
 *    "GNN prediction", with tier high/medium/low from the HOSE match's sphere and the frozen
 *    agreement band (section 3). When |GNN − HOSE| exceeds the band the GNN value is still reported,
 *    with tier low, the warning "model and reference lookup disagree", and both values (section 4).
 *
 * The HOSE engine (`OclHosePredictor`) runs its lookup and rule stages without its typical-estimate
 * step and hands over the reasons it had no value. `finishPrediction` then adds the typical estimates
 * and writes every notice about coverage, so each describes what the finished result shows.
 *
 * The model loads lazily on the first ¹H/¹³C prediction (see `runtime.ts`).
 *
 * ¹⁹F (CF3 only) runs its own model and its own NMRexp HOSE table (`f19/predictFluorine.ts`,
 * docs/f19-benchmark.md §5–6). A request without ¹⁹F takes exactly the ¹H/¹³C/³¹P path above; the
 * ¹⁹F model and table are never loaded for it.
 */
import type * as OCL from "openchemlib";

import type {
  NmrAtomReference,
  NmrMultiplet,
  NmrNucleus,
  NmrPredictionRequest,
  NmrPredictionResult,
  NmrPredictor,
  NmrPredictorCapabilities,
  NmrReferenceLookup,
  NmrResonance
} from "../../domain/contracts";
import { isRuleEstimated } from "../../domain/contracts";
import { NmrError, NmrErrorCodes } from "../../domain/errors";
import { nmrWarning, NmrWarningCodes, type NmrPredictionWarning } from "../../domain/warnings";
import { nucleusLabel } from "../../domain/nucleusLabel";
import { draftFromResult, mergeWarnings, type DeclinedGroup, type PendingNotice, type PredictionDraft } from "../../application/coverageNotices";
import { normalizeStructure } from "../../application/normalizeStructure";
import { applyMetalProximityTiers } from "../../application/metalProximity";
import { computeMultiplet } from "../ocl/coupling";
import { MAX_SPHERES } from "../ocl/environmentCode";
import { protonCount } from "../ocl/hydrogenIsotopes";
import {
  discloseResonanceLimitations,
  OclHosePredictor,
  type OclHosePredictorOptions,
  type ResonanceDisclosureState
} from "../ocl/OclHosePredictor";
import { prepareProductionLookup, type ProductionLookupContext } from "../ocl/productionLookup";
import { featurizationErrorCode } from "./canonicalDump";
import {
  assessNode,
  describeNode,
  GNN_DECLINE_RULES,
  gnnDisagrees,
  gnnTier,
  type GnnDeclineRule,
  type GnnTier,
  type GnnTrainingDomain
} from "./domainRules";
import { featurizeMolecule, type GnnMoleculeFeatures } from "./featurize";
import {
  F19_AGREEMENT_BAND_PPM,
  GNN_AGREEMENT_BANDS,
  GNN_METHOD_LABEL,
  GNN_MODEL_RELEASE,
  HOSE_METHOD_LABEL,
  type GnnNucleus
} from "./modelRelease";
import { loadBundledF19Assets, predictFluorine, type F19AssetLoader } from "./f19/predictFluorine";
import { GnnModelRuntime, type GnnModelProvider, type GnnModelState } from "./runtime";
import { packGnnInputs } from "./tensors";
import { GNN_TRAINING_DOMAIN } from "./trainingDomain";
import { finishPrediction } from "../typical/addTypicalEstimates";

export const GNN_HOSE_BACKEND_ID = "chemdraft.gnn-hose";
/** The phrase ABSTENTION.md section 4 prescribes for a disagreement. */
export const MODEL_LOOKUP_DISAGREEMENT_PHRASE = "model and reference lookup disagree";

const LABILE_HYDROGEN_HOSTS = new Set([7, 8, 16]);

export interface GnnShiftPredictorOptions extends OclHosePredictorOptions {
  /** Model source. Default: the bundled models, loaded lazily. */
  models?: GnnModelProvider;
  /** HOSE lookup engine. Default: an `OclHosePredictor` with the same database options. */
  hose?: NmrPredictor;
  /** Training domain and agreement bands. Default: the frozen values shipped with the model. */
  domain?: GnnTrainingDomain;
  bands?: Readonly<Record<GnnNucleus, number>>;
  /**
   * Observer for the features this prediction computed (or the featurizer's error code), called once
   * per ¹H/¹³C prediction before any model runs. Used by the worker-path parity checks; it cannot
   * change the result.
   */
  onFeatures?: (outcome: { features: GnnMoleculeFeatures } | { error: string }) => void;
  /** Loader of the ¹⁹F training domain and HOSE table. Default: the bundled files, loaded lazily. */
  fluorineAssets?: F19AssetLoader;
  /** The ¹⁹F agreement band. Default: the frozen value shipped with the ¹⁹F model. */
  fluorineBand?: number;
}

interface PreparedStructure {
  molecule: OCL.Molecule;
  context: ProductionLookupContext;
}

/** The GNN's outcome for one constitutional class. */
interface ClassOutcome {
  nucleus: GnnNucleus;
  atoms: readonly number[];
  /** The HOSE engine's resonance for these atoms, if it produced one. */
  hose?: NmrResonance;
  /** What is shown: a GNN resonance, the labeled HOSE resonance, or nothing. */
  shipped?: NmrResonance;
  declines: readonly GnnDeclineRule[];
}

export class GnnShiftPredictor implements NmrPredictor {
  private readonly hose: NmrPredictor;
  private readonly models: GnnModelProvider;
  private readonly domain: GnnTrainingDomain;
  private readonly bands: Readonly<Record<GnnNucleus, number>>;
  private readonly onFeatures?: GnnShiftPredictorOptions["onFeatures"];
  private readonly fluorineAssets: F19AssetLoader;
  private readonly fluorineBand: number;
  private readonly typicalEstimates: boolean;

  constructor(options: GnnShiftPredictorOptions = {}) {
    const { models, hose, domain, bands, onFeatures, fluorineAssets, fluorineBand, ...hoseOptions } = options;
    this.onFeatures = onFeatures;
    this.fluorineAssets = fluorineAssets ?? loadBundledF19Assets;
    this.fluorineBand = fluorineBand ?? F19_AGREEMENT_BAND_PPM;
    this.hose = hose ?? new OclHosePredictor(hoseOptions);
    this.models = models ?? new GnnModelRuntime();
    this.domain = domain ?? GNN_TRAINING_DOMAIN;
    this.bands = bands ?? GNN_AGREEMENT_BANDS;
    this.typicalEstimates = hoseOptions.typicalEstimates ?? true;
  }

  /** Never loads a model. */
  async getCapabilities(): Promise<NmrPredictorCapabilities> {
    const hose = await this.hose.getCapabilities();
    return { ...hose, id: GNN_HOSE_BACKEND_ID, execution: "wasm", nuclei: dedupeNuclei([...hose.nuclei, "19F"]) };
  }

  async predict(request: NmrPredictionRequest, signal?: AbortSignal): Promise<NmrPredictionResult> {
    throwIfAborted(signal);
    const nuclei = dedupeNuclei(request.nuclei);
    if (this.hose instanceof OclHosePredictor && nuclei.every((nucleus) => nucleus === "31P")) {
      // Nothing is added to the lookup, so its own parse is enough.
      const { draft, molecule, context } = this.hose.predictDraft(request, signal);
      return finishPrediction(labelHoseDraft(draft), molecule, context, nuclei, this.typicalEstimates);
    }
    const { molecule } = normalizeStructure(request.structure);
    const maxSpheres = Math.max(1, ...(request.options.hoseLevels.length ? request.options.hoseLevels : [MAX_SPHERES]));
    const prepared: PreparedStructure = { molecule, context: prepareProductionLookup(molecule, maxSpheres) };
    // Each path lowers tiers next to a metal on the molecule it parsed (application/metalProximity.ts);
    // the HOSE engine's own signals are lowered already.
    const draft = nuclei.includes("19F")
      ? await this.predictWithFluorine(request, nuclei, prepared, signal)
      : await this.predictHoseAndGnn(request, nuclei, prepared, signal);
    return finishPrediction(draft, molecule, prepared.context, nuclei, this.typicalEstimates);
  }

  /** The HOSE engine's signals and reasons before any typical estimate. */
  private async hoseDraft(request: NmrPredictionRequest, signal?: AbortSignal): Promise<PredictionDraft> {
    return this.hose instanceof OclHosePredictor
      ? this.hose.predictDraft(request, signal).draft
      : draftFromResult(await this.hose.predict(request, signal));
  }

  /**
   * ¹⁹F with any other requested nuclei. The other nuclei take the unchanged ¹H/¹³C/³¹P path; ¹⁹F is
   * predicted by `predictFluorine` and its provenance is reported beside them. For a ¹⁹F-only request
   * the backend's reference database and model fields describe the ¹⁹F table and model, as a
   * ³¹P-only result's describe the ³¹P table.
   */
  private async predictWithFluorine(
    request: NmrPredictionRequest,
    nuclei: readonly NmrNucleus[],
    { molecule, context }: PreparedStructure,
    signal?: AbortSignal
  ): Promise<PredictionDraft> {
    const others = nuclei.filter((nucleus) => nucleus !== "19F");
    // With no other nucleus the HOSE engine still parses the structure, reports its structure-level
    // notices and builds the depiction; it predicts nothing.
    const { result: base, notices } = others.length > 0
      ? await this.predictHoseAndGnn({ ...request, nuclei: others }, others, { molecule, context }, signal)
      : await this.hoseDraft({ ...request, nuclei: [] }, signal);
    throwIfAborted(signal);

    const fluorine = await predictFluorine({
      molecule,
      context,
      models: this.models,
      loadAssets: this.fluorineAssets,
      band: this.fluorineBand,
      checkAborted: () => throwIfAborted(signal)
    });
    throwIfAborted(signal);

    const resonances = nuclei.flatMap((nucleus) =>
      nucleus === "19F" ? fluorine.resonances : base.resonances.filter((resonance) => resonance.nucleus === nucleus)
    );
    const gnnShown = fluorine.resonances.some((resonance) => resonance.method === GNN_METHOD_LABEL);
    const { version, ...database } = fluorine.database;
    const backend = others.length > 0
      ? {
          ...base.backend,
          method: gnnShown ? "gnn" : base.backend.method,
          fluorineDatabase: fluorine.database,
          ...(fluorine.model ? { fluorineModel: fluorine.model } : {})
        }
      : {
          id: GNN_HOSE_BACKEND_ID,
          version,
          method: gnnShown ? "gnn" : "hose-fragment",
          ...database,
          ...(fluorine.model ? { model: fluorine.model } : {})
        };
    return {
      result: applyMetalProximityTiers({ ...base, backend, resonances }, molecule),
      notices: [...notices, ...fluorine.notices]
    };
  }

  /** ¹H/¹³C (GNN first) and ³¹P (HOSE lookup). Never loads the ¹⁹F model or table. */
  private async predictHoseAndGnn(
    request: NmrPredictionRequest,
    nuclei: readonly NmrNucleus[],
    { molecule, context }: PreparedStructure,
    signal?: AbortSignal
  ): Promise<PredictionDraft> {
    const gnnNuclei = nuclei.filter((nucleus): nucleus is GnnNucleus => nucleus === "1H" || nucleus === "13C");
    const hoseDraft = await this.hoseDraft(request, signal);
    if (gnnNuclei.length === 0) return labelHoseDraft(hoseDraft);
    const { result: hoseResult, notices: hoseNotices } = hoseDraft;

    let features: GnnMoleculeFeatures | undefined;
    let featureError: string | undefined;
    try {
      features = featurizeMolecule(molecule);
    } catch (error) {
      featureError = featurizationErrorCode(error);
    }
    this.onFeatures?.(features ? { features } : { error: featureError ?? "GNN_FEATURIZATION_FAILED" });
    const hoseByClass = new Map(
      hoseResult.resonances.map((resonance) => [
        classKey(resonance.nucleus, resonance.atomRefs.map((ref) => ref.sourceAtomIndex)),
        resonance
      ])
    );

    const gnnNotices: PendingNotice[] = [];
    const outcomes = new Map<GnnNucleus, ClassOutcome[]>();
    const disclosureState: ResonanceDisclosureState = { heavyAtomDiastereotopyAttempted: false };
    for (const nucleus of gnnNuclei) {
      throwIfAborted(signal);
      const classes = (nucleus === "13C" ? context.carbonClasses : context.protonClasses).filter(
        (atoms) =>
          !(nucleus === "1H" && request.options.ignoreLabileHydrogens &&
            LABILE_HYDROGEN_HOSTS.has(molecule.getAtomicNo(representativeOf(context, atoms))))
      );
      const state = await this.models.load(nucleus);
      throwIfAborted(signal);
      const nucleusOutcomes =
        await this.predictNucleus(nucleus, classes, state, features, featureError, molecule, context, request, hoseByClass, gnnNotices);
      outcomes.set(nucleus, nucleusOutcomes);
      // The HOSE engine disclosed the limitations of the classes it showed. A class it did not show
      // and the GNN does gets the same checks here (the checks are per resonance).
      const gnnOnly = nucleusOutcomes.flatMap((outcome) => (!outcome.hose && outcome.shipped ? [outcome.shipped] : []));
      if (gnnOnly.length > 0) {
        discloseResonanceLimitations(
          molecule, nucleus, gnnOnly, gnnNotices, request.options.ignoreLabileHydrogens, disclosureState
        );
      }
      throwIfAborted(signal);
    }

    const resonances: NmrResonance[] = [];
    for (const nucleus of nuclei) {
      if (nucleus === "31P") {
        resonances.push(...hoseResult.resonances.filter((resonance) => resonance.nucleus === "31P").map(labelHose));
      } else if (nucleus === "1H" || nucleus === "13C") {
        for (const outcome of outcomes.get(nucleus) ?? []) {
          if (outcome.shipped) resonances.push(outcome.shipped);
        }
      }
    }
    const gnnShippedNuclei = gnnNuclei.filter((nucleus) =>
      resonances.some((resonance) => resonance.nucleus === nucleus && resonance.method === GNN_METHOD_LABEL)
    );
    const result = applyMetalProximityTiers({
      ...hoseResult,
      backend: {
        ...hoseResult.backend,
        id: GNN_HOSE_BACKEND_ID,
        method: gnnShippedNuclei.length > 0 ? "gnn" : hoseResult.backend.method,
        ...(gnnShippedNuclei.length > 0
          ? {
              model: {
                id: GNN_MODEL_RELEASE.id,
                version: GNN_MODEL_RELEASE.version,
                nuclei: gnnShippedNuclei,
                trainingData: GNN_MODEL_RELEASE.trainingData,
                dataLicense: GNN_MODEL_RELEASE.dataLicense
              }
            }
          : {})
      },
      resonances
    }, molecule);
    return { result, notices: [...hoseNotices, ...orderGnnNotices(gnnNotices)] };
  }

  private async predictNucleus(
    nucleus: GnnNucleus,
    classes: readonly (readonly number[])[],
    state: GnnModelState,
    features: GnnMoleculeFeatures | undefined,
    featureError: string | undefined,
    molecule: OCL.Molecule,
    context: ProductionLookupContext,
    request: NmrPredictionRequest,
    hoseByClass: ReadonlyMap<string, NmrResonance>,
    notices: PendingNotice[]
  ): Promise<ClassOutcome[]> {
    const fallback = (atoms: readonly number[], declines: readonly GnnDeclineRule[] = []): ClassOutcome => {
      const hose = hoseByClass.get(classKey(nucleus, atoms));
      return {
        nucleus,
        atoms,
        hose,
        declines,
        shipped: hose ? { ...labelHose(hose), ...(declines.length ? { modelDeclines: [...declines] } : {}) } : undefined
      };
    };
    if (classes.length === 0) return [];
    if (state.status === "unavailable") {
      notices.push({ reason: "model-failure", nucleus, failure: "unavailable", cause: state.reason, message: state.message });
      return classes.map((atoms) => fallback(atoms));
    }

    // Decline assessment per class: the union over its member atoms (constitutionally equivalent
    // atoms share every input the rules read, so this equals the per-atom decision).
    const nodeByAtom = new Map(features?.heavyAtomIndexMap.map((atom, node) => [atom, node]) ?? []);
    const assessments = classes.map((atoms) => {
      if (!features) return { declines: ["graph"] as GnnDeclineRule[], margin: false, node: -1 };
      const reasons = new Set<GnnDeclineRule>();
      let margin = true;
      for (const atom of atoms) {
        const node = nodeByAtom.get(atom);
        const element = node === undefined ? undefined : describeNode(features.atoms[node]).element;
        // The model predicts on heavy-atom nodes only, and ¹³C on carbon nodes.
        if (node === undefined || element === "H" || (nucleus === "13C" && element !== "C")) {
          reasons.add("graph");
          margin = false;
          continue;
        }
        const assessment = assessNode(features, node, this.domain);
        for (const rule of assessment.declines) reasons.add(rule);
        margin &&= assessment.margin;
      }
      const node = nodeByAtom.get(representativeOf(context, atoms)) ?? -1;
      return { declines: GNN_DECLINE_RULES.filter((rule) => reasons.has(rule)), margin: margin && reasons.size === 0, node };
    });

    let predictions: Float32Array | undefined;
    if (features && assessments.some((assessment) => assessment.declines.length === 0)) {
      try {
        predictions = await state.model.run({ features, tensors: packGnnInputs(features) });
      } catch (error) {
        notices.push({
          reason: "model-failure", nucleus, failure: "inference", message: error instanceof Error ? error.message : String(error)
        });
        return classes.map((atoms) => fallback(atoms));
      }
    }

    const band = this.bands[nucleus];
    const outcomes = classes.map((atoms, index): ClassOutcome => {
      const assessment = assessments[index];
      if (assessment.declines.length > 0 || !predictions || assessment.node < 0) {
        return fallback(atoms, assessment.declines.length > 0 ? assessment.declines : ["graph"]);
      }
      const hose = hoseByClass.get(classKey(nucleus, atoms));
      const value = predictions[assessment.node];
      const reference = hoseMatch(hose);
      const lookup = reference?.deltaPpm ?? null;
      const sphere = reference?.matchedSphere ?? null;
      const tier = gnnTier(value, lookup, sphere, band, assessment.margin);
      const disagrees = gnnDisagrees(value, lookup, sphere, band);
      const shipped = gnnResonance(nucleus, atoms, value, tier, reference, disagrees, hose, molecule, context, request);
      if (disagrees && reference) {
        notices.push(nmrWarning(
          NmrWarningCodes.ModelLookupDisagreement,
          `${nucleusLabel(nucleus)} ${nucleus === "1H" ? "host atoms" : "atoms"} ${atoms.join(", ")}: ${MODEL_LOOKUP_DISAGREEMENT_PHRASE} (GNN prediction ${shipped.deltaPpm.toFixed(2)} ppm, HOSE lookup ${reference.deltaPpm.toFixed(2)} ppm, agreement band ${band} ppm). The GNN value is shown with tier low; the values are not averaged.`,
          {
            atomIndices: [...atoms],
            details: { nucleus, gnnPpm: shipped.deltaPpm, lookupPpm: reference.deltaPpm, bandPpm: band }
          }
        ));
      }
      return { nucleus, atoms, hose, declines: [], shipped };
    });

    // One reason per nucleus, with one group per distinct set of decline rules.
    const byRules = new Map<string, DeclinedGroup>();
    for (const { declines, atoms } of outcomes) {
      if (declines.length === 0) continue;
      const key = declines.join(",");
      byRules.set(key, {
        rules: declines,
        atoms: [...(byRules.get(key)?.atoms ?? []), ...atoms],
        ...(featureError && declines.includes("graph") ? { featurizerError: featureError } : {})
      });
    }
    if (byRules.size > 0) notices.push({ reason: "declined", nucleus, groups: [...byRules.values()] });
    return outcomes;
  }
}

function gnnResonance(
  nucleus: GnnNucleus,
  atoms: readonly number[],
  value: number,
  tier: GnnTier,
  reference: NmrReferenceLookup | undefined,
  disagrees: boolean,
  hose: NmrResonance | undefined,
  molecule: OCL.Molecule,
  context: ProductionLookupContext,
  request: NmrPredictionRequest
): NmrResonance {
  let atomRefs: readonly NmrAtomReference[];
  let equivalentNuclei: number;
  let multiplet: NmrMultiplet | undefined;
  if (hose) {
    atomRefs = hose.atomRefs;
    equivalentNuclei = hose.equivalentNuclei ?? atoms.length;
    multiplet = hose.multiplet;
  } else if (nucleus === "13C") {
    atomRefs = atoms.map((atom) => ({ sourceAtomIndex: atom, element: "C", equivalentCount: 1 }));
    equivalentNuclei = atoms.length;
  } else {
    const counts = atoms.map((atom) => protonCount(molecule, atom));
    atomRefs = atoms.map((atom, index) => ({ sourceAtomIndex: atom, element: "H", equivalentCount: counts[index] }));
    equivalentNuclei = counts.reduce((sum, count) => sum + count, 0);
    multiplet = computeMultiplet(molecule, representativeOf(context, atoms), atoms, request.options.ignoreLabileHydrogens);
  }
  return {
    id: `${nucleus === "13C" ? "c" : "h"}-${Math.min(...atoms)}`,
    nucleus,
    source: "model",
    method: GNN_METHOD_LABEL,
    tier,
    ...(reference ? { reference } : {}),
    ...(disagrees ? { disagreesWithReference: true } : {}),
    deltaPpm: round2(value),
    atomRefs,
    equivalentNuclei,
    evidence: { method: "gnn" },
    ...(multiplet ? { multiplet } : {}),
    flags: disagrees ? ["model-lookup-disagreement"] : []
  };
}

/** A HOSE match (not a rule estimate) for the tiers and the disagreement test. */
function hoseMatch(resonance: NmrResonance | undefined): NmrReferenceLookup | undefined {
  if (!resonance || isRuleEstimated(resonance) || resonance.evidence?.method !== "hose-fragment") return undefined;
  const { matchedSphere, sampleCount, environmentCode } = resonance.evidence;
  if (matchedSphere === undefined || sampleCount === undefined) return undefined;
  return {
    method: HOSE_METHOD_LABEL,
    deltaPpm: resonance.deltaPpm,
    matchedSphere,
    sampleCount,
    ...(environmentCode ? { environmentCode } : {})
  };
}

function labelHose(resonance: NmrResonance): NmrResonance {
  return { ...resonance, method: HOSE_METHOD_LABEL };
}

function labelHoseDraft({ result, notices }: PredictionDraft): PredictionDraft {
  return { result: { ...result, resonances: result.resonances.map(labelHose) }, notices };
}

/** Disagreements (merged into one notice) and declines first, in first-seen order, then the rest. */
function orderGnnNotices(notices: readonly PendingNotice[]): PendingNotice[] {
  const isDisagreement = (notice: PendingNotice): notice is NmrPredictionWarning =>
    "code" in notice && notice.code === NmrWarningCodes.ModelLookupDisagreement;
  const isDecline = (notice: PendingNotice): boolean => "reason" in notice && notice.reason === "declined";
  const disagreements = notices.filter(isDisagreement);
  return [
    ...notices.flatMap((notice) =>
      notice === disagreements[0] ? [mergeWarnings(disagreements)] : isDecline(notice) ? [notice] : []),
    ...notices.filter((notice) => !isDisagreement(notice) && !isDecline(notice))
  ];
}

function representativeOf(context: ProductionLookupContext, atoms: readonly number[]): number {
  return context._representativeByAtom[atoms[0]] ?? atoms[0];
}

function classKey(nucleus: NmrNucleus, atoms: readonly number[]): string {
  return `${nucleus}:${atomsKey(atoms)}`;
}

function atomsKey(atoms: readonly number[]): string {
  return [...atoms].sort((a, b) => a - b).join(",");
}

function dedupeNuclei(nuclei: readonly NmrNucleus[]): NmrNucleus[] {
  return [...new Set(nuclei)];
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new NmrError(NmrErrorCodes.PredictionCancelled, "Prediction was cancelled.");
  }
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
