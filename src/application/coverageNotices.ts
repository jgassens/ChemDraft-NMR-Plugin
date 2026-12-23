/**
 * Notices whose wording depends on what the finished result shows.
 *
 * A provider knows why it gave some atoms no value, but not what the result will show there: another
 * method, a typical-value estimate or a neighbor's signal may still cover them. It therefore hands over
 * a reason with the atoms and the facts, never a sentence about the outcome. `renderNotices` writes
 * every such sentence once, after all signals are final, from four sets per nucleus: atoms covered by a
 * model, lookup or rule signal, atoms with a typical-value estimate, atoms with nothing to show (the
 * hydrogen a parser invents on M–C=O), and atoms truly without a shift. Notices that say nothing about
 * coverage stay ordinary warnings and pass through in place.
 */
import {
  isRuleEstimated,
  isTypicalEstimated,
  type NmrNucleus,
  type NmrPredictionResult,
  type NmrResonance
} from "../domain/contracts";
import { joinElementList } from "../domain/metals";
import { nucleusLabel } from "../domain/nucleusLabel";
import { nmrWarning, NmrWarningCodes, type NmrPredictionWarning } from "../domain/warnings";
import { GNN_DECLINE_RULE_DESCRIPTIONS, type GnnDeclineRule } from "../providers/gnn/domainRules";
import { groupTypicalEstimates } from "../report/typicalEstimateDisplay";

export type CoverageReason =
  /** The database has no match; `ruleReason` says why no rule estimate applies (¹H and ¹³C). */
  | { reason: "no-match"; nucleus: NmrNucleus; atoms: readonly number[]; environmentCode?: string; ruleReason?: string }
  /** Exchangeable protons the request asked to ignore; `protonCounts` runs parallel to `atoms`. */
  | { reason: "labile"; nucleus: "1H"; atoms: readonly number[]; protonCounts: readonly number[] }
  /** The model declined these atoms; one group per distinct set of rules. */
  | { reason: "declined"; nucleus: NmrNucleus; groups: readonly DeclinedGroup[] }
  | {
      reason: "model-failure";
      nucleus: NmrNucleus;
      failure: "unavailable" | "data" | "inference";
      cause?: string;
      message: string;
      atoms?: readonly number[];
    }
  | { reason: "fluorine-type"; atoms: readonly number[]; type: string }
  /** A notice about a lookup value itself (a thin match): said only where that value is what is shown. */
  | { reason: "lookup-value"; nucleus: NmrNucleus; atoms: readonly number[]; notice: NmrPredictionWarning }
  | UnsupportedElementReason
  /** Marks where the counts of rule estimates and of omitted atoms go. */
  | { reason: "summary" };

export interface DeclinedGroup {
  rules: readonly GnnDeclineRule[];
  atoms: readonly number[];
  featurizerError?: string;
}

export interface UnsupportedElementReason {
  reason: "unsupported-element";
  atoms: readonly number[];
  elements: readonly string[];
  /** Metals that count under the rule in `domain/metals.ts`; the other elements get the general sentence. */
  metals: readonly string[];
  /** Atoms of the other elements and the atoms bonded to them. */
  nearOthers: readonly number[];
  /** Atoms of an unsaturated ring drawn beside the metal but not bonded to it. */
  separateRingAtoms: readonly number[];
  /** A plain metal–nitrogen bond may have cost the amine a hydrogen. */
  amineOnMetal: boolean;
}

export type PendingNotice = NmrPredictionWarning | CoverageReason;

/** A provider's signals before the estimate step. `result.warnings` stays empty until the notices are written. */
export interface PredictionDraft {
  result: NmrPredictionResult;
  notices: readonly PendingNotice[];
}

export interface FinalCoverage {
  resonances: readonly NmrResonance[];
  nuclei: readonly NmrNucleus[];
  /** M–C=O carbons whose ¹H only the parser added. */
  suppressedHosts?: ReadonlySet<number>;
  /** ¹H hosts without a signal of their own whose hydrogens are all counted in another atom's signal. */
  countedElsewhere?: ReadonlySet<number>;
}

