import { PluginPanelReportSchema, type PluginSelectedMolecule } from "@chemdraft/plugin-api";
import { describe, expect, it } from "vitest";

import type { NmrPredictionResult, NmrResonance } from "../domain/contracts";
import { withDiastereotopicSplit } from "../providers/diastereotopic";
import {
  composeErrorReport,
  composePendingReport,
  composePredictionReport
} from "../report/composePredictionReport";
import { SPLIT_HALF_METHOD_LABELS } from "../report/labels";

const source: PluginSelectedMolecule = {
  objectId: "m1",
  documentId: "doc1",
  pageId: "p1",
  structureFormat: "smiles",
  structure: "c1ccccc1",
  sourceFingerprint: "fp1"
};

const result: NmrPredictionResult = {
  schemaVersion: "1",
  sourceFingerprint: "fp1",
  backend: { id: "chemdraft.fixture-hose", version: "1.0.0", dataVersion: "fixture-2026-07-synthetic", method: "fixture-fragment" },
  resonances: [
    {
      id: "c-0",
      nucleus: "13C",
      deltaPpm: 128.5,
      atomRefs: [{ sourceAtomIndex: 0, element: "C", equivalentCount: 1 }],
      equivalentNuclei: 6,
      uncertainty: { standardDeviationPpm: 0.4 },
      evidence: { method: "fixture-fragment", environmentCode: "Caq0h1(...)" },
      flags: []
    }
  ],
  warnings: [{ code: "NMR_NO_FRAGMENT_MATCH", message: "no match for X", severity: "warning" }],
  generatedAt: "t"
};

function textBodies(report: { sections: { kind: string }[] }): string {
  return JSON.stringify(report.sections);
}

