/**
 * Rule-of-thumb split of diastereotopic CH2 protons, applied to a finished ¹H result.
 *
 * Both predictors (GNN and HOSE lookup) give one ¹H shift per heavy atom, so the two hydrogens of a
 * CH2 always share it, even where they are diastereotopic and would give two signals (the C3 CH2 of
 * 2-butanol). Until a trained per-hydrogen model replaces it, this module splits such a pair around the
 * predictor's own shift and labels both halves as rule estimates. Ported from the ChemDraft NMR game
 * (jgassens/ChemDraft-NMR-Game @ c7ad5a5, games/nmr-game/src/application/diastereotopicSplit.ts), where it
 * was reviewed over four rounds; the game-only parts (puzzle codes, answer identity, enantiomers,
 * scoring, legacy markers) are not ported.
 *
 * - Detection is topological. Two hydrogens on one carbon are diastereotopic when OpenChemLib's
 *   `getDiastereotopicAtomIDs()` gives them different stereo-aware canonical IDs; enantiotopic pairs
 *   (ethanol's CH2) share an ID and are left alone. Two kinds of site are split: an sp3 CH2, and a
 *   terminal =CH2 whose partner carbon carries two different groups (propene, but not 2-methylpropene).
 * - Only a plain drawing is analysed (isPlainSource: no CXSMILES enhanced stereo group or conformer
 *   coordinates, no molfile marked 3D; isPlainDrawing: one connected molecule, flat, no isotope label, no
 *   enhanced stereo group). Any other structure is never split, and the result says so once
 *   (NMR_DIASTEREOTOPIC_SPLIT_SKIPPED) when it has a CH2 resonance that could have been split.
 * - Undrawn configuration is handled explicitly, never by OpenChemLib's own arbitrary (atom-order
 *   dependent) choice: a CH2 is split only when its hydrogens are diastereotopic in every stereoisomer the
 *   drawing allows (each undrawn stereocentre or ring relative configuration filled both ways). Racemic
 *   2-butanol splits; unspecified 2,4-pentanediol (meso or dl) keeps its C3 CH2 as one peak.
 * - That analysis is bounded: at most MAX_ANALYSED_HEAVY_ATOMS heavy atoms and at most 8 stereoisomers.
 *   A molecule beyond that, or with an undrawn E/Z bond, is not split either. Anything uncertain can
 *   only suppress a split, never add one.
 * - Where the drawing has no undrawn configuration and the result comes from this plugin's own GNN or
 *   HOSE predictor, the predictor has already computed the same hydrogen IDs (its
 *   NMR_POTENTIALLY_DIASTEREOTOPIC_HYDROGENS disclosure lists those CH2 carbons) and that list is reused
 *   instead of repeating the computation (several seconds on a long chain).
 * - A resonance is split only when its counts agree it is an unsplit pair: every carbon it covers has
 *   equivalentCount 2 (or none, with equivalentNuclei saying two per carbon), and equivalentNuclei, where
 *   given, is two per carbon. Anything else (a resonance of one proton, missing counts) is left as it is.
 * - The predicted shift stays the mean of the pair: the two hydrogens sit at mean ± gap / 2, with the
 *   gap from SPLIT_GAP_PPM. Each split hydrogen's first-order couplings are rebuilt from its own
 *   neighbours: a geminal coupling (and, for =CH2, cis/trans couplings to the vinylic H) from SPLIT_J_HZ,
 *   and the predictor's own vicinal constants to every hydrogen it is not equivalent to.
 * - Each half is labelled a rule estimate (source "rule-estimate", evidence "rule-estimated" with
 *   DIASTEREOTOPIC_SPLIT_ESTIMATOR), and carries the unsplit resonance's provenance (GNN prediction or
 *   HOSE lookup, tier, reference) in `diastereotopicSplit.meanProvenance`. The result gains an info
 *   warning (NMR_DIASTEREOTOPIC_SPLIT_ESTIMATED). The predictor's own disclosure warning is kept as it
 *   is: the model still predicts one shift per carbon.
 *
 * Never touched: any non-¹H resonance, any shift outside a split pair, atom identity, total proton count.
 */
