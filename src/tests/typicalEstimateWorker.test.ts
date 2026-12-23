// @vitest-environment node
import { Molecule } from "openchemlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { NmrNucleus, NmrResonance } from "../domain/contracts";
import { METAL_BOUND_ESTIMATE_FLAG } from "../domain/metals";
import { NmrWarningCodes } from "../domain/warnings";
import parityFixture from "./fixtures/gnn-worker-parity.json" with { type: "json" };
import { startWorkerEntry } from "./workerHarness";

let worker: Awaited<ReturnType<typeof startWorkerEntry>>;
beforeAll(async () => { worker = await startWorkerEntry(); });
afterAll(() => worker.stop());

function v2000(atoms: readonly string[], bonds: readonly (readonly [number, number, number])[]): string {
  const fixed = (value: number) => value.toFixed(4).padStart(10);
  const pad = (value: number) => String(value).padStart(3);
  return [
    "fixture", "  hand-written      2D", "",
    `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atoms.map((element, index) => `${fixed(index * 1.2)}${fixed((index % 2) * 0.7)}${fixed(0)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`),
    ...bonds.map(([a, b, order]) => `${pad(a)}${pad(b)}${pad(order)}  0`),
    "M  END"
  ].join("\n");
}

function ferrocene(): string {
  const atoms = ["Fe"];
  const bonds: [number, number, number][] = [];
  for (let ring = 0; ring < 2; ring += 1) {
    const first = atoms.length + 1;
    for (let index = 0; index < 5; index += 1) atoms.push("C");
    for (let index = 0; index < 5; index += 1) {
      bonds.push([first + index, first + ((index + 1) % 5), [2, 1, 2, 1, 1][index]]);
      bonds.push([1, first + index, 1]);
    }
  }
  return v2000(atoms, bonds);
}

function chromiumBenzene(): string {
  const atoms = ["Cr", ...Array.from({ length: 6 }, () => "C")];
  const bonds: [number, number, number][] = [];
  for (let index = 0; index < 6; index += 1) {
    bonds.push([2 + index, 2 + ((index + 1) % 6), index % 2 === 0 ? 2 : 1]);
    bonds.push([1, 2 + index, 1]);
  }
  return v2000(atoms, bonds);
}

function molfile(smiles: string): string {
  return Molecule.fromSmiles(smiles).toMolfile();
}

interface Case {
  name: string;
  nucleus: NmrNucleus;
  smiles?: string;
  molfile?: string;
  kind?: string;
  equivalentNuclei?: number;
  metal?: boolean;
  declinedCarbon?: boolean;
  allowMultiple?: boolean;
}

const CASES: readonly Case[] = [
  { name: "benzene with aryl F", nucleus: "19F", smiles: "Fc1ccccc1", kind: "aryl-F/no-ortho-F", equivalentNuclei: 1 },
  { name: "PF6-", nucleus: "19F", smiles: "F[P-](F)(F)(F)(F)F", kind: "hetero-F/P-F/PF6-", equivalentNuclei: 6 },
  { name: "BF4-", nucleus: "19F", smiles: "F[B-](F)(F)F", kind: "hetero-F/BF4-", equivalentNuclei: 4 },
  { name: "sulfonyl fluoride", nucleus: "19F", smiles: "CS(=O)(=O)F", kind: "hetero-F/SO2F/on-C", equivalentNuclei: 1 },
  { name: "unmatched phosphite", nucleus: "31P", smiles: "COP(OC)[O-]", kind: "P(III)/phosphite", equivalentNuclei: 1 },
  { name: "PPh3 on Pd", nucleus: "31P", smiles: "Cl[Pd](Cl)(P(c1ccccc1)(c1ccccc1)c1ccccc1)P(c1ccccc1)(c1ccccc1)c1ccccc1", kind: "PR3-on-transition-metal", equivalentNuclei: 2, metal: true },
  { name: "Cr(CO)6-like terminal CO", nucleus: "13C", smiles: "O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O", kind: "metal-CO/terminal", equivalentNuclei: 6, metal: true },
  { name: "bridging CO", nucleus: "13C", smiles: "O=C1[Fe][Fe]1", kind: "metal-CO/bridging", equivalentNuclei: 1, metal: true },
  { name: "Ru-H", nucleus: "1H", smiles: "[H][Ru](Cl)P(C)(C)C", kind: "on-metal", equivalentNuclei: 1, metal: true },
  { name: "N-H", nucleus: "1H", smiles: "CCN", kind: "on-N/other", equivalentNuclei: 2 },
  { name: "ethanol O-H", nucleus: "1H", smiles: "CCO", kind: "on-O/other", equivalentNuclei: 1 },
  { name: "carbon the network declines", nucleus: "13C", molfile: parityFixture.synthetic.find((entry) => entry.name === "ethyl radical")?.molfile, declinedCarbon: true },
  { name: "ferrocene carbons", nucleus: "13C", molfile: ferrocene(), kind: "metal-ring/five-iron", equivalentNuclei: 10, metal: true, allowMultiple: true },
  { name: "ferrocene hydrogens", nucleus: "1H", molfile: ferrocene(), kind: "metal-ring/five-iron", equivalentNuclei: 10, metal: true, allowMultiple: true },
  { name: "benzene on Cr", nucleus: "13C", molfile: chromiumBenzene(), kind: "metal-ring/six", equivalentNuclei: 6, metal: true, allowMultiple: true },
  { name: "benzene on Cr hydrogens", nucleus: "1H", molfile: chromiumBenzene(), kind: "metal-ring/six", equivalentNuclei: 6, metal: true, allowMultiple: true }
];

function format(resonance: NmrResonance, value: number): string {
  return value.toFixed(resonance.nucleus === "1H" ? 1 : 0);
}

describe("real V2000 worker to command report: every required estimate", () => {
  it.each(CASES)("$name", async (testCase) => {
    const value = testCase.molfile ?? molfile(testCase.smiles!);
    expect(value).toContain("V2000");
    const { result, report } = await worker.runReport({ format: "molfile-v2000", value }, testCase.nucleus);
    const estimates = result.resonances.filter((resonance) =>
      resonance.nucleus === testCase.nucleus &&
      resonance.source === "typical-estimate" &&
      (testCase.kind === undefined || resonance.estimateKind === testCase.kind)
    );
    expect(estimates.length).toBeGreaterThan(0);
    if (!testCase.allowMultiple) expect(estimates).toHaveLength(1);
    if (testCase.equivalentNuclei !== undefined) {
      expect(estimates.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 0), 0)).toBe(testCase.equivalentNuclei);
    }
    for (const estimate of estimates) {
      expect(estimate.range?.lowPpm).toBeLessThanOrEqual(estimate.deltaPpm);
      expect(estimate.range?.highPpm).toBeGreaterThanOrEqual(estimate.deltaPpm);
      expect(estimate.basis).toBeTruthy();
      expect(estimate.estimateSource).toBeDefined();
      expect(estimate.tier).toBeUndefined();
      expect(estimate.multiplet).toBeUndefined();
      expect(estimate.flags.includes(METAL_BOUND_ESTIMATE_FLAG)).toBe(testCase.metal === true);
    }
    if (testCase.declinedCarbon) {
      expect(result.warnings.some((warning) => warning.code === NmrWarningCodes.GnnDeclined)).toBe(true);
    }

    const estimate = estimates[0];
    const mergedCount = estimates.length;
    const equivalentNuclei = estimates.reduce((sum, resonance) => sum + (resonance.equivalentNuclei ?? 1), 0);
    const suffix = mergedCount > 1 ? ` ×${equivalentNuclei}` : "";
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (figure?.kind !== "linkedFigure") throw new Error("no linked figure");
    const peak = figure.spectrum.peaks.find((candidate) => candidate.id === estimate.id);
    expect(peak).toBeDefined();
    expect(peak?.estimated).toBe(true);
    expect(peak?.label).toBe(`est. ${format(estimate, estimate.deltaPpm)} (${format(estimate, estimate.range!.lowPpm)} to ${format(estimate, estimate.range!.highPpm)})${suffix}`);
    expect(peak?.confidence).toBe(testCase.metal ? "low" : undefined);
    expect(peak?.intensity).toBe(equivalentNuclei);

    const table = report.sections.find((section) => section.kind === "table");
    if (table?.kind !== "table") throw new Error("no shift table");
    const atoms = estimates.flatMap((resonance) => resonance.atomRefs.map((ref) => ref.sourceAtomIndex))
      .sort((a, b) => a - b).join(", ");
    const row = table.rows.find((cells) => cells[table.columns.indexOf("Atoms")] === atoms);
    expect(row).toBeDefined();
    expect(row?.[table.columns.findIndex((column) => column.startsWith("δ"))]).toBe(`≈${format(estimate, estimate.deltaPpm)}`);
    expect(row?.[table.columns.indexOf("Equiv.")]).toBe(String(equivalentNuclei));
    expect(row?.[table.columns.indexOf("Mult. (est.)")]).toBe("—");
    expect(row?.[table.columns.indexOf("J est. (Hz)")]).toBe("—");
    const confidence = row?.[table.columns.indexOf("Confidence")] ?? "";
    expect(confidence).toContain(`range ${format(estimate, estimate.range!.lowPpm)} to ${format(estimate, estimate.range!.highPpm)} ppm`);
    expect(confidence.startsWith(testCase.metal ? "est. · low" : "est.")).toBe(true);
    const detail = row?.[table.columns.indexOf("Environment")] ?? "";
    expect(detail).toContain(estimate.basis);
    if (estimate.estimateSource) expect(detail).toContain(`Source: ${estimate.estimateSource}`);
    const methodColumn = table.columns.indexOf("Method");
    if (methodColumn >= 0) expect(row?.[methodColumn]).toBe("Typical estimate");

    const text = JSON.stringify(report.sections);
    expect(text).toContain("NMRexp by Wang, Jun-Jie and Zhu, Rong");
    expect(text).toContain("10.5281/zenodo.17296666");
    for (const warning of result.warnings) expect(warning.message).not.toMatch(/omitted|no shift is shown/i);
  }, 60_000);

  it.each([
    ["13C", "est. 69 (60 to 110) ×10", "10"],
    ["1H", "est. 4.2 (3.5 to 5.5) ×10", "10"]
  ] as const)("shows ferrocene %s as one peak and one row without merging the result", async (nucleus, label, count) => {
    const { result, report } = await worker.runReport({ format: "molfile-v2000", value: ferrocene() }, nucleus);
    expect(result.resonances.length).toBeGreaterThan(1);
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (figure?.kind !== "linkedFigure") throw new Error("no linked figure");
    expect(figure.spectrum.peaks).toHaveLength(1);
    expect(figure.spectrum.peaks[0].label).toBe(label);
    expect(figure.spectrum.peaks[0].intensity).toBe(10);
    expect(figure.spectrum.peaks[0].atomIndices).toHaveLength(10);

    const table = report.sections.find((section) => section.kind === "table");
    if (table?.kind !== "table") throw new Error("no shift table");
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0][table.columns.indexOf("Equiv.")]).toBe(count);
    expect(table.rows[0][table.columns.indexOf("Atoms")].split(", ")).toHaveLength(10);
  }, 60_000);

  it("draws no 1H signal for the parser-invented hydrogen of M-C=O", async () => {
    const { result } = await worker.runReport({
      format: "molfile-v2000",
      value: molfile("O=C[Cr](C=O)(C=O)(C=O)(C=O)C=O")
    }, "1H");
    expect(result.resonances).toEqual([]);
    for (const warning of result.warnings) expect(warning.message).not.toMatch(/omitted|no shift is shown/i);
  }, 60_000);
});