describe("composePredictionReport", () => {
  it("pending report announces the nuclei being predicted", () => {
    const report = composePendingReport(source, ["13C"]);
    expect(report.title).toBe("NMR Prediction");
    expect(textBodies(report)).toContain("¹³C");
  });

  it("error report carries the code and message under a failure heading", () => {
    const report = composeErrorReport(source, { code: "NMR_EMPTY_STRUCTURE", message: "empty" });
    const failure = report.sections.find((section) => section.kind === "text" && "title" in section && section.title === "Prediction failed");
    expect(failure).toBeDefined();
    expect(textBodies(report)).toContain("NMR_EMPTY_STRUCTURE");
  });

  it("result report includes an interactive linked figure, provenance, a shift table, notices, and the disclaimer", () => {
    const report = composePredictionReport(source, result);
    const kinds = report.sections.map((section) => section.kind);
    expect(kinds).toContain("linkedFigure");
    expect(kinds).toContain("keyValue");
    expect(kinds).toContain("table");

    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    expect(figure).toBeDefined();
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    expect(figure.spectrum.peaks).toHaveLength(1);
    expect(figure.spectrum.peaks[0].atomIndices).toEqual([0]);
    expect(JSON.stringify(figure.spectrum.peaks)).toBe('[{"id":"c-0","ppm":128.5,"intensity":6,"label":"128.50","atomIndices":[0]}]');
    expect(figure.spectrum.reversed).toBe(true);
    // A fixture result carries no molecule geometry — the spectrum still renders, without structure.
    expect(figure.structure).toBeUndefined();

    const table = report.sections.find((section) => section.kind === "table");
    // ¹³C fixture resonance carries no multiplet → estimated Mult./J columns are "—"; no sphere/n → Confidence "—".
    expect(table && table.kind === "table" ? table.columns : []).toContain("Mult. (est.)");
    expect(table && table.kind === "table" ? table.columns : []).toContain("J est. (Hz)");
    expect(table && table.kind === "table" && table.rows[0]).toEqual([
      "¹³C",
      "128.50",
      "6",
      "—",
      "—",
      "0.40",
      "—",
      "0",
      "Caq0h1(...)"
    ]);
    expect(textBodies(report)).toContain("Synthetic fixture values");
    expect(textBodies(report)).toContain("NMR_NO_FRAGMENT_MATCH");
  });

  it("labels per-peak confidence from match applicability (sphere depth + reference n)", () => {
    const mkRes = (
      id: string,
      deltaPpm: number,
      evidence: NmrPredictionResult["resonances"][number]["evidence"],
      flags: string[] = []
    ): NmrPredictionResult["resonances"][number] => ({
      id,
      nucleus: "1H",
      deltaPpm,
      atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 1 }],
      equivalentNuclei: 1,
      evidence,
      flags
    });
    const tiered: NmrPredictionResult = {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances: [
        mkRes("r1", 8, { method: "hose-fragment", matchedSphere: 4, sampleCount: 42, environmentCode: "A" }),
        mkRes("r2", 7, { method: "hose-fragment", matchedSphere: 2, sampleCount: 5, environmentCode: "B" }),
        mkRes("r3", 6, { method: "hose-fragment", matchedSphere: 1, sampleCount: 30, environmentCode: "C" }), // shallow → low
        mkRes("r4", 5, { method: "hose-fragment", matchedSphere: 4, sampleCount: 2, environmentCode: "D" }), // sparse → low
        mkRes(
          "r5",
          4,
          {
            method: "rule-estimated",
            environmentCode: "E",
            estimator: { id: "rules", version: "1", method: "generic-sp3-carbon" }
          },
          ["rule-estimated"]
        )
      ],
      warnings: []
    };
    const report = composePredictionReport(source, tiered);
    const table = report.sections.find((section) => section.kind === "table");
    if (!table || table.kind !== "table") throw new Error("expected a table section");
    // Confidence is column index 6 (after ± σ); rows are sorted by δ descending, matching input order.
    expect(table.rows.map((row) => row[6])).toEqual([
      "high · s4, n=42",
      "medium · s2, n=5",
      "low · s1, n=30",
      "low · s4, n=2",
      "est."
    ]);

    // The same tier reaches the figure peak so the spectrum can mute low/estimated ones (M17a2).
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    expect(figure.spectrum.peaks.map((peak) => peak.confidence)).toEqual(["high", "medium", "low", "low", undefined]);
    expect(figure.spectrum.peaks.map((peak) => peak.estimated)).toEqual([undefined, undefined, undefined, undefined, true]);
    expect(figure.spectrum.comparison).toEqual({
      primaryLabel: "HOSE",
      alternativeLabel: "increment",
      alternativeMarker: "ᵢ"
    });
    expect(textBodies(report)).toContain(
      "Additive-increment table calculations are not applicable to any of the 4 HOSE-predicted resonances"
    );
    // Measured-data results carry the reference-solvent context; the synthetic fixture must not.
    expect(figure.spectrum.solvent).toContain("CDCl₃");
    const fixtureFigure = composePredictionReport(source, result).sections.find(
      (section) => section.kind === "linkedFigure"
    );
    expect(fixtureFigure && fixtureFigure.kind === "linkedFigure" ? fixtureFigure.spectrum.solvent : "set").toBeUndefined();
  });

  it("labels an all-rule OCL fallback as coarse rule data, not an experimental-reference prediction", () => {
    const ruleOnly: NmrPredictionResult = {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances: [
        {
          id: "estimated",
          nucleus: "1H",
          deltaPpm: 1.2,
          atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 3 }],
          equivalentNuclei: 3,
          source: "rule-estimate",
          evidence: {
            method: "rule-estimated",
            estimator: { id: "rules", version: "1", method: "shoolery-alpha-beta-gamma" }
          },
          flags: ["rule-estimated"]
        }
      ],
      warnings: []
    };

    const report = composePredictionReport(source, ruleOnly);
    expect(PluginPanelReportSchema.safeParse(report).success).toBe(true);
    expect(textBodies(report)).toContain("no HOSE reference match contributed");
    expect(textBodies(report)).not.toContain("Statistical predictions from NMRShiftDB2 assignments");
    expect(textBodies(report)).toContain('"label":"Method","value":"rule-estimated"');
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    expect(figure.spectrum.peaks.every((peak) => peak.estimated === true)).toBe(true);
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.solvent : "set").toBeUndefined();
    expect(figure && figure.kind === "linkedFigure" ? figure.caption : "").toContain("Rule-estimated spectrum");
  });

  it("labels a mixed OCL result with separate HOSE and rule provenance", () => {
    const mixed: NmrPredictionResult = {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances: [
        {
          id: "matched",
          nucleus: "1H",
          deltaPpm: 7.2,
          atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 1 }],
          evidence: { method: "hose-fragment", matchedSphere: 3, sampleCount: 10 },
          flags: []
        },
        {
          id: "estimated",
          nucleus: "1H",
          deltaPpm: 1.2,
          atomRefs: [{ sourceAtomIndex: 1, element: "H", equivalentCount: 3 }],
          evidence: {
            method: "rule-estimated",
            estimator: { id: "rules", version: "1", method: "shoolery-alpha-beta-gamma" }
          },
          flags: ["rule-estimated"]
        }
      ],
      warnings: []
    };

    const report = composePredictionReport(source, mixed);
    expect(textBodies(report)).toContain("Mixed result");
    expect(textBodies(report)).toContain("rule-estimated shifts are marked ≈ in the table");
    expect(textBodies(report)).toContain('"label":"Method","value":"HOSE lookup + rule-estimated"');
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    expect(figure.spectrum.peaks[0]).not.toHaveProperty("estimated");
    expect(figure.spectrum.peaks[1].estimated).toBe(true);
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.solvent : "").toContain("CDCl₃");
    expect(figure && figure.kind === "linkedFigure" ? figure.caption : "").toContain("Mixed HOSE and rule-estimated");
    expect(figure && figure.kind === "linkedFigure" ? figure.caption : "").toContain("muted italic peaks");
  });

  it("labels a zero-resonance OCL result as no applicable prediction", () => {
    const empty: NmrPredictionResult = {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances: [],
      warnings: [
        { code: "NMR_NO_FRAGMENT_MATCH", message: "Unsupported chemistry was omitted.", severity: "warning" }
      ]
    };
    const report = composePredictionReport(source, empty);
    expect(textBodies(report)).toContain('"label":"Method","value":"no applicable prediction"');
    expect(textBodies(report)).toContain("No applicable resonance was produced");
    expect(textBodies(report)).not.toContain("Statistical predictions from NMRShiftDB2 assignments");
  });

  it("uses a method-neutral disclaimer for non-HOSE model results", () => {
    const gnn: NmrPredictionResult = {
      ...result,
      backend: { id: "model", version: "1", method: "gnn" },
      resonances: [
        {
          id: "model-peak",
          nucleus: "1H",
          deltaPpm: 2.1,
          atomRefs: [{ sourceAtomIndex: 0, element: "H" }],
          evidence: { method: "gnn" },
          flags: []
        }
      ],
      warnings: []
    };
    const report = composePredictionReport(source, gnn);
    expect(textBodies(report)).toContain("Method-derived predicted shifts from the reported backend");
    expect(textBodies(report)).not.toContain("Statistical predictions from NMRShiftDB2 assignments");
  });

  it("plots a tight ppm window around the peaks (~1 ppm buffer, not the whole ¹H range)", () => {
    const proton: NmrPredictionResult = {
      ...result,
      resonances: [
        { id: "a", nucleus: "1H", deltaPpm: 9.51, atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 1 }], equivalentNuclei: 1, flags: [] },
        { id: "b", nucleus: "1H", deltaPpm: 0.95, atomRefs: [{ sourceAtomIndex: 1, element: "H", equivalentCount: 3 }], equivalentNuclei: 3, flags: [] }
      ]
    };
    const figure = composePredictionReport(source, proton).sections.find((section) => section.kind === "linkedFigure");
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    const { min, max } = figure.spectrum.domain;
    // ~1 ppm below the lowest / above the highest peak, snapped — not the old [-5, 15].
    expect(min).toBeGreaterThan(-1.01);
    expect(min).toBeLessThanOrEqual(0.95);
    expect(max).toBeGreaterThanOrEqual(9.51);
    expect(max).toBeLessThan(11.01);
  });

  it("carries a disagreeing increment cross-check into the figure peak and the table", () => {
    const estimator = {
      id: "chemdraft.h1-additive-increment",
      version: "1.3.0",
      method: "shoolery-alpha-beta-gamma"
    };
    const withCrossCheck: NmrPredictionResult = {
      ...result,
      resonances: [
        {
          id: "r",
          nucleus: "1H",
          deltaPpm: 2.52,
          atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 1 }],
          equivalentNuclei: 1,
          evidence: { method: "hose-fragment", matchedSphere: 1, sampleCount: 5, environmentCode: "X" },
          crossCheck: { incrementPpm: 0.7, disagrees: true, reason: "weak-applicability", estimator },
          flags: []
        }
      ]
    };
    const report = composePredictionReport(source, withCrossCheck);
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.peaks[0].alternativePpm : undefined).toBe(0.7);
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.comparison : undefined).toEqual({
      primaryLabel: "HOSE",
      alternativeLabel: "increment",
      alternativeMarker: "ᵢ"
    });
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.domain.min : Infinity).toBeLessThanOrEqual(0.7);
    const table = report.sections.find((section) => section.kind === "table");
    const row = table && table.kind === "table" ? table.rows[0] : [];
    expect(row.some((cell) => cell.includes("vs inc 0.70"))).toBe(true);
    const provenance = report.sections.find(
      (section) => section.kind === "keyValue" && section.title === "Estimate provenance"
    );
    expect(JSON.stringify(provenance)).toContain("chemdraft.h1-additive-increment v1.3.0");
    expect(JSON.stringify(provenance)).toContain("shoolery-alpha-beta-gamma");
    expect(textBodies(report)).toContain("Limited additive-increment comparison");
    expect(textBodies(report)).toContain("exceeds the comparison threshold");
  });

  it("keeps an applicable increment comparison visible even when it is below the disagreement threshold", () => {
    const withCloseCrossCheck: NmrPredictionResult = {
      ...result,
      warnings: [],
      resonances: [
        {
          id: "close",
          nucleus: "1H",
          deltaPpm: 1.2,
          atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 3 }],
          equivalentNuclei: 3,
          evidence: { method: "hose-fragment", matchedSphere: 1, sampleCount: 8, environmentCode: "X" },
          crossCheck: {
            incrementPpm: 1.05,
            disagrees: false,
            reason: "high-dispersion",
            estimator: {
              id: "chemdraft.h1-additive-increment",
              version: "1.3.0",
              method: "shoolery-alpha-beta-gamma"
            }
          },
          flags: []
        }
      ]
    };

    const report = composePredictionReport(source, withCloseCrossCheck);
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    expect(figure && figure.kind === "linkedFigure" ? figure.spectrum.peaks[0].alternativePpm : undefined).toBe(1.05);
    const table = report.sections.find((section) => section.kind === "table");
    expect(table && table.kind === "table" ? table.rows[0].join(" ") : "").toContain("vs inc 1.05");
    const notices = report.sections.find((section) => section.kind === "text" && section.title === "Notices");
    expect(notices && notices.kind === "text" ? notices.body : "").toContain("Coverage is too limited");
    expect(notices && notices.kind === "text" ? notices.body : "").toContain("is within the comparison threshold");
    expect(notices && notices.kind === "text" ? notices.body : "").toContain(
      "broad reference distribution (σ ≥ 0.50 ppm)"
    );
  });

  it("reports exact limited comparison coverage instead of implying molecule-wide agreement", () => {
    const resonances: NmrPredictionResult["resonances"] = Array.from({ length: 4 }, (_, index) => ({
      id: `h-${index}`,
      nucleus: "1H" as const,
      deltaPpm: 5 - index,
      atomRefs: [{ sourceAtomIndex: index, element: "H", equivalentCount: 1 }],
      equivalentNuclei: 1,
      evidence: { method: "hose-fragment" as const, matchedSphere: 3, sampleCount: 12 },
      ...(index === 0
        ? {
            crossCheck: {
              incrementPpm: 4.86,
              disagrees: false,
              reason: "routine-applicability" as const,
              estimator: {
                id: "chemdraft.h1-additive-increment",
                version: "1.3.0",
                method: "functional-class-vinylic"
              }
            }
          }
        : {}),
      flags: []
    }));
    const report = composePredictionReport(source, {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances,
      warnings: []
    });
    expect(textBodies(report)).toContain("1 of 4 HOSE-predicted resonances");
    expect(textBodies(report)).toContain("differs from HOSE by 0.14 ppm");
    expect(textBodies(report)).toContain("too limited to assess general agreement");
  });

  it("uses general agreement language only when comparison count and coverage are sufficient", () => {
    const resonances: NmrPredictionResult["resonances"] = Array.from({ length: 3 }, (_, index) => ({
      id: `h-${index}`,
      nucleus: "1H" as const,
      deltaPpm: 3 - index,
      atomRefs: [{ sourceAtomIndex: index, element: "H", equivalentCount: 1 }],
      evidence: { method: "hose-fragment" as const, matchedSphere: 3, sampleCount: 12 },
      crossCheck: {
        incrementPpm: 2.9 - index,
        disagrees: false,
        reason: "routine-applicability" as const,
        estimator: {
          id: "chemdraft.h1-additive-increment",
          version: "1.3.0",
          method: "shoolery-alpha-beta-gamma"
        }
      },
      flags: []
    }));
    const report = composePredictionReport(source, {
      ...result,
      backend: { id: "chemdraft.ocl-hose", version: "1", method: "hose-fragment" },
      resonances,
      warnings: []
    });
    expect(textBodies(report)).toContain("in general agreement with the HOSE predictions");
    expect(textBodies(report)).toContain("3 of 3 HOSE-predicted resonances covered");
  });

  it("carries the 2D depiction into the figure when the backend supplies one", () => {
    const withDepiction: NmrPredictionResult = {
      ...result,
      depiction: {
        atoms: [
          { index: 0, x: 0, y: 0, element: "C" },
          { index: 1, x: 1, y: 0, element: "O" }
        ],
        bonds: [{ from: 0, to: 1, order: 2 }]
      }
    };
    const report = composePredictionReport(source, withDepiction);
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (!figure || figure.kind !== "linkedFigure") throw new Error("expected a linkedFigure section");
    expect(figure.structure?.atoms).toHaveLength(2);
    expect(figure.structure?.bonds[0].order).toBe(2);
  });

  it("stamps the report source for staleness detection (D-09)", () => {
    const report = composePredictionReport(source, result);
    expect(report.source).toEqual({ objectId: "m1", sourceFingerprint: "fp1" });
  });
});

