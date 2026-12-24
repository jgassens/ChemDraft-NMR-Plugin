/**
 * Build the typical-shift table (docs/typical-shifts.md): per nucleus and kind of atom, the median,
 * the 5% and 95% points (19F and 31P: far-out values dropped), the count and (19F and 31P) the number of far-out values of
 * each data source, and per nucleus the 1%, 5%, 50%, 95% and 99% points of all values. Only these summary values are written; no structure, record or source
 * name leaves this script.
 *
 *   node --import tsx scripts/typical-shifts.ts \
 *     --nmrshiftdb2 <nmrshiftdb2.nmredata.sd> \
 *     --nmrexp <cleaned-19f.jsonl> \
 *     --ilm <Ilm-NMR-P31 SDFs directory> \
 *     --out src/providers/typical/typical-shifts.json \
 *     [--table <markdown table output>]
 *
 * Inputs (read only):
 * - NMRShiftDB2 NMReDATA export: ¹H and ¹³C (the only source), ¹⁹F and ³¹P (second source). One
 *   value per record and symmetry class: the median of its assignments over every spectrum tag.
 * - NMRexp ¹⁹F rows as cleaned by scripts/f19/clean-nmrexp.ts (docs/f19-benchmark.md §2), without
 *   the in-source test rows (§3: source-key bucket below 100). One value per (stereo-free molecule,
 *   source key) pair: the median of its rows. ¹⁹F main source.
 * - Ilm-NMR-P31 SDF directory, read with the repository's own parser (scripts/ilm-nmr-p31.ts). ³¹P
 *   main source. One value per entry and symmetry class, as for NMRShiftDB2.
 *
 * Every atom's kind comes from `classifyTypicalShiftAtom`, the function the plugin uses, on the
 * molecule after the plugin's metal-ligand normalization. The output has no timestamp: the same
 * inputs give the same bytes.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import * as OCL from "openchemlib";

import { normalizeMetalLigands } from "../src/application/normalizeStructure";
import { countedMetalAtoms } from "../src/domain/metals";
import { sourceReferenceBucket } from "../src/providers/ocl/benchmark";
import { parseNmredataRecord, splitRecords, type NmredataRecord } from "../src/providers/ocl/nmredata";
import { parseNmredataMolecule } from "../src/providers/ocl/nmredataMolecule";
import {
  assignedProductionAtoms,
  prepareProductionLookup,
  productionClassRepresentative,
  type ProductionLookupContext
} from "../src/providers/ocl/productionLookup";
import { classifyTypicalShiftAtom } from "../src/providers/typical/classifyAtom";
import {
  allTableKinds,
  BELOW_BAR_KINDS,
  kindLabel,
  TYPICAL_SHIFT_NUCLEI,
  TYPICAL_SHIFT_TABLE_KINDS,
  type TypicalShiftNucleus
} from "../src/providers/typical/kinds";
import {
  FAR_OUT_IQR_FACTOR,
  FAR_OUT_MINIMUM_COUNT,
  FAR_OUT_MINIMUM_IQR_PPM,
  medianOfSorted,
  sortedCopy,
  dropsFarOutValues,
  summarizeKind,
  summaryDropped,
  summaryHighAll,
  summaryLowAll,
  summarizeNucleus,
  type KindSummary
} from "../src/providers/typical/quantiles";
import {
  kindMainSourceOf,
  kindRange,
  MAIN_SOURCE_MINIMUM,
  metalBoundRange,
  nucleusWideRange,
  RANGE_SOURCE_MINIMUM,
  shippedKindValue,
  THIN_KIND_MINIMUM,
  THIN_KIND_WIDTH_FRACTION,
  thinKindValue,
  TYPICAL_SHIFT_SOURCE_NAMES,
  type KindValue,
  type TypicalShiftNucleusTable,
  type TypicalShiftSourceId,
  type TypicalShiftTable
} from "../src/providers/typical/rules";
import { ILM_P31_PROVENANCE, readSdfDirectory } from "./ilm-nmr-p31";

/** docs/f19-benchmark.md §2.5, applied to NMRShiftDB2 ¹⁹F assignments as to the gate. */
const F19_MIN_PPM = -300;
const F19_MAX_PPM = 250;
/** docs/f19-benchmark.md §3: buckets below 100 are the in-source test. */
const NMREXP_TEST_BUCKETS = 100;

