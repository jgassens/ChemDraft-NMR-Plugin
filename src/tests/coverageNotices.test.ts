// @vitest-environment node
import type { PluginPanelReport } from "@chemdraft/plugin-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { normalizeStructure } from "../application/normalizeStructure";
import { applyDiastereotopicSplit } from "../application/predictSelectedStructure";
import { isRuleEstimated, isTypicalEstimated, type NmrNucleus, type NmrPredictionRequest, type NmrPredictionResult, type NmrPredictor, type NmrResonance } from "../domain/contracts";
import { METAL_BOUND_ESTIMATE_FLAG, NEAR_METAL_FLAG } from "../domain/metals";
import { NmrWarningCodes, type NmrPredictionWarning } from "../domain/warnings";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import type { GnnModelProvider } from "../providers/gnn/runtime";
import { OclHosePredictor } from "../providers/ocl/OclHosePredictor";
import { composePredictionReport } from "../report/composePredictionReport";
import { renderStickSpectrumSvg } from "../report/stickSpectrumSvg";
import { DRAWINGS, molfileOf, neighborsOf, protonsOf, type Drawing } from "./drawnStructures";
import { MODEL_MODES, modelsFor, startWorkerEntry } from "./workerHarness";

const NUCLEI = ["1H", "13C", "19F", "31P"] as const satisfies readonly NmrNucleus[];
const ELEMENT = { "13C": "C", "19F": "F", "31P": "P" } as const;

const F19_SCOPE_CODES: readonly string[] = [NmrWarningCodes.FluorineMultipleEnvironments, NmrWarningCodes.FluorineTypeNotPredicted];

const sorted = (atoms: Iterable<number>): number[] => [...new Set(atoms)].sort((a, b) => a - b);
const atomsOf = (resonances: readonly NmrResonance[]): number[] =>
  sorted(resonances.flatMap((resonance) => resonance.atomRefs.map((ref) => ref.sourceAtomIndex)));
const count = (resonances: readonly NmrResonance[]): number =>
  resonances.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 1), 0);
const numbers = (list: string): number[] => list.split(", ").map(Number);

/** What the text of the notices says became of each atom. An unknown sentence about an omission fails. */
function readNotices(warnings: readonly NmrPredictionWarning[]) {
  const omitted: number[] = [];
  const unmatched: number[] = [];
  const estimated: number[] = [];
  const claims = { typeEstimated: false, noShift: false, matchesOnly: false, omittedEnvironments: 0, labileProtons: 0 };
  for (const { message } of warnings) {
    let withheld: number[] = [];
    let rest = message;
    const read = (pattern: RegExp, use: (match: RegExpMatchArray) => void): void => {
      for (const match of rest.matchAll(pattern)) use(match);
      rest = rest.replace(pattern, "");
    };
    // One declined group at a time: "them" means the atoms of its own group.
    for (const part of message.split(/(?=GNN prediction withheld for )/)) {
      withheld = numbers(/^GNN prediction withheld for \S+ (?:host )?atoms ([\d, ]+) \(zero-based\)/.exec(part)?.[1] ?? "");
      if (part.includes("No HOSE lookup value exists for them, so no shift is shown there.")) omitted.push(...withheld);
    }
    read(/No HOSE lookup value exists for them, so no shift is shown there\./g, () => undefined);
    read(/No HOSE lookup value exists for atoms ([\d, ]+), so no shift is shown there\./g, (match) => omitted.push(...numbers(match[1])));
    read(/No [^.;]*? for atoms? ([\d, ]+); the resonance was omitted[^.]*\./g, (match) => {
      omitted.push(...numbers(match[1]));
      unmatched.push(...numbers(match[1]));
    });
    read(/No [^.;]*? for atoms? ([\d, ]+); a typical-value estimate is shown[^.]*\./g, (match) => estimated.push(...numbers(match[1])));
    read(/typical-value estimates? (?:is|are) shown for \S+ (?:host )?atoms ([\d, ]+)\./gi, (match) => estimated.push(...numbers(match[1])));
    read(/^(\d+) (?:unmatched atom environment|phosphorus atom)\(s\) were omitted[^.]*\./g, (match) => { claims.omittedEnvironments += Number(match[1]); });
    read(/^(\d+) exchangeable \(labile\) proton\(s\) were omitted\./g, (match) => { claims.labileProtons += Number(match[1]); });
    read(/; a typical-value estimate is shown for \S+-F\./g, () => { claims.typeEstimated = true; });
    read(/no \S+ shift is shown\.|; \S+ is not predicted\./g, () => { claims.noShift = true; });
    // The deuterium notice speaks of couplings here, not of a signal.
    read(/geminal H–D is omitted because[^.]*\./g, () => undefined);
    read(/, but shifts involving them are omitted unless a database match exists\./g, () => { claims.matchesOnly = true; });
    expect(rest, `unread sentence in: ${message}`).not.toMatch(/omitted|no shift|not predicted|is shown for/i);
  }
  return { omitted: sorted(omitted), unmatched: sorted(unmatched), estimated: sorted(estimated), ...claims };
}