import * as OCL from "openchemlib";

import type {
  ChemicalStructureInput,
  NmrCoupling,
  NmrDiastereotopicSplit,
  NmrEstimateProvenance,
  NmrPredictedMeanProvenance,
  NmrPredictionResult,
  NmrResonance
} from "../../domain/contracts";
import { isRuleEstimated, isTypicalEstimated } from "../../domain/contracts";
import { NmrWarningCodes, type NmrPredictionWarning } from "../../domain/warnings";
import { PROTON_COUPLING_REPORTING_THRESHOLD_HZ, reportedProtonCouplingHz } from "../ocl/coupling";
import { isPlainDrawing, isPlainSource, parseStructure, stereoisomerFills, stereoSurvey } from "./stereo";

/**
 * Gap between the two hydrogens of a split pair, in ppm. Rule-of-thumb defaults: they are NOT fitted to
 * any data set and are not predictions. They will go when a per-hydrogen model replaces the split.
 */
export const SPLIT_GAP_PPM = {
  /** sp3 CH2 bonded to a stereocentre. */
  sp3OneBond: 0.2,
  /** sp3 CH2 two bonds from the nearest stereocentre. */
  sp3TwoBonds: 0.1,
  /**
   * sp3 CH2 three or more bonds from the nearest stereocentre; also an open-chain CH2 that is
   * diastereotopic with no stereocentre at all (next to a prochiral centre, as in 3-pentanol).
   */
  sp3Distant: 0.05,
  /** sp3 ring CH2 that is diastereotopic only because of ring stereo (no stereocentre in the molecule). */
  sp3RingOnly: 0.25,
  /** Terminal =CH2 with two different groups on its partner carbon. */
  terminalAlkene: 0.15
} as const;

/** Coupling constants for a split pair, in Hz (magnitudes; typical textbook values, also not fitted). */
export const SPLIT_J_HZ = {
  /** |²J| between the two hydrogens of an sp3 CH2. */
  geminalSp3: 14,
  /** |²J| between the two hydrogens of a terminal =CH2. */
  geminalAlkene: 1.5,
  /** ³J from a =CH2 hydrogen to the vinylic H on the partner carbon, trans across the double bond. */
  vinylTrans: 17,
  /** ³J from a =CH2 hydrogen to the vinylic H on the partner carbon, cis across the double bond. */
  vinylCis: 10
} as const;

/**
 * The CLI compatibility marker for this behaviour. It belongs in NMR_PLUGIN_CAPABILITIES (src/index.ts),
 * beside "diastereotopic-disclosure", which stays.
 */
export const DIASTEREOTOPIC_SPLIT_CAPABILITY = "diastereotopic-split-estimate" as const;

/** Resonance flag on every split half; the second flag names the kind of site. */
export const DIASTEREOTOPIC_SPLIT_FLAG = "diastereotopic-split";
/** Largest molecule (heavy atoms) whose CH2 pairs this module analyses itself. */
export const MAX_ANALYSED_HEAVY_ATOMS = 30;

export const DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID = "chemdraft.h1-diastereotopic-split";
export const DIASTEREOTOPIC_SPLIT_ESTIMATOR_VERSION = "1";

/** The estimator behind a split half's shift, naming what the mean it splits came from. */
export function diastereotopicSplitEstimator(mean: NmrResonance): NmrEstimateProvenance {
  const origin = isRuleEstimated(mean)
    ? "rule-estimated"
    : mean.method ??
      (mean.evidence?.method === "gnn" ? "GNN prediction" : mean.evidence?.method === "hose-fragment" ? "HOSE lookup" : "predicted");
  return {
    id: DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID,
    version: DIASTEREOTOPIC_SPLIT_ESTIMATOR_VERSION,
    method: `rule-of-thumb diastereotopic CH2 split around the ${origin} mean`
  };
}