export const AMINE_NOTICE = "Hydrogens on an amine bound to the metal may be missing; draw them as atoms to include them.";
export const SEPARATE_RING_NOTICE =
  "An unsaturated ring drawn next to the metal but not bonded to it is predicted as a free molecule.";
const TYPICAL_ESTIMATE_NOTICE =
  "Signals labeled est. with a range are typical-value estimates, drawn where no model, lookup, or applicable rule estimate gave a value. Each shows its range and basis and is not a match.";

export function metalNotice(metals: readonly string[]): string {
  const list = joinElementList(metals);
  return `This predictor was not trained on ${list} compounds. Values it gives near ${list} have reduced confidence and are not corrected for the metal.`;
}

export function f19TypeNotPredictedMessage(type: string, estimated = true): string {
  return `¹⁹F prediction covers CF3 groups only in this version; ${estimated ? `a typical-value estimate is shown for ${type}` : `${type} is not predicted`}.`;
}

/**
 * A draft from a predictor that returns only finished warnings. Their codes, atoms and details are
 * read, never their text: a no-match warning becomes a reason again, and the counts are taken anew.
 */
export function draftFromResult({ warnings, ...result }: NmrPredictionResult): PredictionDraft {
  const counted: readonly string[] = [NmrWarningCodes.RuleEstimated, NmrWarningCodes.PartialPrediction];
  const superseded: readonly string[] = [NmrWarningCodes.TypicalEstimated, NmrWarningCodes.LabileProtonOmitted];
  const firstCount = warnings.findIndex((warning) => counted.includes(warning.code));
  return {
    result: { ...result, resonances: result.resonances.filter((resonance) => !isTypicalEstimated(resonance)), warnings: [] },
    notices: warnings.flatMap((warning, index): PendingNotice[] => {
      if (superseded.includes(warning.code)) return [];
      if (counted.includes(warning.code)) return index === firstCount ? [{ reason: "summary" }] : [];
      const { nucleus, environmentCode, estimateInapplicableReason } = warning.details ?? {};
      if (warning.code !== NmrWarningCodes.NoFragmentMatch || !nucleus || !warning.atomIndices?.length) return [warning];
      return [{
        reason: "no-match",
        nucleus: nucleus as NmrNucleus,
        atoms: warning.atomIndices,
        ...(typeof environmentCode === "string" ? { environmentCode } : {}),
        ...(typeof estimateInapplicableReason === "string" ? { ruleReason: estimateInapplicableReason } : {})
      }];
    })
  };
}

/** The one place that says what became of the atoms a provider gave no value. */
export function renderNotices(notices: readonly PendingNotice[], final: FinalCoverage): NmrPredictionWarning[] {
  const coverage = new Map(final.nuclei.map((nucleus) => [nucleus, new NucleusCoverage(nucleus, final)]));
  const of = (nucleus: NmrNucleus) => coverage.get(nucleus) ?? new NucleusCoverage(nucleus, final);

  const render = (notice: CoverageReason): NmrPredictionWarning[] => {
    switch (notice.reason) {
      case "no-match":
        return noMatchWarning(notice, of(notice.nucleus));
      case "labile": {
        const absent = new Set(of("1H").absent(notice.atoms));
        const count = notice.protonCounts.reduce((sum, protons, index) => sum + (absent.has(notice.atoms[index]) ? protons : 0), 0);
        return count === 0 ? [] : [nmrWarning(
          NmrWarningCodes.LabileProtonOmitted, `${count} exchangeable (labile) proton(s) were omitted.`, { severity: "info" }
        )];
      }
      case "declined": {
        const parts = notice.groups.flatMap((group) => declinedWarning(notice.nucleus, group, of(notice.nucleus)));
        return parts.length === 0 ? [] : [mergeWarnings(parts)];
      }
      case "model-failure":
        return [modelFailureWarning(notice, of(notice.nucleus))];
      case "fluorine-type":
        return [nmrWarning(
          NmrWarningCodes.FluorineTypeNotPredicted,
          f19TypeNotPredictedMessage(notice.type, of("19F").absent(notice.atoms).length === 0),
          { atomIndices: notice.atoms, details: { nucleus: "19F", fluorineType: notice.type } }
        )];
      case "lookup-value":
        return of(notice.nucleus).signals.some((signal) => isDatabaseMatch(signal) && touches(signal, notice.atoms))
          ? [notice.notice]
          : [];
      case "unsupported-element":
        return [unsupportedElementWarning(notice, final.resonances)];
      case "summary":
        return [...ruleEstimateSummary(final), ...omissionSummary(notices, of, final)];
    }
  };
  return [...notices.flatMap((notice) => "reason" in notice ? render(notice) : [notice]), ...typicalEstimateSummary(final)];
}