/** Each notice about atoms without a match or a prediction names all of its atoms that got a typical estimate, in both forms. */
function expectExactEstimates(warnings: readonly NmrPredictionWarning[], estimatedAtoms: readonly number[]): void {
  const codes: readonly string[] = [NmrWarningCodes.NoFragmentMatch, NmrWarningCodes.GnnDeclined];
  for (const warning of warnings.filter(({ code }) => codes.includes(code))) {
    const expected = sorted(warning.atomIndices!.filter((atom) => estimatedAtoms.includes(atom)));
    expect(readNotices([warning]).estimated, warning.message).toEqual(expected);
    expect(readDetails([warning]).estimated, `${warning.code} details`).toEqual(expected);
  }
}

/** The same two sets as the machine-readable details give them. */
function readDetails(warnings: readonly NmrPredictionWarning[]) {
  const all = (key: string) => sorted(warnings.flatMap((warning) => (warning.details?.[key] as number[] | undefined) ?? []));
  return { omitted: all("withoutShiftAtoms"), estimated: all("estimatedAtoms") };
}

function reportParts(report: PluginPanelReport, nucleus: NmrNucleus) {
  const table = report.sections.find((section) => section.kind === "table");
  const figure = report.sections.find((section) => section.kind === "linkedFigure" && section.spectrum.nucleus === nucleus);
  const legend = report.sections.find((section) => /estimate legend$/i.test(section.title ?? ""));
  const rows = table?.kind === "table"
    ? table.rows.map((cells) => Object.fromEntries(table.columns.map((column, index) => [column, cells[index]])))
    : [];
  return {
    rows,
    peaks: figure?.kind === "linkedFigure" ? figure.spectrum.peaks : [],
    caption: figure?.kind === "linkedFigure" ? figure.caption ?? "" : "",
    legendTitle: legend?.title,
    legend: legend && "body" in legend ? legend.body : "",
    text: JSON.stringify(report.sections)
  };
}

/** Labels, legend and caption describe each kind of estimate exactly when it is there. */
function expectTrueReport(result: NmrPredictionResult, report: PluginPanelReport, nucleus: NmrNucleus): void {
  const { rows, peaks, caption, legendTitle, legend, text } = reportParts(report, nucleus);
  const typical = result.resonances.filter(isTypicalEstimated);
  const rules = result.resonances.filter((resonance) => isRuleEstimated(resonance) || resonance.flags.includes("diastereotopic-split"));
  for (const estimate of typical) {
    const [atom] = atomsOf([estimate]);
    const digits = nucleus === "1H" ? 1 : 0;
    const [value, low, high] = [estimate.deltaPpm, estimate.range!.lowPpm, estimate.range!.highPpm].map((ppm) => ppm.toFixed(digits));
    const peak = peaks.find((candidate) => candidate.atomIndices.includes(atom) && candidate.label?.startsWith("est. "));
    expect(peak?.label?.replace(/ ×\d+$/, "")).toBe(`est. ${value} (${low} to ${high})`);
    const row = rows.find((cells) => numbers(cells.Atoms).includes(atom) && cells.Environment.includes(estimate.basis!));
    expect(row?.Confidence).toContain(`range ${low} to ${high} ppm`);
  }
  for (const estimate of rules) {
    expect(peaks.find((peak) => peak.id === estimate.id)?.label).toMatch(/^-?[\d.]+ est\.$/);
  }
  expect(legendTitle).toBe(typical.length > 0
    ? rules.length > 0 ? "Estimate legend" : "Typical-estimate legend"
    : rules.length > 0 ? "Rule-estimate legend" : undefined);
  expect(legend.includes("est. value (low to high)")).toBe(typical.length > 0);
  expect(caption.includes("the brackets give the range")).toBe(typical.length > 0);
  expect(/without a range/.test(caption) && /without a range/.test(legend)).toBe(typical.length > 0 && rules.length > 0);
  expect(caption.includes("not a measured integral")).toBe(peaks.some((peak) => / ×\d+$/.test(peak.label ?? "")));
  if (/Every (shown|predicted) shift/.test(text)) expect(typical).toEqual([]);
  expectTrueConfidenceNote(typical, text);
}

/** A notice about a missing or failing model lists exactly the methods of the shown shifts. */
function expectTrueFailureNotice({ warnings, resonances }: NmrPredictionResult): void {
  const failures: readonly string[] = [NmrWarningCodes.GnnModelUnavailable, NmrWarningCodes.GnnInferenceFailed];
  for (const failure of warnings.filter((warning) => failures.includes(warning.code))) {
    // A split CH2 pair is one lookup value until the split, which has its own notice.
    const isSplit = (resonance: NmrResonance) => resonance.flags.includes("diastereotopic-split");
    const facts: [string, boolean][] = [
      ["shift is shown", resonances.length === 0],
      ["HOSE lookup values", resonances.some((resonance) => resonance.source === "lookup" || isSplit(resonance))],
      ["rule estimates (≈, no range)", resonances.some((resonance) => isRuleEstimated(resonance) && !isSplit(resonance))],
      ["typical-value estimates (est. with a range)", resonances.some(isTypicalEstimated)]
    ];
    for (const [phrase, isTrue] of facts) expect([phrase, failure.message.includes(phrase)]).toEqual([phrase, isTrue]);
  }
}