export const DIASTEREOTOPIC_SPLIT_SKIPPED_MESSAGE =
  "Diastereotopic CH2 hydrogens were not split for this structure (3D coordinates, isotope labels, enhanced stereo groups, more than one molecule, or too many undefined stereo elements); each CH2 is reported as one resonance.";

function splitMessage(count: number): string {
  return `${count} diastereotopic CH2 site(s) are shown as two ¹H signals each. The predictor gives one shift per carbon; the two hydrogens are placed at that shift ± half a rule-of-thumb gap (0.05–0.25 ppm) with typical geminal couplings. The split is a rule estimate, not a model prediction or a measured value.`;
}

/** Backends that emit a complete NMR_POTENTIALLY_DIASTEREOTOPIC_HYDROGENS disclosure for ¹H. */
const DISCLOSING_BACKENDS = new Set(["chemdraft.ocl-hose", "chemdraft.gnn-hose"]);
const DISCLOSURE_UNAVAILABLE_CODE = "NMR_DISCLOSURE_ANALYSIS_UNAVAILABLE";

export type SplitKind = "sp3" | "alkene";

export interface SplitSite {
  /** The CH2 carbon (OpenChemLib index of the parsed structure, as the predictors use). */
  atom: number;
  kind: SplitKind;
  gapPpm: number;
  /** For a terminal =CH2: its double-bond partner. */
  partner?: number;
}

export function isDiastereotopicSplitResonance(resonance: NmrResonance): boolean {
  return resonance.nucleus === "1H" && resonance.flags.includes(DIASTEREOTOPIC_SPLIT_FLAG);
}

function doubleBondPartner(molecule: OCL.Molecule, atom: number): number | undefined {
  for (let index = 0; index < molecule.getConnAtoms(atom); index++) {
    if (molecule.getConnBondOrder(atom, index) === 2) return molecule.getConnAtom(atom, index);
  }
  return undefined;
}

/** Gap for an sp3 CH2 from the bond distance to its nearest stereocentre (see SPLIT_GAP_PPM). */
function sp3Gap(molecule: OCL.Molecule, atom: number, stereocentres: readonly number[]): number {
  let nearest = Infinity;
  for (const centre of stereocentres) {
    const distance = molecule.getPathLength(atom, centre);
    if (distance > 0 && distance < nearest) nearest = distance;
  }
  if (nearest === 1) return SPLIT_GAP_PPM.sp3OneBond;
  if (nearest === 2) return SPLIT_GAP_PPM.sp3TwoBonds;
  if (Number.isFinite(nearest)) return SPLIT_GAP_PPM.sp3Distant;
  return molecule.isRingAtom(atom) ? SPLIT_GAP_PPM.sp3RingOnly : SPLIT_GAP_PPM.sp3Distant;
}

/**
 * The predictor's own list of CH2 carbons with distinct component-local hydrogen IDs, or undefined
 * when the result is not from a predictor that computes it or its check did not run in full.
 */
export function predictorDiastereotopicSites(result: NmrPredictionResult): ReadonlySet<number> | undefined {
  if (!DISCLOSING_BACKENDS.has(result.backend.id)) return undefined;
  const unavailable = result.warnings.some((warning) => {
    if (warning.code !== DISCLOSURE_UNAVAILABLE_CODE) return false;
    const check = (warning.details as { check?: unknown } | undefined)?.check;
    return check === undefined || check === "stereochemical" || check === "diastereotopic-hydrogen";
  });
  if (unavailable) return undefined;
  return new Set(
    result.warnings
      .filter((warning) => warning.code === NmrWarningCodes.PotentiallyDiastereotopicHydrogens)
      .flatMap((warning) => warning.atomIndices ?? [])
  );
}

/**
 * Which of `atoms` of a plain drawing have diastereotopic hydrogens in every stereoisomer the drawing
 * allows. Undefined when those cannot be enumerated (see stereoisomerFills).
 */