/** Which atoms of one nucleus the finished result covers, and how. */
class NucleusCoverage {
  readonly signals: readonly NmrResonance[];
  private readonly estimatedAtoms: ReadonlySet<number>;
  private readonly coveredAtoms: ReadonlySet<number>;
  private readonly suppressed: ReadonlySet<number>;

  constructor(readonly nucleus: NmrNucleus, final: FinalCoverage) {
    this.signals = final.resonances.filter((resonance) => resonance.nucleus === nucleus);
    this.estimatedAtoms = new Set(atomsOf(this.signals.filter(isTypicalEstimated)));
    this.coveredAtoms = new Set([
      ...atomsOf(this.signals.filter((signal) => !isTypicalEstimated(signal))),
      ...(nucleus === "1H" ? final.countedElsewhere ?? [] : [])
    ]);
    this.suppressed = (nucleus === "1H" ? final.suppressedHosts : undefined) ?? new Set();
  }

  /** The atoms that have this nucleus at all. */
  real(atoms: readonly number[]): number[] {
    return atoms.filter((atom) => !this.suppressed.has(atom));
  }

  estimated(atoms: readonly number[]): number[] {
    return this.real(atoms).filter((atom) => this.estimatedAtoms.has(atom));
  }

  absent(atoms: readonly number[]): number[] {
    return this.real(atoms).filter((atom) => !this.estimatedAtoms.has(atom) && !this.coveredAtoms.has(atom));
  }
}

function noMatchWarning(
  { nucleus, atoms, environmentCode, ruleReason }: Extract<CoverageReason, { reason: "no-match" }>,
  coverage: NucleusCoverage
): NmrPredictionWarning[] {
  const estimated = coverage.estimated(atoms);
  const absent = coverage.absent(atoms);
  const sentence = (named: readonly number[], outcome: string): string[] => named.length === 0 ? [] : [
    `No ${nucleusLabel(nucleus)} database match${ruleReason === undefined ? "" : " or applicable rule estimate"} for ` +
      `atom${named.length === 1 ? "" : "s"} ${named.join(", ")}; ${outcome}${ruleReason === undefined ? "" : ` (${ruleReason})`}.`
  ];
  if (estimated.length + absent.length === 0) return [];
  return [nmrWarning(
    NmrWarningCodes.NoFragmentMatch,
    [...sentence(estimated, "a typical-value estimate is shown"), ...sentence(absent, "the resonance was omitted")].join(" "),
    {
      atomIndices: atoms.filter((atom) => estimated.includes(atom) || absent.includes(atom)),
      details: {
        nucleus,
        ...(environmentCode === undefined ? {} : { environmentCode }),
        ...(ruleReason === undefined ? {} : { estimateInapplicableReason: ruleReason }),
        ...outcomeDetails(estimated, absent)
      }
    }
  )];
}

function declinedWarning(nucleus: NmrNucleus, group: DeclinedGroup, coverage: NucleusCoverage): NmrPredictionWarning[] {
  const atoms = coverage.real(group.atoms).sort((a, b) => a - b);
  if (atoms.length === 0) return [];
  const estimated = coverage.estimated(atoms);
  const absent = coverage.absent(atoms);
  const where = `${nucleusLabel(nucleus)} ${nucleus === "1H" ? "host atoms" : "atoms"}`;
  const sentences = [
    `GNN prediction withheld for ${where} ${atoms.join(", ")} (zero-based): ${group.rules.map((rule) => GNN_DECLINE_RULE_DESCRIPTIONS[rule]).join("; ")}.`,
    "The HOSE lookup value is shown instead where one exists.",
    ...(estimated.length === 0 ? []
      : [`${estimated.length === 1 ? "A typical-value estimate is" : "Typical-value estimates are"} shown for ${where} ${estimated.join(", ")}.`]),
    ...(absent.length === 0 ? []
      : [`No HOSE lookup value exists for ${absent.length === atoms.length ? "them" : `atoms ${absent.join(", ")}`}, so no shift is shown there.`])
  ];
  return [nmrWarning(NmrWarningCodes.GnnDeclined, sentences.join(" "), {
    atomIndices: atoms,
    details: {
      nucleus,
      rules: [...group.rules],
      ...outcomeDetails(estimated, absent),
      ...(group.featurizerError === undefined ? {} : { featurizerError: group.featurizerError })
    }
  })];
}