export const NUCLEUS_SOURCES: Readonly<Record<TypicalShiftNucleus, { main: TypicalShiftSourceId; sources: TypicalShiftSourceId[] }>> = {
  "1H": { main: "nmrshiftdb2", sources: ["nmrshiftdb2"] },
  "13C": { main: "nmrshiftdb2", sources: ["nmrshiftdb2"] },
  "19F": { main: "nmrexp", sources: ["nmrexp", "nmrshiftdb2"] },
  "31P": { main: "ilm-nmr-p31", sources: ["ilm-nmr-p31", "nmrshiftdb2"] }
};

/** nucleus → source → kind → values. */
type Collected = Map<TypicalShiftNucleus, Map<TypicalShiftSourceId, Map<string, number[]>>>;

export function createCollector(): { collected: Collected; add: (nucleus: TypicalShiftNucleus, source: TypicalShiftSourceId, kind: string, shift: number) => void } {
  const collected: Collected = new Map();
  return {
    collected,
    add(nucleus, source, kind, shift) {
      if (!Number.isFinite(shift)) return;
      let bySource = collected.get(nucleus);
      if (!bySource) collected.set(nucleus, (bySource = new Map()));
      let byKind = bySource.get(source);
      if (!byKind) bySource.set(source, (byKind = new Map()));
      const values = byKind.get(kind);
      if (values) values.push(shift);
      else byKind.set(kind, [shift]);
    }
  };
}

/**
 * The plugin's metal-ligand normalization (`normalizeStructure`) on a copy of a molecule parsed
 * outside it. Heavy-atom indices are unchanged; a structure without a counted metal is copied as is.
 */
export function typicalShiftMolecule(molecule: OCL.Molecule): OCL.Molecule {
  const copy = new OCL.Molecule(0, 0);
  molecule.copyMolecule(copy);
  copy.ensureHelperArrays(OCL.Molecule.cHelperRings);
  if (countedMetalAtoms(copy).length > 0) normalizeMetalLigands(copy);
  for (let atom = 0; atom < copy.getAtoms(); atom += 1) {
    if (copy.getAtomicNo(atom) !== molecule.getAtomicNo(atom)) throw new Error("normalization renumbered an atom");
  }
  return copy;
}

/** Labels of every 1D spectrum of a nucleus, including repeated tags such as `NMREDATA_1D_19F#2`. */
function spectrumLabels(raw: string, nucleus: string): Set<string> {
  const labels = new Set<string>();
  const pattern = new RegExp(`>\\s*<NMREDATA_1D_${nucleus}(?:#\\d+)?>\\s*\\n([\\s\\S]*?)(?:\\n\\n|\\n>|$)`, "g");
  for (const block of raw.matchAll(pattern)) {
    for (const match of block[1].matchAll(/L=(\w+)/g)) labels.add(match[1]);
  }
  return labels;
}

export interface RecordCounts {
  records: number;
  parsed: number;
  /** Assigned shifts per nucleus, one per symmetry class per assignment (the HOSE compiler's unit). */
  observations: Partial<Record<TypicalShiftNucleus, number>>;
  /** Values kept per nucleus: one per symmetry class per record. */
  values: Partial<Record<TypicalShiftNucleus, number>>;
}

/**
 * One record's shifts per nucleus and symmetry class (keyed by the class's representative atom).
 * Several assignments of one class (two spectrum tags of a nucleus, or two assignment lines) are
 * combined into one value, their median, before any statistics: one value per record and class.
 */
class RecordShifts {
  private readonly byClass = new Map<string, { nucleus: TypicalShiftNucleus; atom: number; shifts: number[] }>();