function diastereotopicInEveryStereoisomer(molecule: OCL.Molecule, atoms: readonly number[]): Set<number> | undefined {
  const fills = stereoisomerFills(molecule);
  if (!fills) return undefined;
  let diastereotopic = new Set(atoms);
  for (const fill of fills) {
    // The added hydrogens come after every atom already there, so each carbon keeps its index.
    const explicit = fill.getCompactCopy();
    explicit.addImplicitHydrogens();
    explicit.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
    const ids = explicit.getDiastereotopicAtomIDs();
    const distinct = new Set<number>();
    for (const atom of diastereotopic) {
      const attached: number[] = [];
      for (let index = 0; index < explicit.getAllConnAtoms(atom); index++) {
        const neighbor = explicit.getConnAtom(atom, index);
        if (explicit.getAtomicNo(neighbor) === 1) attached.push(neighbor);
      }
      if (attached.length === 2 && ids[attached[0]] !== ids[attached[1]]) distinct.add(atom);
    }
    diastereotopic = distinct;
    if (diastereotopic.size === 0) break;
  }
  return diastereotopic;
}

interface Analysis {
  molecule: OCL.Molecule;
  /** Every CH2 / terminal =CH2 carbon that could be split, analysed or not. */
  candidates: ReadonlySet<number>;
  sites: Map<number, SplitSite>;
  /** The molecule has candidate CH2 carbons that were not analysed (not a plain drawing, or too large). */
  skipped: boolean;
}

function analyse(structure: ChemicalStructureInput, predictorSites?: ReadonlySet<number>): Analysis {
  const sites = new Map<number, SplitSite>();
  const molecule = parseStructure(structure);
  molecule.ensureHelperArrays(OCL.Molecule.cHelperParities);
  const heavy = molecule.getAtoms();

  const candidates: { atom: number; kind: SplitKind; partner?: number }[] = [];
  for (let atom = 0; atom < heavy; atom++) {
    if (molecule.getAtomicNo(atom) !== 6 || molecule.isAromaticAtom(atom) || molecule.getAllHydrogens(atom) !== 2) continue;
    const pi = molecule.getAtomPi(atom);
    if (pi === 0) {
      candidates.push({ atom, kind: "sp3" });
    } else if (pi === 1) {
      const partner = doubleBondPartner(molecule, atom);
      if (partner !== undefined && molecule.getAtomicNo(partner) === 6 && molecule.getAtomPi(partner) === 1) {
        candidates.push({ atom, kind: "alkene", partner });
      }
    }
  }
  const candidateAtoms = new Set(candidates.map((candidate) => candidate.atom));
  if (candidates.length === 0) return { molecule, candidates: candidateAtoms, sites, skipped: false };

  let diastereotopic: ReadonlySet<number> | undefined;
  if (isPlainSource(structure) && isPlainDrawing(molecule)) {
    const survey = stereoSurvey(molecule);
    // The predictor's list is exact where nothing is undrawn (OpenChemLib would otherwise pick a
    // configuration arbitrarily). The own analysis grows with the molecule and its stereoisomers.
    if (predictorSites && survey.unknownAtoms.length + survey.unknownBonds.length === 0) diastereotopic = predictorSites;
    else if (heavy <= MAX_ANALYSED_HEAVY_ATOMS) {
      diastereotopic = diastereotopicInEveryStereoisomer(molecule, candidates.map((candidate) => candidate.atom));
    }
  }
  if (!diastereotopic) return { molecule, candidates: candidateAtoms, sites, skipped: true };

  const stereocentres: number[] = [];
  for (let atom = 0; atom < heavy; atom++) if (molecule.isAtomStereoCenter(atom)) stereocentres.push(atom);
  for (const candidate of candidates) {
    if (!diastereotopic.has(candidate.atom)) continue;
    const gapPpm = candidate.kind === "alkene" ? SPLIT_GAP_PPM.terminalAlkene : sp3Gap(molecule, candidate.atom, stereocentres);
    sites.set(candidate.atom, { ...candidate, gapPpm });
  }
  return { molecule, candidates: candidateAtoms, sites, skipped: false };
}