/** Metal-bound estimates are low; the others have no tier. */
function expectTrueConfidenceNote(typical: readonly NmrResonance[], text: string): void {
  const onMetal = new Set(typical.map((resonance) => resonance.flags.includes(METAL_BOUND_ESTIMATE_FLAG)));
  expect(text.includes("They have no confidence tier.")).toBe(onMetal.size === 1 && onMetal.has(false));
  expect(text.includes("They are directly metal-bound and have low confidence.")).toBe(onMetal.size === 1 && onMetal.has(true));
  expect(text.includes("other typical estimates have no confidence tier")).toBe(onMetal.size === 2);
}

function requestFor(drawing: Drawing, nuclei: readonly NmrNucleus[], ignoreLabileHydrogens = false): NmrPredictionRequest {
  return {
    structure: { format: "molfile-v2000", value: molfileOf(drawing) },
    nuclei,
    options: { statistic: "median", hoseLevels: [4, 3, 2, 1], ...(ignoreLabileHydrogens ? { ignoreLabileHydrogens } : {}) },
    sourceFingerprint: "fixture"
  };
}

describe.each(MODEL_MODES)("through the worker entry with the models %s", (mode) => {
  let worker: Awaited<ReturnType<typeof startWorkerEntry>>;
  beforeAll(async () => { worker = await startWorkerEntry(mode); });
  afterAll(() => worker.stop());
  const models = modelsFor(mode);
  const withoutEstimates = new GnnShiftPredictor({ models, typicalEstimates: false, now: () => "t" });

  it.each(Object.entries(DRAWINGS) as [string, Drawing][])("%s: signals kept, nuclei counted once, notices true", async (_name, drawing) => {
    const protons = protonsOf(drawing);
    for (const nucleus of NUCLEI) {
      const request = requestFor(drawing, [nucleus], nucleus === "1H");
      const { result, report } = await worker.runReport(request.structure, nucleus);
      const before = applyDiastereotopicSplit(await withoutEstimates.predict(request), request);
      const typical = result.resonances.filter(isTypicalEstimated);

      // Every signal of a model, a lookup or a rule stays as it was; only M–C=O loses a hydrogen the parser invented.
      const hasNucleus = (atom: number): boolean => nucleus === "1H"
        ? protons.some((proton) => proton.hosts.includes(atom) || proton.drawn === atom)
        : drawing.atoms[atom] === ELEMENT[nucleus];
      const kept = before.resonances.filter((resonance) => atomsOf([resonance]).some(hasNucleus));
      expect(before.resonances.every((resonance) => kept.includes(resonance) || atomsOf([resonance]).every((atom) => drawing.atoms[atom] === "C"))).toBe(true);
      expect(result.resonances.filter((resonance) => !isTypicalEstimated(resonance))).toEqual(JSON.parse(JSON.stringify(kept)));

      // Each nucleus once, or as often as the signals that were there before already counted it.
      const covered = new Set(atomsOf(kept));
      const expected = nucleus === "1H"
        ? protons.reduce((sum, { hosts }) => sum + Math.max(1, new Set(hosts.filter((host) => covered.has(host))).size), 0)
        : drawing.atoms.filter((element) => element === ELEMENT[nucleus]).length;
      expect(count(result.resonances)).toBe(expected);

      // The notices and their details agree with each other, the signals and the drawing.
      const said = readNotices(result.warnings);
      const details = readDetails(result.warnings);
      expect(details.omitted).toEqual(said.omitted);
      expect(said.omitted.filter(hasNucleus)).toEqual([]);
      expect(said.omitted.filter((atom) => atomsOf(result.resonances).includes(atom))).toEqual([]);
      const estimatedAtoms = atomsOf(typical);
      // No sentence lists these: ¹H on a drawn hydrogen of its own or on O (exchangeable), and ¹⁹F outside the CF3 scope.
      const outsideScope = result.warnings.some((warning) => F19_SCOPE_CODES.includes(warning.code));
      const named = estimatedAtoms.filter((atom) =>
        nucleus === "1H" ? !["H", "O"].includes(drawing.atoms[atom]) : !(nucleus === "19F" && outsideScope));
      expect(said.estimated).toEqual(named);
      expect(details.estimated).toEqual(named);
      expectExactEstimates(result.warnings, estimatedAtoms);
      const summary = result.warnings.filter((warning) => warning.code === "NMR_TYPICAL_ESTIMATED");
      expect(summary.map((warning) => warning.atomIndices)).toEqual(typical.length > 0 ? [estimatedAtoms] : []);
      expect(said.omittedEnvironments).toBe(said.unmatched.length);
      expect(said.labileProtons).toBe(0);
      if (said.noShift) expect(result.resonances).toEqual([]);
      if (said.typeEstimated) expect(typical).toEqual(result.resonances);
      expectTrueFailureNotice(result);
      if (said.matchesOnly) {
        const unsupported = result.warnings.find((warning) => warning.code === "NMR_UNSUPPORTED_ELEMENT")!.atomIndices!
          .filter((atom) => drawing.atoms[atom] === "Si");
        const near = unsupported.flatMap((atom) => [atom, ...neighborsOf(drawing, atom).map((next) => next.atom)]);
        for (const resonance of result.resonances) {
          if (atomsOf([resonance]).some((atom) => near.includes(atom))) expect(resonance.evidence?.method).toBe("hose-fragment");
        }
      }

      expectTrueReport(result, report, nucleus);

      // The same notices with no estimate to describe.
      const bare = readNotices(before.warnings);
      expect(bare).toMatchObject({ estimated: [], typeEstimated: false });
      expect(bare.omitted.filter((atom) => atomsOf(before.resonances).includes(atom))).toEqual([]);
      if (bare.noShift) expect(before.resonances).toEqual([]);
    }
  }, 60_000);

  it.each([
    ["[Na+].[H-]", "Na+ H-", [1]], ["[Li+].[H-]", "Li+ H-", [1]], ["[K+].[H-]", "K+ H-", [1]],
    ["[Ca+2].[H-].[H-]", "Ca2+ H- H-", [1, 2]], ["[H+].[Cl-]", "H+ Cl-", [0]]
  ] as const)("%s: one marked estimate per hydrogen drawn without bonds, in every format", async (smiles, name, hydrogens) => {
    const drawing: Drawing = DRAWINGS[name];
    const structures = [
      { format: "smiles", value: smiles },
      { format: "molfile-v2000", value: molfileOf(drawing) },
      { format: "molfile-v2000", value: withAtomLineCharges(drawing) }
    ] as const;
    for (const structure of structures) {
      const { molecule } = normalizeStructure(structure);
      for (const atom of hydrogens) {
        expect([molecule.getAtomicNo(atom), molecule.getAtomCharge(atom), molecule.getAllHydrogens(atom)]).toEqual([1, drawing.charges![atom], 0]);
      }
      const { result, report } = await worker.runReport(structure, "1H");
      expect(result.resonances.map((resonance) => atomsOf([resonance]))).toEqual(hydrogens.map((atom) => [atom]));
      expect(count(result.resonances)).toBe(hydrogens.length);
      for (const resonance of result.resonances) {
        expect(resonance).toMatchObject({
          source: "typical-estimate", estimateRule: "nucleus-wide", deltaPpm: 4.26, range: { lowPpm: 1.11, highPpm: 8.47 }, flags: ["typical-estimated"]
        });
        expect(resonance.basis).toMatch(/^Too few values for hydrogen drawn without bonds; wide value for any ¹H: median of all /);
      }
      expect(readNotices(result.warnings)).toMatchObject({ omitted: [], omittedEnvironments: 0, labileProtons: 0, noShift: false });
      const { rows, peaks } = reportParts(report, "1H");
      expect(peaks.map((peak) => [peak.label, peak.atomIndices, peak.intensity]))
        .toEqual([[`est. 4.3 (1.1 to 8.5)${hydrogens.length > 1 ? ` ×${hydrogens.length}` : ""}`, hydrogens, hydrogens.length]]);
      expect(rows).toHaveLength(1);
      expect(rows[0].Confidence).toContain("range 1.1 to 8.5 ppm");
    }
  });

  it("[H+].[Cl-]: the legend says the index is the hydrogen atom itself", async () => {
    const { report } = await worker.runReport({ format: "smiles", value: "[H+].[Cl-]" }, "1H");
    expect(reportParts(report, "1H").legend).toContain(
      "¹H indices identify host atoms, but an estimate for a hydride, a hydrogen drawn without bonds, a hydrogen shared between atoms or H₂ identifies the hydrogen atom itself."
    );
  });

  it("[Na+].[H-] with valence field 15 (zero valence): one ¹H signal with 1 H on the hydrogen atom", async () => {
    const drawing: Drawing = DRAWINGS["Na+ H-"];
    const lines = molfileOf(drawing).split("\n");
    for (const atom of [0, 1]) lines[4 + atom] = `${lines[4 + atom].slice(0, 48)} 15${lines[4 + atom].slice(51)}`;
    const structure = { format: "molfile-v2000", value: lines.join("\n") } as const;
    expect(lines[4].slice(48, 51)).toBe(" 15");
    const { result } = await worker.runReport(structure, "1H");
    expect(result.resonances).toHaveLength(1);
    expect(atomsOf(result.resonances)).toEqual([1]);
    expect(count(result.resonances)).toBe(1);
  });

  // The reference is a salt too: a charge anywhere already keeps the rule estimate away.
  it("[Na+].[H-].CCO: leaves the ethanol signals unchanged", async () => {
    const signals = async (value: string, offset: number) =>
      (await worker.runReport({ format: "smiles", value }, "1H")).result.resonances.map(({ id: _id, atomRefs, ...signal }) =>
        ({ ...signal, atomRefs: atomRefs.map((ref) => ({ ...ref, sourceAtomIndex: ref.sourceAtomIndex - offset })) }));
    const mixed = await signals("[Na+].[H-].CCO", 2);
    expect(mixed.filter((signal) => signal.atomRefs[0].sourceAtomIndex >= 0)).toEqual(await signals("[Na+].[Cl-].CCO", 2));
    expect(mixed.filter((signal) => signal.atomRefs[0].sourceAtomIndex < 0)).toMatchObject([{ source: "typical-estimate", equivalentNuclei: 1 }]);
  });

  it.each([
    ["CCO[3H]", 0], ["CCN([3H])[3H]", 0], ["CCN([3H])", 1], ["CCO[2H]", 0], ["CCN([2H])[2H]", 0]
  ])("%s: %i ¹H on the heteroatom, and no notice that D or T was omitted", async (value, hydrogens) => {
    const { result } = await worker.runReport({ format: "smiles", value }, "1H");
    const onHetero = result.resonances.filter((resonance) => atomsOf([resonance]).includes(2));
    expect(count(onHetero)).toBe(hydrogens);
    expect(onHetero.every(isTypicalEstimated)).toBe(true);
    expect(message(result, NmrWarningCodes.LabileProtonOmitted)).toBe("");
  });
});