  push(nucleus: TypicalShiftNucleus, representative: number, shift: number): void {
    if (!Number.isFinite(shift)) return;
    const key = `${nucleus}:${representative}`;
    const entry = this.byClass.get(key);
    if (entry) entry.shifts.push(shift);
    else this.byClass.set(key, { nucleus, atom: representative, shifts: [shift] });
  }

  /** Adds one value per class (classified on its representative) and updates the counts. */
  flush(molecule: OCL.Molecule, source: TypicalShiftSourceId, add: ReturnType<typeof createCollector>["add"], counts: RecordCounts): void {
    for (const { nucleus, atom, shifts } of this.byClass.values()) {
      counts.observations[nucleus] = (counts.observations[nucleus] ?? 0) + shifts.length;
      counts.values[nucleus] = (counts.values[nucleus] ?? 0) + 1;
      add(nucleus, source, classifyTypicalShiftAtom(molecule, atom, nucleus), medianOfSorted(sortedCopy(shifts)));
    }
  }
}

function emptyCounts(): RecordCounts {
  return { records: 0, parsed: 0, observations: {}, values: {} };
}

/**
 * NMRShiftDB2: ¹H, ¹³C and ³¹P through the HOSE compiler's assignment rule, ¹⁹F per symmetry class;
 * then one value per record and symmetry class (`RecordShifts`).
 */
export function collectNmrshiftdb2(content: string, add: ReturnType<typeof createCollector>["add"]): RecordCounts {
  const counts = emptyCounts();
  for (const raw of splitRecords(content.replace(/\r\n?/g, "\n"))) {
    counts.records += 1;
    const parsedRecord = parseNmredataRecord(raw);
    if (!parsedRecord) continue;
    const record: NmredataRecord = {
      ...parsedRecord,
      carbonLabels: spectrumLabels(raw, "13C"),
      protonLabels: spectrumLabels(raw, "1H"),
      phosphorusLabels: spectrumLabels(raw, "31P")
    };
    const fluorineLabels = spectrumLabels(raw, "19F");
    const parsed = parseNmredataMolecule(record.molfile, { recoverStereoParsing: record.phosphorusLabels.size > 0 });
    if (!parsed) continue;
    let context: ProductionLookupContext;
    let molecule: OCL.Molecule;
    try {
      context = prepareProductionLookup(parsed.molecule);
      molecule = typicalShiftMolecule(parsed.molecule);
    } catch {
      continue;
    }
    counts.parsed += 1;
    const shifts = new RecordShifts();
    for (const { nucleus, atom, shift } of assignedProductionAtoms(record, parsed, context)) {
      shifts.push(nucleus as TypicalShiftNucleus, productionClassRepresentative(context, atom), shift);
    }
    for (const assignment of record.assignments) {
      if (!fluorineLabels.has(assignment.label) || record.carbonLabels.has(assignment.label) ||
        record.protonLabels.has(assignment.label) || record.phosphorusLabels.has(assignment.label)) continue;
      if (!(assignment.shift >= F19_MIN_PPM && assignment.shift <= F19_MAX_PPM)) continue;
      const seen = new Set<number>();
      for (const reference of assignment.atoms) {
        const atom = parsed.oclAtomByMolfileIndex.get(reference);
        if (atom === undefined || parsed.molecule.getAtomicNo(atom) !== 9) continue;
        const representative = productionClassRepresentative(context, atom);
        if (seen.has(representative)) continue;
        seen.add(representative);
        shifts.push("19F", representative, assignment.shift);
      }
    }
    shifts.flush(molecule, "nmrshiftdb2", add, counts);
  }
  return counts;
}

interface CleanedNmrexpRow {
  sourceKey: string;
  stereoFreeIdcode: string;
  shift: number;
}

/**
 * NMRexp cleaned rows: drop the in-source test, then one value per (stereo-free molecule, source
 * key) pair, the median of its rows (the protocol's observation unit, docs/f19-benchmark.md §4).
 * A molecule reported in many papers (a counter-ion such as BF₄⁻) counts once per paper.
 */