/** The machine-readable form of a coverage sentence: which of the named atoms got what. */
function outcomeDetails(estimated: readonly number[], absent: readonly number[]): Record<string, unknown> {
  return {
    ...(estimated.length > 0 ? { estimatedAtoms: estimated } : {}),
    ...(absent.length > 0 ? { withoutShiftAtoms: absent } : {})
  };
}

function modelFailureWarning(
  { nucleus, failure, cause, message, atoms }: Extract<CoverageReason, { reason: "model-failure" }>,
  { signals }: NucleusCoverage
): NmrPredictionWarning {
  const label = nucleusLabel(nucleus);
  const lead = failure === "unavailable" ? `The ${label} GNN model is unavailable (${cause})`
    : failure === "data" ? `The ${label} model data could not be loaded`
    : `GNN inference failed for ${label}`;
  const shown = signals.length === 0 ? `no ${label} shift is shown` : `${label} shifts are ${methodList(signals)}`;
  return nmrWarning(
    failure === "inference" ? NmrWarningCodes.GnnInferenceFailed : NmrWarningCodes.GnnModelUnavailable,
    `${lead}; ${shown}. ${message}`,
    { ...(atoms ? { atomIndices: atoms } : {}), details: { nucleus, ...(cause === undefined ? {} : { reason: cause }) } }
  );
}

/**
 * One notice for every unsupported element. Metals that count get the metal sentences; any other
 * unsupported element (Si, Se, or a plain counter-ion such as Na⁺) the general one.
 */
function unsupportedElementWarning(notice: UnsupportedElementReason, resonances: readonly NmrResonance[]): NmrPredictionWarning {
  const { elements, metals } = notice;
  const others = elements.filter((element) => !metals.includes(element));
  const nearby = resonances.filter((resonance) => touches(resonance, notice.nearOthers));
  const general = `Unsupported element(s) ${others.join(", ")} are preserved` + (nearby.every(isDatabaseMatch)
    ? ", but shifts involving them are omitted unless a database match exists."
    : `; the shifts shown on or next to them are ${methodList(nearby)}.`);
  const sentences = [
    ...(metals.length > 0 ? [metalNotice(metals)] : []),
    ...(notice.amineOnMetal ? [AMINE_NOTICE] : []),
    ...(resonances.some((resonance) => touches(resonance, notice.separateRingAtoms)) ? [SEPARATE_RING_NOTICE] : []),
    ...(others.length > 0 ? [general] : [])
  ];
  return nmrWarning(NmrWarningCodes.UnsupportedElement, sentences.join(" "), {
    atomIndices: notice.atoms,
    details: { elements, ...(metals.length > 0 ? { metals } : {}) }
  });
}

function ruleEstimateSummary({ resonances, nuclei }: FinalCoverage): NmrPredictionWarning[] {
  const estimates = resonances.filter(isRuleEstimated);
  if (estimates.length === 0) return [];
  const lists = nuclei.flatMap((nucleus) => {
    const atoms = atomsOf(estimates.filter((resonance) => resonance.nucleus === nucleus));
    return atoms.length > 0 ? [`${nucleusLabel(nucleus)} ${nucleus === "1H" ? "host atoms" : "atoms"} ${atoms.join(", ")}`] : [];
  });
  return [nmrWarning(
    NmrWarningCodes.RuleEstimated,
    `${estimates.length} resonance(s) had no database match and are shown as rule estimates (est.): ${lists.join("; ")}. Atom indices are zero-based; ¹H indices identify the host atom.`,
    { atomIndices: atomsOf(estimates) }
  )];
}