/** The drawing with its charges in the atom lines instead of `M  CHG`. */
function withAtomLineCharges(drawing: Drawing): string {
  const lines = molfileOf({ ...drawing, charges: {} }).split("\n");
  for (const [atom, charge] of Object.entries(drawing.charges ?? {})) {
    const line = lines[4 + Number(atom)];
    lines[4 + Number(atom)] = `${line.slice(0, 36)}${String(4 - charge).padStart(3)}${line.slice(39)}`;
  }
  return lines.join("\n");
}

it("counts only ¹H as omitted when the estimate step is off", async () => {
  const bare = new GnnShiftPredictor({ models: modelsFor("absent"), typicalEstimates: false, now: () => "t" });
  for (const [value, omitted] of [["CCO", 1], ["CCO[3H]", 0], ["CCN([3H])", 1], ["CCN([3H])[3H]", 0], ["CCN([2H])[2H]", 0]] as const) {
    expect(message(await bare.predict(smilesRequest(value, ["1H"])), NmrWarningCodes.LabileProtonOmitted), value)
      .toBe(omitted === 0 ? "" : `${omitted} exchangeable (labile) proton(s) were omitted.`);
  }
});

function smilesRequest(value: string, nuclei: readonly NmrNucleus[]): NmrPredictionRequest {
  return { ...requestFor(DRAWINGS.ethanol, nuclei, true), structure: { format: "smiles", value } };
}