export function collectNmrexp(content: string, add: ReturnType<typeof createCollector>["add"]) {
  const shiftsByPair = new Map<string, Map<string, number[]>>();
  let rows = 0;
  let testRows = 0;
  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as CleanedNmrexpRow;
    rows += 1;
    // The cleaner wrote the normalized source key and split on its hash: hash it as it is. Normalizing
    // again would strip a second supplement suffix (paper_si_001_si_002 → paper) and move the row.
    if (sourceReferenceBucket(row.sourceKey) < NMREXP_TEST_BUCKETS) {
      testRows += 1;
      continue;
    }
    let bySource = shiftsByPair.get(row.stereoFreeIdcode);
    if (!bySource) shiftsByPair.set(row.stereoFreeIdcode, (bySource = new Map()));
    const shifts = bySource.get(row.sourceKey);
    if (shifts) shifts.push(row.shift);
    else bySource.set(row.sourceKey, [row.shift]);
  }
  let molecules = 0;
  let pairs = 0;
  let unparsed = 0;
  for (const idcode of [...shiftsByPair.keys()].sort()) {
    let molecule: OCL.Molecule;
    try {
      molecule = typicalShiftMolecule(OCL.Molecule.fromIDCode(idcode));
    } catch {
      unparsed += 1;
      continue;
    }
    let fluorine = -1;
    for (let atom = 0; atom < molecule.getAllAtoms() && fluorine < 0; atom += 1) {
      if (molecule.getAtomicNo(atom) === 9) fluorine = atom;
    }
    if (fluorine < 0) {
      unparsed += 1;
      continue;
    }
    molecules += 1;
    const kind = classifyTypicalShiftAtom(molecule, fluorine, "19F");
    const bySource = shiftsByPair.get(idcode)!;
    for (const source of [...bySource.keys()].sort()) {
      pairs += 1;
      add("19F", "nmrexp", kind, medianOfSorted(sortedCopy(bySource.get(source)!)));
    }
  }
  return { rows, testRows, molecules, pairs, unparsed };
}

/** Ilm-NMR-P31: the ³¹P HOSE compiler's assignment rule, then one value per entry and symmetry class. */
export function collectIlm(raws: Iterable<string>, add: ReturnType<typeof createCollector>["add"]): RecordCounts {
  const counts = emptyCounts();
  for (const raw of raws) {
    counts.records += 1;
    const parsedRecord = parseNmredataRecord(raw.replace(/\r\n?/g, "\n"));
    if (!parsedRecord) continue;
    const record: NmredataRecord = { ...parsedRecord, phosphorusLabels: spectrumLabels(raw, "31P") };
    const parsed = parseNmredataMolecule(record.molfile, { recoverStereoParsing: record.phosphorusLabels.size > 0 });
    if (!parsed) continue;
    let context: ProductionLookupContext;
    let molecule: OCL.Molecule;
    try {
      context = prepareProductionLookup(parsed.molecule);
      molecule = typicalShiftMolecule(parsed.molecule);
    } catch {
      continue;
    }
    counts.parsed += 1;
    const shifts = new RecordShifts();
    for (const { atom, shift } of assignedProductionAtoms(record, parsed, context, ["31P"])) {
      shifts.push("31P", productionClassRepresentative(context, atom), shift);
    }
    shifts.flush(molecule, "ilm-nmr-p31", add, counts);
  }
  return counts;
}

/** All values of `kind` and of every narrower kind. */
function valuesOf(byKind: Map<string, number[]> | undefined, kind: string): number[] {
  if (!byKind) return [];
  const values: number[] = [];
  for (const [candidate, list] of byKind) {
    if (candidate === kind || candidate.startsWith(`${kind}/`)) values.push(...list);
  }
  return values;
}

export interface KindRow {
  kind: string;
  summaries: Partial<Record<TypicalShiftSourceId, KindSummary>>;
  ships: boolean;
  /** The kind's main source (its median is the position); `undefined` when the kind does not ship. */
  main: TypicalShiftSourceId | undefined;
  /** The kind's own value (`kindValue`: shipped or thin); `undefined` when it falls back. */
  value: KindValue | undefined;
}