/**
 * The CH2 sites whose two hydrogens are diastereotopic, keyed by carbon. Atom indices are those of the
 * structure as parsed by OpenChemLib (the predictors' indexing). `predictorSites` is a predictor's own
 * list for this structure (predictorDiastereotopicSites), reused where it is exact.
 */
export function findDiastereotopicSites(
  structure: ChemicalStructureInput,
  predictorSites?: ReadonlySet<number>
): Map<number, SplitSite> {
  return analyse(structure, predictorSites).sites;
}

/** The predictor's coupling merge tolerance (src/providers/ocl/coupling.ts), in Hz. */
const J_MERGE_TOLERANCE = 0.6;
const NAMES: Record<number, string> = { 1: "d", 2: "t", 3: "q", 4: "quint", 5: "sext", 6: "sept" };

/**
 * The label the predictor's first-order builder gives a set of merged coupling groups: d/t/q... for one
 * group, a compound label such as dq or ddd for several, and "m" once any group of a compound pattern
 * has more than three partners (the same collapse the builder applies).
 */
function labelFor(groups: readonly NmrCoupling[]): string {
  if (groups.length === 0) return "s";
  const order = (group: NmrCoupling) => group.partnerCount * (group.partnerNucleus === "2H" ? 2 : 1);
  if (groups.length === 1) return NAMES[order(groups[0])] ?? "m";
  const letters = groups.map((group) => (order(group) <= (group.partnerNucleus === "2H" ? 6 : 3) ? NAMES[order(group)] : "m"));
  return letters.includes("m") ? "m" : letters.join("");
}

/** Merge couplings of one kind and nucleus with near-equal J, then label them, as the predictor's builder does. */
function multipletOf(couplings: readonly NmrCoupling[]): NonNullable<NmrResonance["multiplet"]> {
  const merged: NmrCoupling[] = [];
  const reported = couplings.filter((coupling) =>
    coupling.partnerNucleus === "2H" ? coupling.jHz > 0 : coupling.jHz >= PROTON_COUPLING_REPORTING_THRESHOLD_HZ
  );
  for (const coupling of [...reported].sort((a, b) => b.jHz - a.jHz)) {
    const existing = merged.find((group) =>
      group.kind === coupling.kind &&
      group.partnerNucleus === coupling.partnerNucleus &&
      Math.abs(group.jHz - coupling.jHz) <= J_MERGE_TOLERANCE
    );
    if (existing) existing.partnerCount += coupling.partnerCount;
    else merged.push({ ...coupling });
  }
  merged.sort((a, b) => b.jHz - a.jHz);
  return { label: labelFor(merged), couplings: merged };
}

function isAldehydeCarbon(molecule: OCL.Molecule, atom: number): boolean {
  if (molecule.getAtomicNo(atom) !== 6 || molecule.getAllHydrogens(atom) !== 1) return false;
  for (let index = 0; index < molecule.getConnAtoms(atom); index++) {
    if (molecule.getAtomicNo(molecule.getConnAtom(atom, index)) === 8 && molecule.getConnBondOrder(atom, index) === 2) return true;
  }
  return false;
}

/**
 * The predictor's own vicinal coupling from the hydrogens on `host` to those on its neighbour
 * `neighbor` (its J constant and kind, labile partners treated as in the request), to `partners` of them.
 */
function vicinalCoupling(
  molecule: OCL.Molecule,
  host: number,
  neighbor: number,
  partners: number,
  ignoreLabileHydrogens: boolean
): NmrCoupling | undefined {
  const jHz = reportedProtonCouplingHz(molecule, host, neighbor, ignoreLabileHydrogens);
  if (!(jHz > 0) || partners <= 0) return undefined;
  const kind: NmrCoupling["kind"] = molecule.isAromaticAtom(host) && molecule.isAromaticAtom(neighbor)
    ? "aromatic-ortho"
    : isAldehydeCarbon(molecule, host) || isAldehydeCarbon(molecule, neighbor) ? "aldehyde" : "vicinal";
  return { jHz, partnerCount: partners, kind, toAtomIndex: neighbor };
}