/** What the command shows for `request`: the prediction, its split CH₂ groups and the report. */
async function show(predictor: GnnShiftPredictor, request: NmrPredictionRequest) {
  const result = applyDiastereotopicSplit(await predictor.predict(request), request);
  const report = composePredictionReport({
    objectId: "m1", documentId: "d1", pageId: "p1",
    structureFormat: request.structure.format, structure: request.structure.value, sourceFingerprint: "fixture"
  }, result);
  return { result, report };
}

const constantModels = (ppm: number): GnnModelProvider => ({
  load: async (nucleus) => ({
    status: "ready",
    model: { nucleus, sha256: "test", run: async (input) => Float32Array.from(input.features.heavyAtomIndexMap, () => ppm) }
  })
});

/** A lookup whose only match is one ¹H signal at `atoms`. */
function lookupAt(atoms: readonly number[], ppm: number): NmrPredictor {
  const inner = new OclHosePredictor({ typicalEstimates: false, now: () => "t" });
  const match: NmrResonance = {
    id: "match", nucleus: "1H", source: "lookup", deltaPpm: ppm, equivalentNuclei: atoms.length, flags: [],
    atomRefs: atoms.map((atom) => ({ sourceAtomIndex: atom, element: "H", equivalentCount: 1 })),
    evidence: { method: "hose-fragment", matchedSphere: 2, sampleCount: 5 }
  };
  return {
    getCapabilities: () => inner.getCapabilities(),
    predict: async (request) => ({ ...(await inner.predict(request)), resonances: [match], warnings: [] })
  };
}

const message = (result: NmrPredictionResult, code: string): string =>
  result.warnings.filter((warning) => warning.code === code).map((warning) => warning.message).join(" ");