export function summarize(collected: Collected): { table: TypicalShiftTable["nuclei"]; rows: Record<TypicalShiftNucleus, KindRow[]> } {
  const table = {} as Record<TypicalShiftNucleus, TypicalShiftNucleusTable>;
  const rows = {} as Record<TypicalShiftNucleus, KindRow[]>;
  for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
    const { main, sources } = NUCLEUS_SOURCES[nucleus];
    const bySource = collected.get(nucleus) ?? new Map();
    const all: TypicalShiftNucleusTable["all"] = {};
    for (const source of sources) {
      const values = [...(bySource.get(source)?.values() ?? [])].flat();
      if (values.length > 0) all[source] = summarizeNucleus(values);
    }
    if (!all[main]) throw new Error(`no ${main} values for ${nucleus}`);
    // The shipped kinds first; a thin kind is measured against them (or the wide value), never
    // against another thin kind, so the order of the second pass does not matter.
    const shipped: Record<string, Partial<Record<TypicalShiftSourceId, KindSummary>>> = {};
    const kindRows: KindRow[] = [];
    for (const kind of allTableKinds(nucleus)) {
      const summaries: Partial<Record<TypicalShiftSourceId, KindSummary>> = {};
      for (const source of sources) {
        // A broader kind's far-out values are judged on its own pool.
        const values = valuesOf(bySource.get(source), kind);
        if (values.length > 0) summaries[source] = summarizeKind(values, nucleus);
      }
      const kindMain = kindMainSourceOf(nucleus, kind, summaries, main, sources);
      if (kindMain !== undefined) shipped[kind] = summaries;
      kindRows.push({ kind, summaries, ships: kindMain !== undefined, main: kindMain, value: undefined });
    }
    const shippedTable: TypicalShiftTable = { schema: 1, nuclei: { [nucleus]: { main, sources, all, kinds: shipped } } as unknown as TypicalShiftTable["nuclei"] };
    const kinds: Record<string, Partial<Record<TypicalShiftSourceId, KindSummary>>> = {};
    for (const row of kindRows) {
      row.value = row.ships
        ? shippedKindValue(nucleus, row.kind, shippedTable)
        : thinKindValue(nucleus, row.kind, row.summaries, shippedTable);
      if (row.value) kinds[row.kind] = row.summaries;
    }
    rows[nucleus] = kindRows;
    table[nucleus] = { main, sources, all, kinds };
  }
  return { table, rows };
}

/** JSON with each array of plain values, and each object of numeric arrays (one kind), on one line. */
export function serializeTable(table: unknown): string {
  const plainArray = (value: unknown): boolean =>
    Array.isArray(value) && value.every((item) => item === null || typeof item !== "object");
  const inline = (value: unknown): boolean =>
    plainArray(value) || (value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(plainArray));
  const write = (value: unknown, indent: string): string => {
    if (value === null || typeof value !== "object" || inline(value)) return JSON.stringify(value);
    const inner = `${indent}  `;
    if (Array.isArray(value)) return `[\n${value.map((item) => inner + write(item, inner)).join(",\n")}\n${indent}]`;
    return `{\n${Object.entries(value).map(([key, item]) => `${inner}${JSON.stringify(key)}: ${write(item, inner)}`).join(",\n")}\n${indent}}`;
  };
  return `${write(table, "")}\n`;
}

/**
 * Kinds whose two sources (both with enough values) have medians further apart than half the range.
 * The range is the one the kind would have (its main source, a stand-in second source included); a
 * kind that does not ship is measured as if the nucleus's main source were its main source.
 */
export function disagreement(nucleus: TypicalShiftNucleus, row: KindRow): { difference: number; halfRange: number } | undefined {
  const { main: nucleusMain, sources } = NUCLEUS_SOURCES[nucleus];
  const main = row.main ?? nucleusMain;
  const second = sources.find((source) => source !== nucleusMain);
  const a = row.summaries[nucleusMain];
  const b = second ? row.summaries[second] : undefined;
  if (!a || !b || a[0] < RANGE_SOURCE_MINIMUM || b[0] < RANGE_SOURCE_MINIMUM) return undefined;
  const range = row.value ?? kindRange(main, row.summaries);
  const difference = Math.abs(a[2] - b[2]);
  const halfRange = (range.highPpm - range.lowPpm) / 2;
  return difference > halfRange ? { difference, halfRange } : undefined;
}