describe("composePredictionReport: typical-estimate display groups", () => {
  function typical(
    id: string,
    nucleus: NmrResonance["nucleus"],
    deltaPpm: number,
    atom: number,
    equivalentNuclei = 1,
    overrides: Partial<NmrResonance> = {}
  ): NmrResonance {
    return {
      id,
      nucleus,
      source: "typical-estimate",
      method: "Typical estimate",
      deltaPpm,
      range: { lowPpm: 60, highPpm: 110 },
      basis: "Hand-set test basis.",
      estimateSource: "Test source",
      estimateRule: "hand-set",
      estimateKind: "test-kind",
      atomRefs: [{ sourceAtomIndex: atom, element: nucleus === "1H" ? "H" : "C", equivalentCount: equivalentNuclei }],
      equivalentNuclei,
      evidence: { method: "typical-estimated" },
      flags: ["typical-estimated"],
      ...overrides
    };
  }

  function reportOf(resonances: NmrResonance[]) {
    return composePredictionReport(source, {
      ...result,
      backend: { id: "chemdraft.gnn-hose", version: "1", method: "gnn" },
      resonances,
      warnings: []
    });
  }

  function figuresOf(report: ReturnType<typeof composePredictionReport>) {
    return report.sections.flatMap((section) => section.kind === "linkedFigure" ? [section] : []);
  }

  function tableOf(report: ReturnType<typeof composePredictionReport>) {
    const table = report.sections.find((section) => section.kind === "table");
    if (table?.kind !== "table") throw new Error("no shift table");
    return table;
  }

  it("uses one figure per nucleus, never putting 1H peaks on a 13C axis", () => {
    const report = reportOf([
      typical("h-oh", "1H", 12, 3),
      typical("c-acid", "13C", 163.02, 1),
      typical("c-cf3", "13C", 115.17, 0)
    ]);
    const figures = figuresOf(report);
    expect(figures.map((figure) => figure.spectrum.nucleus)).toEqual(["1H", "13C"]);
    expect(figures.map((figure) => figure.title)).toEqual(["Predicted ¹H NMR", "Predicted ¹³C NMR"]);
    expect(figures[0].spectrum.peaks.map((peak) => peak.id)).toEqual(["h-oh"]);
    expect(figures[1].spectrum.peaks.map((peak) => peak.id)).toEqual(["c-acid", "c-cf3"]);
  });

  it("does not call a mixed GNN and typical-estimate result entirely GNN-predicted", () => {
    const gnn: NmrResonance = {
      id: "h-ch3",
      nucleus: "1H",
      source: "model",
      method: "GNN prediction",
      deltaPpm: 1.2,
      atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 3 }],
      equivalentNuclei: 3,
      evidence: { method: "gnn" },
      flags: []
    };
    const report = reportOf([gnn, typical("h-oh", "1H", 4.2, 2)]);
    expect(textBodies(report)).not.toContain("Every shown shift is a GNN prediction");
    expect(textBodies(report)).toContain("GNN predictions and typical-value estimates are shown");
  });

  it("does not call a typical-only phosphorus estimate matched or credit HOSE statistics", () => {
    const report = reportOf([typical("p-0", "31P", -15, 0)]);
    const [figure] = figuresOf(report);
    expect(figure.caption).not.toContain("matched phosphorus");
    expect(figure.caption).toContain("typical-value estimate");
    expect(textBodies(report)).not.toContain("³¹P shifts use HOSE reference statistics");
    expect(textBodies(report)).not.toContain("Confidence reflects the matched sphere");
  });

  it("merges equal typical estimates into one linked peak and one table row", () => {
    const input = {
      ...result,
      backend: { id: "chemdraft.gnn-hose", version: "1", method: "gnn" },
      resonances: [typical("c-first", "13C", 69, 2, 5), typical("c-second", "13C", 69, 7, 5)],
      warnings: []
    };
    const report = composePredictionReport(source, input);
    const [figure] = figuresOf(report);
    expect(figure.spectrum.peaks).toEqual([
      expect.objectContaining({
        id: "c-first",
        ppm: 69,
        intensity: 10,
        label: "est. 69 (60 to 110) ×10",
        atomIndices: [2, 7]
      })
    ]);
    const table = tableOf(report);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0][table.columns.indexOf("Equiv.")]).toBe("10");
    expect(table.rows[0][table.columns.indexOf("Atoms")]).toBe("2, 7");
    expect(input.resonances).toHaveLength(2);
  });

  it.each([
    ["kind", { estimateKind: "other-kind" }],
    ["position", { deltaPpm: 70 }],
    ["range", { range: { lowPpm: 61, highPpm: 110 } }],
    ["basis", { basis: "A different basis." }]
  ] as const)("does not merge typical estimates with a different %s", (_field, override) => {
    const report = reportOf([
      typical("c-first", "13C", 69, 2),
      typical("c-second", "13C", 69, 7, 1, override)
    ]);
    expect(figuresOf(report)[0].spectrum.peaks).toHaveLength(2);
    expect(tableOf(report).rows).toHaveLength(2);
    expect(figuresOf(report)[0].spectrum.peaks.every((peak) => !peak.label?.includes("×"))).toBe(true);
  });

  it.each([
    ["matched", { source: "lookup" as const, method: "HOSE lookup" as const, evidence: { method: "hose-fragment" as const } }],
    ["network", { source: "model" as const, method: "GNN prediction" as const, evidence: { method: "gnn" as const } }],
    ["rule", { source: "rule-estimate" as const, evidence: { method: "rule-estimated" as const }, flags: ["rule-estimated"] }]
  ])("never merges a typical estimate with a %s value", (_method, override) => {
    const report = reportOf([
      typical("c-first", "13C", 69, 2),
      typical("c-second", "13C", 69, 7, 1, override)
    ]);
    expect(figuresOf(report)[0].spectrum.peaks).toHaveLength(2);
    expect(tableOf(report).rows).toHaveLength(2);
  });
});