describe("notices that used to contradict a drawn peak", () => {
  const predictor = new GnnShiftPredictor({ models: modelsFor("on"), now: () => "t" });

  it.each([
    ["Cu(κ2-BH4)(PPh3)2", 0, 4], ["Ru(κ2-H2BH2)", 0, 4], ["Li-H-BH3", 0, 4], ["agostic Pd", 0, 1]
  ] as const)("%s: no omission at the metal, whose hydrogens are in the other host's peak", async (name, metal, hydrogens) => {
    const { result } = await show(predictor, requestFor(DRAWINGS[name], ["1H"], true));
    expect(result.resonances.some(isTypicalEstimated)).toBe(false);
    const host = neighborsOf(DRAWINGS[name], neighborsOf(DRAWINGS[name], metal).find((next) => next.element === "H")!.atom)
      .find((next) => next.atom !== metal)!.atom;
    expect(result.resonances.find((resonance) => atomsOf([resonance]).includes(host))?.equivalentNuclei).toBe(hydrogens);
    expect(readNotices(result.warnings)).toMatchObject({ omitted: [], estimated: [], omittedEnvironments: 0 });
    expect(message(result, NmrWarningCodes.NoFragmentMatch)).toBe("");
  });

  it("names a host that still has an uncounted hydrogen when the estimate step is off", async () => {
    const bare = new GnnShiftPredictor({ models: constantModels(1), typicalEstimates: false, now: () => "t" });
    // Ru: its own hydride. Ge: three hydrogens beside the one that boron's signal counts.
    const hydride = await bare.predict(requestFor(DRAWINGS["RuH(κ2-H2BH2)"], ["1H"]));
    const germane = await bare.predict(requestFor({ atoms: ["B", "H", "Ge"], bonds: [[0, 1, 1], [1, 2, 1]] }, ["1H"]));
    for (const [result, covered, open] of [[hydride, [1], [0]], [germane, [0], [2]]] as const) {
      expect(atomsOf(result.resonances)).toEqual(covered);
      expect(readNotices(result.warnings).omitted).toEqual(open);
    }
  });

  it("CF3+: the decline names the estimate it shows, not an omission", async () => {
    const { result } = await show(predictor, requestFor(DRAWINGS["CF3+"], ["19F"]));
    expect(result.resonances.map((resonance) => Math.round(resonance.deltaPpm))).toEqual([-75]);
    expect(readNotices(result.warnings)).toMatchObject({ omitted: [], estimated: [0, 2, 3] });
    expect(readDetails(result.warnings)).toEqual({ omitted: [], estimated: [0, 2, 3] });
  });

  it.each(["CO", "CN", "C(=O)O"])("CT3CH2%s: only the CT3 has no shift; its neighbor shows a lookup value", async (tail) => {
    const { result } = await show(predictor, smilesRequest(`[3H]C([3H])([3H])C${tail}`, ["1H"]));
    expect(result.resonances.find((resonance) => atomsOf([resonance]).includes(4))?.source).toBe("lookup");
    const decline = result.warnings.find((warning) => warning.code === NmrWarningCodes.GnnDeclined)!;
    expect(decline.atomIndices).toEqual([1, 4]);
    expect(decline.details?.withoutShiftAtoms).toEqual([1]);
    expect(readNotices(result.warnings)).toMatchObject({ omitted: [1], omittedEnvironments: 1 });
  });

  it("CT4: a genuine absence keeps its notices", async () => {
    const { result } = await show(predictor, requestFor(DRAWINGS.CT4, ["1H"], true));
    expect(result.resonances).toEqual([]);
    expect(readNotices(result.warnings)).toMatchObject({ omitted: [0], unmatched: [0], omittedEnvironments: 1 });
  });

  it("dimethylsilane: names the method of the Si–H and Si–CH3 shifts instead of an omission", async () => {
    const { result } = await show(predictor, requestFor(DRAWINGS.dimethylsilane, ["1H"], true));
    expect(result.resonances.map((resonance) => resonance.source)).toEqual(["model", "model"]);
    expect(message(result, NmrWarningCodes.UnsupportedElement)).toMatch(/shifts shown on or next to them are GNN predictions\.$/);
  });

  it("ethanol without a model: lists the rule value apart from the ranged estimate", async () => {
    for (const mode of ["absent", "failed"] as const) {
      const without = new GnnShiftPredictor({ models: modelsFor(mode), now: () => "t" });
      const { result } = await show(without, requestFor(DRAWINGS.ethanol, ["1H"], true));
      expect(result.resonances.map((resonance) => resonance.source)).toEqual(["lookup", "rule-estimate", "typical-estimate"]);
      const failure = message(result, mode === "absent" ? NmrWarningCodes.GnnModelUnavailable : NmrWarningCodes.GnnInferenceFailed);
      expect(failure).toContain("HOSE lookup values, rule estimates (≈, no range) and typical-value estimates (est. with a range)");
    }
  });
});