/** The unsplit resonance's provenance fields, without the ones it does not have. */
function meanProvenanceOf(resonance: NmrResonance): NmrPredictedMeanProvenance {
  const provenance: NmrPredictedMeanProvenance = {
    source: resonance.source,
    method: resonance.method,
    tier: resonance.tier,
    evidence: resonance.evidence,
    reference: resonance.reference,
    disagreesWithReference: resonance.disagreesWithReference,
    modelDeclines: resonance.modelDeclines,
    uncertainty: resonance.uncertainty,
    crossCheck: resonance.crossCheck
  };
  for (const key of Object.keys(provenance) as (keyof NmrPredictedMeanProvenance)[]) {
    if (provenance[key] === undefined) delete provenance[key];
  }
  return provenance;
}

/**
 * Whether a ¹H resonance's own counts say it is an unsplit pair: two protons on every carbon it covers.
 * A per-atom equivalentCount, where given, must be 2; where it is missing, equivalentNuclei must say two
 * per carbon; and equivalentNuclei, where given, must be two per carbon. No count at all is no agreement.
 */
export function isUnsplitPairCount(resonance: NmrResonance): boolean {
  const refs = resonance.atomRefs;
  if (refs.length === 0) return false;
  const total = resonance.equivalentNuclei;
  if (total !== undefined && total !== 2 * refs.length) return false;
  return refs.every((ref) => (ref.equivalentCount === undefined ? total !== undefined : ref.equivalentCount === 2));
}

/** 1e-6 ppm, the grid split shifts are kept on to drop floating-point noise (1.3199999… → 1.32). */
const SHIFT_GRID = 1e6;
const onGrid = (value: number): number => Math.round(value * SHIFT_GRID) / SHIFT_GRID;

/**
 * The two halves' shifts, [downfield, upfield], around `mean` by `gapPpm`: mean ± the half gap. The
 * half gap is put on the 1e-6 grid first; the halves are put on it only when the mean already is, so
 * that the two always average to the mean itself (rounding each half on its own could move it).
 */
export function splitShifts(mean: number, gapPpm: number): [number, number] {
  const half = onGrid(gapPpm / 2);
  const exact = onGrid(mean) === mean;
  return [exact ? onGrid(mean + half) : mean + half, exact ? onGrid(mean - half) : mean - half];
}

export interface DiastereotopicSplitOptions {
  /** As in the request (NmrPredictionOptions.ignoreLabileHydrogens); default true. */
  ignoreLabileHydrogens?: boolean;
}

/**
 * Split every diastereotopic CH2 resonance of a ¹H result into two one-H-per-carbon resonances at
 * mean ± gap / 2. A resonance is split only when every carbon it covers is a split site of the same kind
 * and gap. Returns `result` itself (the same object) when nothing is split and nothing is to be said;
 * never throws (an analysis failure leaves the result as it was).
 */
export function withDiastereotopicSplit(
  result: NmrPredictionResult,
  structure: ChemicalStructureInput,
  options: DiastereotopicSplitOptions = {}
): NmrPredictionResult {
  if (!result.resonances.some((resonance) => resonance.nucleus === "1H")) return result;
  try {
    return splitResult(result, structure, options.ignoreLabileHydrogens ?? true);
  } catch {
    return result;
  }
}