function omissionSummary(
  notices: readonly PendingNotice[],
  coverage: (nucleus: NmrNucleus) => NucleusCoverage,
  { resonances }: FinalCoverage
): NmrPredictionWarning[] {
  let phosphorus = 0;
  let others = 0;
  for (const notice of notices) {
    if (!("reason" in notice) || notice.reason !== "no-match") continue;
    const count = coverage(notice.nucleus).absent(notice.atoms).length;
    if (notice.nucleus === "31P") phosphorus += count;
    else others += count;
  }
  return [
    ...(others > 0 ? [nmrWarning(
      NmrWarningCodes.PartialPrediction,
      `${others} unmatched atom environment(s) were omitted because no applicable rule estimate exists.`,
      { details: { omittedEnvironmentCount: others } }
    )] : []),
    ...(phosphorus > 0 && resonances.length > 0 ? [nmrWarning(
      NmrWarningCodes.PartialPrediction,
      `${phosphorus} phosphorus atom(s) were omitted because no ³¹P database environment matched.`,
      { details: { omittedEnvironmentCount: phosphorus, nucleus: "31P" } }
    )] : [])
  ];
}

function typicalEstimateSummary({ resonances }: FinalCoverage): NmrPredictionWarning[] {
  const typical = resonances.filter(isTypicalEstimated);
  if (typical.length === 0) return [];
  const nuclei = [...new Set(typical.map((resonance) => resonance.nucleus))];
  return [nmrWarning(NmrWarningCodes.TypicalEstimated, TYPICAL_ESTIMATE_NOTICE, {
    atomIndices: atomsOf(typical),
    details: {
      ...(nuclei.length === 1 ? { nucleus: nuclei[0] } : {}),
      nuclei,
      estimatedSignalCount: groupTypicalEstimates(typical).length
    }
  })];
}

/**
 * Several warnings of one code as one: atomIndices become the sorted union, the messages are kept in
 * full (each names its own atoms), and details keep the keys all entries agree on, the union of the
 * outcome atoms, and an `entries` list of every original details object.
 */
export function mergeWarnings(group: readonly NmrPredictionWarning[]): NmrPredictionWarning {
  if (group.length === 1) return group[0];
  const entries = group.map((warning) => warning.details ?? {});
  const shared = Object.fromEntries(Object.entries(entries[0]).filter(([key, value]) =>
    entries.every((details) => JSON.stringify(details[key]) === JSON.stringify(value))
  ));
  for (const key of ["estimatedAtoms", "withoutShiftAtoms"]) {
    const atoms = sortedAtoms(entries.flatMap((details) => (details[key] as readonly number[] | undefined) ?? []));
    if (atoms.length > 0) shared[key] = atoms;
  }
  return {
    ...group[0],
    message: [...new Set(group.map((warning) => warning.message))].join(" "),
    atomIndices: sortedAtoms(group.flatMap((warning) => warning.atomIndices ?? [])),
    details: { ...shared, entries }
  };
}

/** What the given signals are, for "¹H shifts are …". */
function methodList(resonances: readonly NmrResonance[]): string {
  return joinElementList([
    ...(resonances.some((resonance) => resonance.evidence?.method === "gnn") ? ["GNN predictions"] : []),
    ...(resonances.some(isDatabaseMatch) ? ["HOSE lookup values"] : []),
    ...(resonances.some(isRuleEstimated) ? ["rule estimates (≈, no range)"] : []),
    ...(resonances.some(isTypicalEstimated) ? ["typical-value estimates (est. with a range)"] : [])
  ]);
}

function isDatabaseMatch(resonance: NmrResonance): boolean {
  return resonance.evidence?.method === "hose-fragment" || resonance.evidence?.method === "fixture-fragment";
}

function touches(resonance: NmrResonance, atoms: readonly number[]): boolean {
  return resonance.atomRefs.some((ref) => atoms.includes(ref.sourceAtomIndex));
}

function atomsOf(resonances: readonly NmrResonance[]): number[] {
  return sortedAtoms(resonances.flatMap((resonance) => resonance.atomRefs.map((ref) => ref.sourceAtomIndex)));
}

function sortedAtoms(atoms: readonly number[]): number[] {
  return [...new Set(atoms)].sort((a, b) => a - b);
}