describe("measured accuracy in the database section (ADR-0026)", () => {
  const CORPUS_SHA = "831a31e78b004a308c7c40989e27d30698a34c506e722a91c78b6ed448fc4720";
  const hoseResult: NmrPredictionResult = {
    ...result,
    backend: {
      id: "chemdraft.ocl-hose",
      version: "nmrshiftdb2.nmredata.sd",
      dataVersion: "NMRShiftDB2 (full NMReDATA export)",
      method: "hose-fragment",
      license: "nmrshiftdb2 Database License (ODbL-derived)",
      attribution: "Shift data © nmrshiftdb2 contributors.",
      source: "https://sourceforge.net/projects/nmrshiftdb2/files/data/",
      dataChecksum: CORPUS_SHA
    },
    resonances: [
      {
        ...result.resonances[0],
        evidence: { method: "hose-fragment", matchedSphere: 4, sampleCount: 12, environmentCode: "x" }
      }
    ]
  };

  it("shows the held-out benchmark line when the database checksum matches the benchmarked corpus", () => {
    const report = composePredictionReport(source, hoseResult);
    const body = textBodies(report);
    expect(body).toContain("Measured accuracy (¹³C)");
    expect(body).toContain("median |Δ| 1.56 ppm");
    expect(body).toContain("held-out benchmark, 2026-11-20");
    // The result has no ¹H resonance, so no ¹H accuracy claim is made.
    expect(body).not.toContain("Measured accuracy (¹H)");
  });

  it("drops the accuracy claim entirely for a database built from any other corpus", () => {
    const rebuilt: NmrPredictionResult = {
      ...hoseResult,
      backend: { ...hoseResult.backend, dataChecksum: "0000000000000000000000000000000000000000000000000000000000000000" }
    };
    expect(textBodies(composePredictionReport(source, rebuilt))).not.toContain("Measured accuracy");
    const noChecksum: NmrPredictionResult = {
      ...hoseResult,
      backend: { ...hoseResult.backend, dataChecksum: undefined }
    };
    expect(textBodies(composePredictionReport(source, noChecksum))).not.toContain("Measured accuracy");
  });
});