function splitResult(
  result: NmrPredictionResult,
  structure: ChemicalStructureInput,
  ignoreLabileHydrogens: boolean
): NmrPredictionResult {
  const analysis = analyse(structure, predictorDiastereotopicSites(result));
  const { molecule, sites } = analysis;

  /** A ¹H resonance on candidate CH2 carbons only, two H each: what a split would apply to. */
  const coversOnlyCh2 = (resonance: NmrResonance, carbons: { has(atom: number): boolean }): boolean =>
    resonance.nucleus === "1H" &&
    !isTypicalEstimated(resonance) &&
    !resonance.flags.includes("exchangeable-proton") &&
    isUnsplitPairCount(resonance) &&
    resonance.atomRefs.every((ref) => carbons.has(ref.sourceAtomIndex));

  // Say once that the structure was not analysed, but only where a CH2 resonance could have split.
  const skippedWarning: NmrPredictionWarning[] =
    analysis.skipped && result.resonances.some((resonance) => coversOnlyCh2(resonance, analysis.candidates))
      ? [{ code: NmrWarningCodes.DiastereotopicSplitSkipped, severity: "info", message: DIASTEREOTOPIC_SPLIT_SKIPPED_MESSAGE }]
      : [];
  const unchanged = skippedWarning.length > 0 ? { ...result, warnings: [...result.warnings, ...skippedWarning] } : result;
  if (sites.size === 0) return unchanged;

  const splitSites = (resonance: NmrResonance): SplitSite[] | undefined => {
    if (!coversOnlyCh2(resonance, sites)) return undefined;
    const covered = resonance.atomRefs.map((ref) => sites.get(ref.sourceAtomIndex)!);
    const first = covered[0];
    if (covered.some((site) => site.kind !== first.kind || site.gapPpm !== first.gapPpm)) return undefined;
    return covered;
  };

  // The carbons actually split, and the vinylic partners of split =CH2 carbons: their coupling to the
  // two CH2 hydrogens becomes one trans and one cis coupling instead of the predictor's single estimate.
  const splitAtoms = new Map<number, SplitSite>();
  for (const resonance of result.resonances) {
    for (const site of splitSites(resonance) ?? []) splitAtoms.set(site.atom, site);
  }
  if (splitAtoms.size === 0) return unchanged;
  const isVinylPair = (alkene: number, partner: number) => {
    const site = splitAtoms.get(alkene);
    return site?.kind === "alkene" && site.partner === partner && molecule.getAllHydrogens(partner) === 1;
  };
  const vinylPartners = new Set(
    [...splitAtoms.values()].flatMap((site) =>
      site.partner !== undefined && isVinylPair(site.atom, site.partner) ? [site.partner] : []
    )
  );

  /** First-order couplings of a hydrogen on `host`, rebuilt from its heavy neighbours. */
  const neighbourCouplings = (host: number, equivalentHosts: ReadonlySet<number>, half: 0 | 1 | undefined): NmrCoupling[] => {
    const couplings: NmrCoupling[] = [];
    for (let index = 0; index < molecule.getConnAtoms(host); index++) {
      const neighbor = molecule.getConnAtom(host, index);
      if (half !== undefined && neighbor === splitAtoms.get(host)?.partner && isVinylPair(host, neighbor)) {
        // A split =CH2 hydrogen to the vinylic H: trans for the first of the pair, cis for the second.
        couplings.push({ jHz: half === 0 ? SPLIT_J_HZ.vinylTrans : SPLIT_J_HZ.vinylCis, partnerCount: 1, kind: "other", toAtomIndex: neighbor });
      } else if (half === undefined && isVinylPair(neighbor, host)) {
        // The vinylic H to the two hydrogens of a split =CH2.
        couplings.push({ jHz: SPLIT_J_HZ.vinylTrans, partnerCount: 1, kind: "other", toAtomIndex: neighbor });
        couplings.push({ jHz: SPLIT_J_HZ.vinylCis, partnerCount: 1, kind: "other", toAtomIndex: neighbor });
      } else if (equivalentHosts.has(neighbor)) {
        // A CH2 split from the same resonance: its hydrogen in this half is equivalent to ours (no visible
        // coupling), its hydrogen in the other half is now a different signal.
        const coupling = half !== undefined && splitAtoms.has(neighbor)
          ? vicinalCoupling(molecule, host, neighbor, 1, ignoreLabileHydrogens)
          : undefined;
        if (coupling) couplings.push(coupling);
      } else {
        const coupling = vicinalCoupling(molecule, host, neighbor, molecule.getAllHydrogens(neighbor), ignoreLabileHydrogens);
        if (coupling) couplings.push(coupling);
      }
    }
    return couplings;
  };

  const resonances = result.resonances.flatMap((resonance): NmrResonance[] => {
    const split = splitSites(resonance);
    // The predictor's H–D couplings are kept as predicted; every H–H coupling is rebuilt.
    const deuterium = (resonance.multiplet?.couplings ?? []).filter((coupling) => coupling.partnerNucleus !== undefined);
    const covered = new Set(resonance.atomRefs.map((ref) => ref.sourceAtomIndex));
    if (split) {
      const [site] = split;
      const geminal: NmrCoupling = {
        jHz: site.kind === "sp3" ? SPLIT_J_HZ.geminalSp3 : SPLIT_J_HZ.geminalAlkene,
        partnerCount: 1,
        kind: "other",
        toAtomIndex: site.atom
      };
      // Everything that describes the predicted mean moves into meanProvenance; the half itself is a
      // rule estimate and claims no model tier, reference match or uncertainty of its own.
      const {
        source: _source,
        method: _method,
        tier: _tier,
        evidence: _evidence,
        reference: _reference,
        disagreesWithReference: _disagrees,
        modelDeclines: _declines,
        uncertainty: _uncertainty,
        crossCheck: _crossCheck,
        ...rest
      } = resonance;
      const meanProvenance = meanProvenanceOf(resonance);
      const estimator = diastereotopicSplitEstimator(resonance);
      const shifts = splitShifts(resonance.deltaPpm, site.gapPpm);
      return ([0, 1] as const).map((half): NmrResonance => {
        const diastereotopicSplit: NmrDiastereotopicSplit = {
          half: half === 0 ? "a" : "b",
          site: site.kind,
          meanPpm: resonance.deltaPpm,
          gapPpm: site.gapPpm,
          meanProvenance
        };
        return {
          ...rest,
          id: `${resonance.id}-${diastereotopicSplit.half}`,
          source: "rule-estimate",
          evidence: { method: "rule-estimated", estimator },
          deltaPpm: shifts[half],
          atomRefs: resonance.atomRefs.map((ref) => ({ ...ref, equivalentCount: 1 })),
          equivalentNuclei: resonance.atomRefs.length,
          multiplet: multipletOf([...deuterium, geminal, ...neighbourCouplings(site.atom, covered, half)]),
          diastereotopicSplit,
          flags: [...resonance.flags, DIASTEREOTOPIC_SPLIT_FLAG, `${DIASTEREOTOPIC_SPLIT_FLAG}:${site.kind}`]
        };
      });
    }
    const partner = resonance.nucleus === "1H" ? resonance.atomRefs.find((ref) => vinylPartners.has(ref.sourceAtomIndex)) : undefined;
    if (partner && resonance.multiplet) {
      // The vinylic H on the partner carbon: its shift is untouched; its couplings are rebuilt with the
      // trans/cis pair to the now-distinct =CH2 hydrogens.
      return [{ ...resonance, multiplet: multipletOf([...deuterium, ...neighbourCouplings(partner.sourceAtomIndex, covered, undefined)]) }];
    }
    return [resonance];
  });

  const splitCarbons = [...splitAtoms.keys()].sort((a, b) => a - b);
  return {
    ...result,
    resonances,
    warnings: [
      ...result.warnings,
      {
        code: NmrWarningCodes.DiastereotopicSplitEstimated,
        severity: "info",
        message: splitMessage(splitCarbons.length),
        atomIndices: splitCarbons,
        details: {
          methyleneSiteCount: splitCarbons.length,
          estimator: DIASTEREOTOPIC_SPLIT_ESTIMATOR_ID,
          gapPpm: Object.fromEntries(splitCarbons.map((atom) => [String(atom), splitAtoms.get(atom)!.gapPpm]))
        }
      },
      ...skippedWarning
    ]
  };
}