const NUCLEUS_HEADINGS: Record<TypicalShiftNucleus, string> = { "1H": "¹H", "13C": "¹³C", "19F": "¹⁹F", "31P": "³¹P" };

/**
 * n, median, 5% to 95% (with the points of all values when some were dropped), far-out values
 * dropped (19F and 31P only; blank under 20 values).
 */
function cell(summary: KindSummary | undefined, farOutColumn: boolean): string[] {
  if (!summary) return farOutColumn ? ["0", "", "", ""] : ["0", "", ""];
  const all = summaryDropped(summary) > 0 ? ` (all values: ${summaryLowAll(summary)} to ${summaryHighAll(summary)})` : "";
  return [String(summary[0]), String(summary[2]), `${summary[1]} to ${summary[3]}${all}`, ...(farOutColumn ? [summary.length === 7 && summary[0] >= FAR_OUT_MINIMUM_COUNT ? String(summary[4]) : ""] : [])];
}

function shipsCell(nucleus: TypicalShiftNucleus, row: KindRow): string {
  const value = row.value;
  if (!value) return "no";
  const from = value.main === NUCLEUS_SOURCES[nucleus].main ? "" : `, from ${TYPICAL_SHIFT_SOURCE_NAMES[value.main]}`;
  switch (value.rule) {
    case "kind":
      return `yes${from}`;
    case "metal-range":
      return `yes${from}, below the bar; metal-bound range`;
    case "thin-kind":
      return `thin${from}; range widened to ${value.widenedBy!.kind === "*" ? "the wide value" : `\`${value.widenedBy!.kind}\``}`;
  }
}

export function markdownTables(table: TypicalShiftTable["nuclei"], rows: Record<TypicalShiftNucleus, KindRow[]>): string {
  const out: string[] = [];
  for (const nucleus of ["19F", "31P", "13C", "1H"] as const) {
    const { main, sources } = NUCLEUS_SOURCES[nucleus];
    const second = sources.find((source) => source !== main);
    const names = sources.map((source) => TYPICAL_SHIFT_SOURCE_NAMES[source]);
    out.push(`### ${NUCLEUS_HEADINGS[nucleus]} (main source ${TYPICAL_SHIFT_SOURCE_NAMES[main]}${second ? `, second source ${TYPICAL_SHIFT_SOURCE_NAMES[second]}` : ""})`, "");
    const header = ["Kind", "Description", ...names.flatMap((name) => [`${name} n`, `${name} median`, `${name} 5% to 95%`, ...(dropsFarOutValues(nucleus) ? [`${name} far out`] : [])]), "Ships", "Peak", "Range", "Sources disagree"];
    out.push(`| ${header.join(" | ")} |`, `| ${header.map((_, index) => (index < 2 || index === header.length - 4 || index === header.length - 1 ? "---" : "---:")).join(" | ")} |`);
    for (const row of rows[nucleus]) {
      const range = row.value;
      const disagree = disagreement(nucleus, row);
      out.push(`| \`${row.kind}\` | ${kindLabel(nucleus, row.kind)} | ${sources.flatMap((source) => cell(row.summaries[source], dropsFarOutValues(nucleus))).join(" | ")} | ${shipsCell(nucleus, row)} | ${range ? range.positionPpm : ""} | ${range ? `${range.lowPpm} to ${range.highPpm}` : ""} | ${disagree ? `yes (${round(disagree.difference)} > ${round(disagree.halfRange)})` : ""} |`);
    }
    const all = table[nucleus].all;
    const wide = nucleusWideRange(nucleus, { schema: 1, nuclei: table });
    const metal = metalBoundRange(nucleus, { schema: 1, nuclei: table });
    // Far-out values summed over the narrowest kinds only (a broader kind's pool repeats them).
    const leaves = new Set(TYPICAL_SHIFT_TABLE_KINDS[nucleus]);
    const dropped = sources.map((source) => {
      const leafRows = rows[nucleus].filter((row) => leaves.has(row.kind) && row.summaries[source]);
      const total = leafRows.reduce((sum, row) => sum + row.summaries[source]![0], 0);
      const far = leafRows.reduce((sum, row) => sum + summaryDropped(row.summaries[source]!), 0);
      return `${TYPICAL_SHIFT_SOURCE_NAMES[source]} ${far} of ${total}`;
    });
    out.push("", `All ${NUCLEUS_HEADINGS[nucleus]} values: ${sources.map((source) => all[source] ? `${TYPICAL_SHIFT_SOURCE_NAMES[source]} n ${all[source]![0]}, 1% ${all[source]![1]}, 5% ${all[source]![2]}, median ${all[source]![3]}, 95% ${all[source]![4]}, 99% ${all[source]![5]}` : `${TYPICAL_SHIFT_SOURCE_NAMES[source]} none`).join("; ")}.`,
      `Wide value: peak ${wide.positionPpm}, range ${wide.lowPpm} to ${wide.highPpm}. Bonded to a metal: peak ${metal.positionPpm}, range ${metal.lowPpm} to ${metal.highPpm}.`,
      ...(dropsFarOutValues(nucleus) ? [`Far-out values dropped from the 5% and 95% points, summed over the narrowest kinds: ${dropped.join("; ")}.`] : []), "");
  }
  return out.join("\n");
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function argument(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function main(): void {
  const args = process.argv.slice(2);
  const nmrshiftdb2Path = argument(args, "--nmrshiftdb2");
  const nmrexpPath = argument(args, "--nmrexp");
  const ilmPath = argument(args, "--ilm");
  const outPath = argument(args, "--out");
  const tablePath = argument(args, "--table");
  if (!nmrshiftdb2Path || !nmrexpPath || !ilmPath || !outPath) {
    console.error("usage: typical-shifts --nmrshiftdb2 <file.sd> --nmrexp <cleaned-19f.jsonl> --ilm <SDF directory> --out <typical-shifts.json> [--table <table.md>]");
    process.exit(1);
  }

  const { collected, add } = createCollector();
  const nmrshiftdb2Bytes = readFileSync(nmrshiftdb2Path);
  const nmrshiftdb2Counts = collectNmrshiftdb2(nmrshiftdb2Bytes.toString("utf8"), add);
  const nmrexpBytes = readFileSync(nmrexpPath);
  const nmrexpCounts = collectNmrexp(nmrexpBytes.toString("utf8"), add);
  const ilm = readSdfDirectory(ilmPath);
  const ilmCounts = collectIlm(ilm.entries.map(({ raw }) => raw), add);

  const { table: nuclei, rows } = summarize(collected);
  const table = {
    schema: 1,
    generatedBy: "scripts/typical-shifts.ts",
    note: "Generated; do not edit. Summary values only (no structures). See docs/typical-shifts.md.",
    columns: { kinds: { "1H": ["n", "p5", "median", "p95"], "13C": ["n", "p5", "median", "p95"], "19F": ["n", "p5", "median", "p95", "dropped", "p5All", "p95All"], "31P": ["n", "p5", "median", "p95", "dropped", "p5All", "p95All"] }, all: ["n", "p1", "p5", "median", "p95", "p99"] },
    rules: {
      quantiles: "median: middle value (mean of the two middle values for an even count); p%: nearest rank, sorted position ceil(p n) - 1; rounded to 0.01 ppm",
      farOut: `19F and 31P only (no 13C or 1H value is dropped), per kind and source with n >= ${FAR_OUT_MINIMUM_COUNT}: values more than ${FAR_OUT_IQR_FACTOR} interquartile ranges (nearest-rank 25% and 75% points; an interquartile range under ${FAR_OUT_MINIMUM_IQR_PPM["19F"]} ppm counts as ${FAR_OUT_MINIMUM_IQR_PPM["19F"]} ppm) outside the quartiles are left out of p5 and p95 and counted in dropped; n and the median use all values; a broader kind is judged on its own pool; all-values summaries drop nothing`,
      ships: `main source n >= ${MAIN_SOURCE_MINIMUM}, or else the second source n >= ${MAIN_SOURCE_MINIMUM} stands in as the kind's main source; ${Object.entries(BELOW_BAR_KINDS).map(([nucleus, kinds]) => `${nucleus} ${kinds.join(", ")}`).join("; ")} ships below the bar with the metal-bound range`,
      position: "median of the kind's main source (the nucleus's main source, or the second source where it stands in)",
      range: `lowest p5 and highest p95 of the kind's main source and of every other source with n >= ${RANGE_SOURCE_MINIMUM}`,
      thin: `a kind that does not ship, whose best source has ${THIN_KIND_MINIMUM} to ${MAIN_SOURCE_MINIMUM - 1} values and whose own spread (the range rule on p5All and p95All) is at most ${THIN_KIND_WIDTH_FRACTION} of its fallback's range: median of the best source, range from the lowest to the highest of its own range and its fallback's range`,
      fallback: "nearest broader kind (path prefix) that ships, then all values of the nucleus (p5 to p95); bonded to a metal: p1 to p99 of all values"
    },
    sources: {
      nmrshiftdb2: {
        name: "NMRShiftDB2 (full NMReDATA export)",
        license: "nmrshiftdb2 Database License (ODbL-derived)",
        inputSha256: sha256(nmrshiftdb2Bytes),
        inputBytes: nmrshiftdb2Bytes.byteLength,
        unit: "one value per assigned symmetry class per record, the median of its assignments over all spectrum tags of the nucleus (19F: shifts from -300 to 250 ppm)"
      },
      nmrexp: {
        name: "NMRexp (Wang and Zhu, doi:10.5281/zenodo.17296666), 19F rows cleaned by scripts/f19/clean-nmrexp.ts",
        license: "CC-BY-4.0",
        inputSha256: sha256(nmrexpBytes),
        inputBytes: nmrexpBytes.byteLength,
        unit: "one value per (stereo-free molecule, source key) pair, the median of its rows; in-source test rows (docs/f19-benchmark.md section 3) left out"
      },
      "ilm-nmr-p31": {
        name: ILM_P31_PROVENANCE.name,
        license: ILM_P31_PROVENANCE.license,
        inputSha256: ilm.inputSha256,
        inputBytes: ilm.inputBytes,
        unit: "one value per assigned phosphorus symmetry class per entry, the median of its assignments"
      }
    },
    nuclei
  } satisfies TypicalShiftTable & Record<string, unknown>;
  writeFileSync(outPath, serializeTable(table));
  if (tablePath) writeFileSync(tablePath, markdownTables(nuclei, rows));
  console.log(JSON.stringify({ nmrshiftdb2: nmrshiftdb2Counts, nmrexp: nmrexpCounts, ilm: { ...ilmCounts, inputSha256: ilm.inputSha256 } }));
  for (const nucleus of TYPICAL_SHIFT_NUCLEI) {
    const shipped = rows[nucleus].filter((row) => row.ships).length;
    const standIn = rows[nucleus].filter((row) => row.ships && row.main !== NUCLEUS_SOURCES[nucleus].main).map((row) => row.kind);
    if (standIn.length > 0) console.log(`${nucleus}: second source is the main source of ${standIn.join(", ")}`);
    const thin = rows[nucleus].filter((row) => row.value?.rule === "thin-kind").map((row) => row.kind);
    if (thin.length > 0) console.log(`${nucleus}: thin kinds: ${thin.join(", ")}`);
    const disagreeing = rows[nucleus].filter((row) => row.value && disagreement(nucleus, row)).map((row) => row.kind);
    console.log(`${nucleus}: ${shipped} of ${rows[nucleus].length} kinds ship; sources disagree: ${disagreeing.join(", ") || "none"}`);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