describe("notices keep nuclei and hosts apart", () => {
  it("gives each nucleus its own decline notice for tetramethylgermane", async () => {
    const result = await new GnnShiftPredictor({ models: constantModels(1), now: () => "t" }).predict(smilesRequest("C[Ge](C)(C)C", ["1H", "13C"]));
    const declines = result.warnings.filter((warning) => warning.code === NmrWarningCodes.GnnDeclined);
    expect(declines.map((warning) => [warning.details?.nucleus, warning.atomIndices])).toEqual([["1H", [0, 2, 3, 4]], ["13C", [0, 2, 3, 4]]]);
    expect(declines[0].message).not.toContain("¹³C");
    expect(declines[1].message).not.toContain("¹H");
  });

  it("keeps a lookup signal when only some of its hosts are M–C=O carbons, and drops it when all are", async () => {
    const carbons = (drawing: Drawing) => drawing.atoms.flatMap((element, atom) => element === "C" ? [atom] : []);
    const shownFor = async (drawing: Drawing) => new GnnShiftPredictor({
      models: constantModels(1), hose: lookupAt(carbons(drawing), 9.5), now: () => "t"
    }).predict(requestFor(drawing, ["1H"], true));

    const formyl = await shownFor(DRAWINGS["Fe(CO)4(CHO)"]);
    expect(formyl.resonances).toHaveLength(1);
    expect(formyl.resonances[0]).toMatchObject({ source: "lookup", deltaPpm: 9.5, equivalentNuclei: 5 });
    const carbonyl = await shownFor(DRAWINGS["Cr(CO)6"]);
    expect(carbonyl.resonances).toEqual([]);
    expect(readNotices(carbonyl.warnings).omitted).toEqual([]);
  });
});

describe("report wording follows the methods shown", () => {
  const predictor = new GnnShiftPredictor({ models: modelsFor("on"), now: () => "t" });

  it("2-butanol: a ranged estimate and a rule value never read the same", async () => {
    const { result, report } = await show(predictor, requestFor(DRAWINGS["2-butanol"], ["1H"], true));
    const { peaks, caption, legend } = reportParts(report, "1H");
    const labels = peaks.map((peak) => peak.label ?? "").filter((label) => label.includes("est."));
    expect(labels).toEqual(["1.52 est.", "1.32 est.", expect.stringMatching(/^est\. 4\.2 \(1\.8 to 10\.\d\)$/)]);
    expect(caption).toContain("two peaks labeled value est., without a range");
    expect(legend).toContain("est. value (low to high) = typical-value estimate");
    expect(legend).toContain("value est., without a range,");
    const svg = renderStickSpectrumSvg(result);
    expect(svg).toContain("est. value (low to high) = typical estimate; value est. = rule estimate");
  });

  it("benzotrifluoride: limits the model and the lookup, not every fluorine in the product", async () => {
    const { report } = await show(predictor, smilesRequest("FC(F)(F)c1ccccc1", ["19F"]));
    const { text, legendTitle } = reportParts(report, "19F");
    expect(text).toContain("gets no model or lookup value");
    expect(text).not.toMatch(/gets no ¹⁹F shift|no shift is shown/);
    expect(legendTitle).toBeUndefined();
  });

  it("fluorobenzene: claims a GNN prediction only for the nuclei that have one", async () => {
    const all = reportParts((await show(predictor, smilesRequest("Fc1ccccc1", ["1H", "13C", "19F"]))).report, "19F");
    expect(all.text).toMatch(/Every shown (¹H and ¹³C|¹³C and ¹H) shift is a GNN prediction\./);
    expect(all.text).not.toContain("Every shown shift");
    const alone = reportParts((await show(predictor, smilesRequest("Fc1ccccc1", ["1H", "13C"]))).report, "1H");
    expect(alone.text).toContain("Every shown shift is a GNN prediction.");
  });

  it("says that a merged peak's height counts nuclei", async () => {
    const without = new GnnShiftPredictor({ models: modelsFor("absent"), now: () => "t" });
    const merged = reportParts((await show(without, requestFor(DRAWINGS.diborane, ["1H"], true))).report, "1H");
    expect(merged.peaks.map((peak) => [peak.label?.split(" ×")[1], peak.intensity])).toEqual([["6", 6]]);
    expect(merged.caption).toContain("its height counts the N nuclei behind them and is not a measured integral");
    const single = reportParts((await show(without, requestFor(DRAWINGS.bifluoride, ["1H"], true))).report, "1H");
    expect(single.caption).not.toContain("×N");
  });
});