describe("composePredictionReport: diastereotopic CH₂ split halves", () => {
  // 1-bromo-1-chloroethene, C=C(Cl)Br: its =CH₂ is the only ¹H resonance, so after the split every ¹H
  // row is a rule-estimate half and the predicted mean's evidence lives only in meanProvenance.
  const molecule: PluginSelectedMolecule = { ...source, structure: "C=C(Cl)Br" };
  const increment = { id: "chemdraft.h1-increment", version: "1", method: "additive increments" };
  const hoseMean: NmrResonance = {
    id: "h-0",
    nucleus: "1H",
    source: "lookup",
    method: "HOSE lookup",
    deltaPpm: 5.12,
    atomRefs: [{ sourceAtomIndex: 0, element: "H", equivalentCount: 2 }],
    equivalentNuclei: 2,
    uncertainty: { standardDeviationPpm: 0.2 },
    evidence: { method: "hose-fragment", matchedSphere: 1, sampleCount: 765, environmentCode: "C=C" },
    crossCheck: { incrementPpm: 5.7, disagrees: false, reason: "routine-applicability", estimator: increment },
    multiplet: { label: "s", couplings: [] },
    flags: []
  };
  const gnnMean: NmrResonance = {
    ...hoseMean,
    source: "model",
    method: "GNN prediction",
    tier: "medium",
    deltaPpm: 5.38,
    uncertainty: undefined,
    evidence: { method: "gnn" },
    crossCheck: undefined,
    reference: { method: "HOSE lookup", deltaPpm: 5.12, matchedSphere: 1, sampleCount: 765 }
  };
  const splitOf = (mean: NmrResonance, extra: NmrResonance[] = []): NmrPredictionResult =>
    withDiastereotopicSplit(
      {
        schemaVersion: "1",
        sourceFingerprint: "fp1",
        backend: { id: "fake", version: "1", method: "hose-fragment" },
        resonances: [mean, ...extra],
        warnings: [],
        generatedAt: "t"
      },
      { format: "smiles", value: "C=C(Cl)Br" }
    );
  const tableOf = (report: ReturnType<typeof composePredictionReport>) => {
    const table = report.sections.find((section) => section.kind === "table" && section.title === "Predicted shifts");
    if (table?.kind !== "table") throw new Error("no shift table");
    const column = (name: string) => table.rows.map((row) => row[table.columns.indexOf(name)]);
    return { table, column };
  };
  const text = (report: ReturnType<typeof composePredictionReport>, title?: string) =>
    report.sections.flatMap((section) => (section.kind === "text" && section.title === title ? [section.body] : [])).join("\n");
  const figureOf = (report: ReturnType<typeof composePredictionReport>) => {
    const figure = report.sections.find((section) => section.kind === "linkedFigure");
    if (figure?.kind !== "linkedFigure") throw new Error("no figure");
    return figure;
  };

  it("reads a HOSE mean from meanProvenance: method, disclaimer, comparison and notices", () => {
    const result = splitOf(hoseMean);
    expect(result.resonances.map((item) => item.diastereotopicSplit?.half)).toEqual(["a", "b"]);
    expect(result.resonances.every((item) => item.evidence?.method === "rule-estimated")).toBe(true);
    const report = composePredictionReport(molecule, result);
    expect(PluginPanelReportSchema.safeParse(report).success).toBe(true);

    const { column } = tableOf(report);
    expect(column("Method")).toEqual([SPLIT_HALF_METHOD_LABELS.hose, SPLIT_HALF_METHOD_LABELS.hose]);
    expect(column("δ (ppm)").every((cell) => cell.startsWith("≈"))).toBe(true);
    for (const cell of column("Confidence")) expect(cell).toBe("est. · mean low · s1, n=765 · vs inc 5.70");

    // A HOSE match contributed (the mean): not the rule-only note, and the split is described as such.
    const disclaimer = text(report);
    expect(disclaimer).not.toContain("no HOSE reference match contributed");
    expect(disclaimer).toContain("Statistical predictions from NMRShiftDB2 assignments");
    expect(disclaimer).toContain("two halves of a diastereotopic CH₂");
    const prediction = report.sections.find((section) => section.kind === "keyValue" && section.title === "Prediction");
    expect(JSON.stringify(prediction)).toContain("HOSE lookup + rule-estimated");

    // The HOSE/increment comparison belongs to the mean: it is not drawn beside either half (the host
    // would draw it once per half with that half's couplings); the table gives it with the mean.
    const figure = figureOf(report);
    expect(figure.spectrum.comparison).toMatchObject({ primaryLabel: "HOSE", alternativeLabel: "increment" });
    expect(figure.spectrum.peaks.map((peak) => [peak.estimated, peak.alternativePpm])).toEqual([[true, undefined], [true, undefined]]);
    expect(figure.caption).toContain("two est. peaks");
    expect(figure.caption).toContain("not drawn beside either half");
    const notices = text(report, "Notices");
    expect(notices).toContain("1 of 1 HOSE-predicted resonances has an applicable table calculation");
    expect(notices).toContain("differs from HOSE by 0.58 ppm");
    // The increment estimator behind the mean's comparison is still named.
    expect(JSON.stringify(report.sections.find((section) => section.kind === "keyValue" && section.title === "Estimate provenance")))
      .toContain("chemdraft.h1-increment");

    // The est. legend speaks of split halves, not of shifts with no database match.
    const legend = text(report, "Rule-estimate legend");
    expect(legend).toContain("one half of a diastereotopic CH₂ pair");
    expect(legend).not.toContain("with no database match");
  });

  it("reads a GNN mean from meanProvenance: method, tier, the HOSE reference and the GNN disclaimer", () => {
    const report = composePredictionReport(molecule, splitOf(gnnMean));
    const { column } = tableOf(report);
    expect(column("Method")).toEqual([SPLIT_HALF_METHOD_LABELS.gnn, SPLIT_HALF_METHOD_LABELS.gnn]);
    for (const cell of column("Confidence")) expect(cell).toBe("est. · mean medium · HOSE 5.12 (s1, n=765)");
    const figure = figureOf(report);
    expect(figure.spectrum.comparison).toMatchObject({ primaryLabel: "GNN", alternativeLabel: "HOSE lookup" });
    expect(figure.spectrum.peaks.map((peak) => peak.alternativePpm)).toEqual([undefined, undefined]);
    expect(figure.caption).toContain("not drawn beside either half");
    expect(figure.caption).not.toContain("HOSE lookup values where the GNN declined");
    const disclaimer = text(report);
    expect(disclaimer).toContain("Shifts labeled GNN prediction come from a graph neural network");
    expect(disclaimer).toContain("Every predicted shift (the mean of each split CH₂ pair included) is a GNN prediction.");
    expect(disclaimer).not.toContain("no HOSE reference match contributed");
  });

  it("words the legend for both kinds of estimate when a plain rule estimate sits beside split halves", () => {
    const rule: NmrResonance = {
      id: "h-9",
      nucleus: "1H",
      source: "rule-estimate",
      method: "HOSE lookup",
      deltaPpm: 2.1,
      atomRefs: [{ sourceAtomIndex: 9, element: "H", equivalentCount: 3 }],
      equivalentNuclei: 3,
      evidence: { method: "rule-estimated", estimator: increment },
      flags: []
    };
    expect(figureOf(composePredictionReport(molecule, splitOf(gnnMean, [rule]))).caption)
      .toContain("; rule estimates where the GNN declined.");
    const report = composePredictionReport(molecule, splitOf(hoseMean, [rule]));
    const legend = text(report, "Rule-estimate legend");
    expect(legend).toContain("rule-estimated shift with no database match");
    expect(legend).toContain("one half of a diastereotopic CH₂ pair");
    const { column } = tableOf(report);
    // Rows run downfield to upfield: the two halves near 5.1 ppm, then the rule estimate at 2.1 ppm.
    expect(column("Method")).toEqual([SPLIT_HALF_METHOD_LABELS.hose, SPLIT_HALF_METHOD_LABELS.hose, "Rule estimate"]);
  });

  it("treats a rule-estimated mean as rule-estimated in the disclaimer (empty HOSE table)", () => {
    // No HOSE match: the predictor fell back to the additive rule for the =CH₂, and that rule estimate
    // was then split. Nothing in this result came from NMRShiftDB2.
    const ruleMean: NmrResonance = {
      ...hoseMean,
      source: "rule-estimate",
      method: undefined,
      uncertainty: undefined,
      crossCheck: undefined,
      evidence: { method: "rule-estimated", estimator: increment }
    };
    const result = splitOf(ruleMean);
    expect(result.resonances.map((item) => item.diastereotopicSplit?.half)).toEqual(["a", "b"]);
    const report = composePredictionReport(molecule, result);
    expect(PluginPanelReportSchema.safeParse(report).success).toBe(true);
    const disclaimer = text(report);
    expect(disclaimer).not.toContain("NMRShiftDB2");
    expect(disclaimer).toContain("no HOSE reference match contributed to this result");
    expect(disclaimer).toContain(`Where the method reads ${SPLIT_HALF_METHOD_LABELS.rule}, the mean itself is a rule estimate`);
    expect(tableOf(report).column("Method")).toEqual([SPLIT_HALF_METHOD_LABELS.rule, SPLIT_HALF_METHOD_LABELS.rule]);

    // With a HOSE match elsewhere in the result, the disclaimer is the mixed one.
    const hoseOther: NmrResonance = { ...hoseMean, id: "h-9", atomRefs: [{ sourceAtomIndex: 9, element: "H", equivalentCount: 1 }], equivalentNuclei: 1, deltaPpm: 2.0, crossCheck: undefined };
    const mixed = text(composePredictionReport(molecule, splitOf(ruleMean, [hoseOther])));
    expect(mixed).toContain("Mixed result");

    // With a GNN shift elsewhere that carries a HOSE reference (evidence for its tier), a HOSE match did
    // contribute: the disclaimer must not say none did.
    const gnnOther: NmrResonance = { ...gnnMean, id: "h-9", atomRefs: [{ sourceAtomIndex: 9, element: "H", equivalentCount: 1 }], equivalentNuclei: 1, deltaPpm: 2.0 };
    const withGnn = text(composePredictionReport(molecule, splitOf(ruleMean, [gnnOther])));
    expect(withGnn).not.toContain("no HOSE reference match contributed");
    expect(withGnn).toContain("HOSE reference statistics from NMRShiftDB2 appear only beside GNN shifts");
    expect(withGnn).toContain(`Where the method reads ${SPLIT_HALF_METHOD_LABELS.rule}, the mean itself is a rule estimate`);
    // Without the reference, the rule-only note still applies.
    const gnnBare: NmrResonance = { ...gnnOther, reference: undefined };
    expect(text(composePredictionReport(molecule, splitOf(ruleMean, [gnnBare])))).toContain("no HOSE reference match contributed");
  });

  it("shows a split pair's reference value once with the mean, never once per half (propene)", () => {
    // Propene's =CH₂: the 5.70 ppm increment is one value for the pair. Drawn on each half it would read
    // as two increment peaks, one with the trans (17 Hz) and one with the cis (10 Hz) coupling.
    const propene: PluginSelectedMolecule = { ...source, structure: "C=CC" };
    const result = withDiastereotopicSplit(
      {
        schemaVersion: "1",
        sourceFingerprint: "fp1",
        backend: { id: "fake", version: "1", method: "hose-fragment" },
        resonances: [{ ...hoseMean, deltaPpm: 4.95 }],
        warnings: [],
        generatedAt: "t"
      },
      { format: "smiles", value: "C=CC" }
    );
    const halves = result.resonances.filter((item) => item.diastereotopicSplit);
    expect(halves).toHaveLength(2);
    const report = composePredictionReport(propene, result);
    expect(PluginPanelReportSchema.safeParse(report).success).toBe(true);
    const figure = figureOf(report);
    expect(figure.spectrum.peaks.filter((peak) => peak.alternativePpm !== undefined)).toEqual([]);
    expect(figure.caption).toContain("A split pair's comparison value belongs to its predicted shift");
    // The table still gives the increment value, as the mean's comparison.
    for (const cell of tableOf(report).column("Confidence")) expect(cell).toContain("mean low · s1, n=765 · vs inc 5.70");
    // Unsplit peaks keep their comparison.
    const unsplit = composePredictionReport(propene, { ...result, resonances: [hoseMean] });
    expect(figureOf(unsplit).spectrum.peaks.map((peak) => peak.alternativePpm)).toEqual([5.7]);
    expect(figureOf(unsplit).caption).not.toContain("comparison value belongs");
  });
});