describe("the tier texts and the Method column", () => {
  const NO_HOSE_VALUE = "with no HOSE value, a marked estimate is shown for any nuclei that no other signal covers.";
  const on = new GnnShiftPredictor({ models: modelsFor("on"), now: () => "t" });

  function tierText(report: PluginPanelReport, title: string): string {
    const section = report.sections.find((candidate) => candidate.title === title);
    return section && "body" in section ? section.body : "";
  }
  const methodOf = (report: PluginPanelReport, atom: number) =>
    reportParts(report, "1H").rows.find((row) => numbers(row.Atoms).includes(atom))?.Method;

  it("Cu(κ2-BH4)(PMe3): promises no estimate where boron's signal counts the hydrogens", async () => {
    const drawing: Drawing = {
      atoms: ["Cu", "B", "H", "H", "P", "C", "C", "C", "H", "H"],
      bonds: [[1, 2, 1], [1, 3, 1], [0, 2, 1], [0, 3, 1], [0, 4, 1], [4, 5, 1], [4, 6, 1], [4, 7, 1], [1, 8, 1], [1, 9, 1]]
    };
    const { result, report } = await show(on, requestFor(drawing, ["1H"], true));
    expect(result.resonances.some(isTypicalEstimated)).toBe(false);
    expect(result.resonances.find((resonance) => atomsOf([resonance]).includes(1))?.equivalentNuclei).toBe(4);
    expect(tierText(report, "GNN tiers")).toContain(NO_HOSE_VALUE);
    expect(tierText(report, "GNN tiers")).not.toContain("typical-value estimate");
  });

  it("CT3CH2CH2CH3: promises no estimate for the CT3, which has no ¹H", async () => {
    const { result, report } = await show(on, smilesRequest("[3H]C([3H])([3H])CCC", ["1H"]));
    expect(atomsOf(result.resonances)).toEqual([4, 5, 6]);
    expect(result.resonances.some(isTypicalEstimated)).toBe(false);
    expect(tierText(report, "GNN tiers")).toContain(NO_HOSE_VALUE);
    expect(tierText(report, "GNN tiers")).not.toContain("typical-value estimate");
  });

  it("benzotrifluoride: the ¹⁹F tier text says the same", async () => {
    const { report } = await show(on, smilesRequest("FC(F)(F)c1ccccc1", ["19F"]));
    expect(tierText(report, "¹⁹F GNN tiers")).toContain(`${NO_HOSE_VALUE} These figures and tiers apply to CF3 groups only.`);
    expect(tierText(report, "¹⁹F GNN tiers")).not.toContain("typical-value estimate");
  });

  it("ethanol with a failing model: the CH2 at 3.50 is a rule estimate, not a lookup value", async () => {
    const failed = new GnnShiftPredictor({ models: modelsFor("failed"), now: () => "t" });
    const { result, report } = await show(failed, requestFor(DRAWINGS.ethanol, ["1H"], true));
    expect(result.resonances.map((resonance) => resonance.method)).toEqual(["HOSE lookup", "HOSE lookup", "Typical estimate"]);
    expect(reportParts(report, "1H").rows.map((row) => [row["δ (ppm)"], row.Method])).toEqual([
      ["≈4.2", "Typical estimate"], ["≈3.50", "Rule estimate"], ["1.09", "HOSE lookup"]
    ]);
  });

  it("a structure above the size limit of the model: the declined CH2 of ethanol is a rule estimate", async () => {
    const { result, report } = await show(on, smilesRequest(`CCO.${"C".repeat(104)}`, ["1H"]));
    const methylene = result.resonances.find((resonance) => atomsOf([resonance]).includes(1))!;
    expect(methylene).toMatchObject({ source: "rule-estimate", method: "HOSE lookup", modelDeclines: ["size"] });
    expect([0, 1, 2, 3].map((atom) => methodOf(report, atom))).toEqual(["HOSE lookup", "Rule estimate", "Typical estimate", "HOSE lookup"]);
  }, 30_000);
});

describe("next to a metal", () => {
  it("PdCl2 with a dimethyl(pentyl)phosphine: one notice is true for low, medium and high signals", async () => {
    const predictor = new GnnShiftPredictor({ models: modelsFor("on"), now: () => "t" });
    const { result, report } = await show(predictor, smilesRequest("CCCCCP(C)(C)[Pd](Cl)Cl", ["1H"]));
    const { peaks } = reportParts(report, "1H");
    expect([0, 1, 2, 3, 4, 6].map((atom) => peaks.find((peak) => peak.atomIndices.includes(atom))?.confidence))
      .toEqual(["high", "medium", "medium", "low", "low", "low"]);
    expect(message(result, NmrWarningCodes.UnsupportedElement)).toBe(
      "This predictor was not trained on Pd compounds. Values it gives near Pd have reduced confidence and are not corrected for the metal."
    );
  });

  it("keeps the ppm of a methyl two bonds from Pd, gives it low confidence, and claims no correction", async () => {
    const predictor = new GnnShiftPredictor({ models: constantModels(1.23), now: () => "t" });
    const { result, report } = await show(predictor, smilesRequest("CP(C)(C)[Pd](Cl)Cl", ["1H"]));
    expect(result.resonances).toHaveLength(1);
    expect(result.resonances[0]).toMatchObject({ deltaPpm: 1.23, equivalentNuclei: 9, tier: "low" });
    expect(result.resonances[0].flags).toContain(NEAR_METAL_FLAG);
    const notice = message(result, NmrWarningCodes.UnsupportedElement);
    for (const fact of ["not trained on Pd compounds", "reduced confidence", "not corrected for the metal"]) expect(notice).toContain(fact);
    const { text, peaks } = reportParts(report, "1H");
    expect(text).toContain("The shift itself stays as predicted and is not corrected for the metal.");
    expect(peaks.map((peak) => [peak.label, peak.confidence])).toEqual([["1.23", "low"]]);
    expect(text.replaceAll("not corrected", "")).not.toMatch(/correct(?:ed|ion)|adjust|less reliable/i);
  });
});
