import { describe, expect, it } from "vitest";

import type { NmrPredictionResult, NmrResonance } from "../domain/contracts";
import { renderStickSpectrumSvg } from "../report/stickSpectrumSvg";

function resonance(deltaPpm: number, equivalentNuclei = 1): NmrResonance {
  return { id: `c-${deltaPpm}`, nucleus: "13C", deltaPpm, atomRefs: [], equivalentNuclei, flags: [] };
}

function result(resonances: NmrResonance[], method = "fixture-fragment"): NmrPredictionResult {
  return {
    schemaVersion: "1",
    sourceFingerprint: "fp",
    backend: { id: "x", version: "1", method },
    resonances,
    warnings: [],
    generatedAt: "t"
  };
}

function stickXs(svg: string): number[] {
  return [...svg.matchAll(/<line x1="([\d.]+)"[^>]*stroke="#2563eb"/g)].map((match) => Number(match[1]));
}

describe("renderStickSpectrumSvg", () => {
  it("produces a self-contained, script-inert SVG string", () => {
    const svg = renderStickSpectrumSvg(result([resonance(128.5), resonance(21.3)]));
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).not.toContain("<script");
    expect(svg).toContain("#ffffff"); // its own background — does not depend on page theme
  });

  it("draws one stick per resonance", () => {
    expect(stickXs(renderStickSpectrumSvg(result([resonance(128.5), resonance(21.3), resonance(7.2)])))).toHaveLength(3);
  });

  it("reverses the axis: higher ppm sits to the left of lower ppm", () => {
    const svg = renderStickSpectrumSvg(result([resonance(200), resonance(10)]));
    const [highPpmX, lowPpmX] = stickXs(svg); // resonances are drawn in input order (200 then 10)
    expect(highPpmX).toBeLessThan(lowPpmX);
  });

  it("does not throw for an empty spectrum", () => {
    expect(() => renderStickSpectrumSvg(result([]))).not.toThrow();
    expect(stickXs(renderStickSpectrumSvg(result([])))).toHaveLength(0);
  });

  it("labels only fixture-provider spectra as synthetic", () => {
    expect(renderStickSpectrumSvg(result([resonance(128.5)]))).toContain("¹³C δ (ppm) — synthetic fixture");

    const predicted = renderStickSpectrumSvg(result([resonance(128.5)], "hose-fragment"));
    expect(predicted).toContain("¹³C δ (ppm) — predicted");
    expect(predicted).not.toContain("synthetic fixture");
  });

  it.each(["1H", "13C"] as const)("labels %s estimates from either explicit source or legacy evidence", (nucleus) => {
    const base = { ...resonance(1.2), nucleus };
    for (const estimate of [
      { ...base, source: "rule-estimate" as const },
      { ...base, evidence: { method: "rule-estimated" as const } }
    ]) {
      const svg = renderStickSpectrumSvg(result([estimate], "hose-fragment"));
      expect(svg).toContain('stroke-dasharray="4 3"');
      expect(svg).toContain("1.2 est.</text>");
      expect(svg).toContain("est. / dashed stick = rule estimate; no database match");
    }
    const matched = renderStickSpectrumSvg(result([{ ...base, source: "lookup" }], "hose-fragment"));
    expect(matched).not.toContain("stroke-dasharray");
    expect(matched).not.toContain("est.");
  });

  it("anchors long estimate labels inside both edges of the SVG", () => {
    const edgeEstimate = (id: string, deltaPpm: number): NmrResonance => ({
      ...resonance(deltaPpm),
      id,
      source: "typical-estimate",
      range: { lowPpm: deltaPpm - 10, highPpm: deltaPpm + 10 },
      basis: "Test basis",
      estimateKind: id,
      evidence: { method: "typical-estimated" }
    });
    const svg = renderStickSpectrumSvg(result([
      edgeEstimate("left", 220),
      edgeEstimate("right", 0)
    ]));
    const left = /<text x="([\d.]+)"[^>]*text-anchor="(\w+)"[^>]*>est\. 220 \(210 to 230\)<\/text>/.exec(svg);
    const right = /<text x="([\d.]+)"[^>]*text-anchor="(\w+)"[^>]*>est\. 0 \(-10 to 10\)<\/text>/.exec(svg);
    expect(left?.[2]).toBe("start");
    expect(right?.[2]).toBe("end");
    expect(Number(left?.[1])).toBeGreaterThanOrEqual(0);
    expect(Number(right?.[1])).toBeLessThanOrEqual(640);
  });

  it("merges equal typical estimates into one stick with their atom count", () => {
    const estimate = (id: string, atom: number): NmrResonance => ({
      ...resonance(69, 5),
      id,
      source: "typical-estimate",
      range: { lowPpm: 60, highPpm: 110 },
      basis: "Same basis",
      estimateKind: "same-kind",
      atomRefs: [{ sourceAtomIndex: atom, element: "C", equivalentCount: 5 }],
      evidence: { method: "typical-estimated" }
    });
    const svg = renderStickSpectrumSvg(result([estimate("first", 2), estimate("second", 7)]));
    expect([...svg.matchAll(/<line[^>]*stroke="#64748b"/g)]).toHaveLength(1);
    expect(svg).toContain("est. 69 (60 to 110) ×10</text>");
    expect(svg).toContain("est. / dashed stick = typical estimate; no database match");
    expect(svg).not.toContain("typical or rule estimate");
  });

  it.each([400, 600, 800])("renders H/D sticks at the requested %i MHz field", (protonFrequencyMHz) => {
    const spectrum = result([{
      ...resonance(2, 3), nucleus: "1H",
      multiplet: { label: "dt", couplings: [
        { jHz: 7, partnerCount: 1, toAtomIndex: 1, kind: "vicinal" },
        { jHz: 1.0745, partnerCount: 1, partnerNucleus: "2H", toAtomIndex: 2, kind: "vicinal" }
      ] }
    }]);
    const svg = renderStickSpectrumSvg(spectrum, { protonFrequencyMHz, width: 10000 });
    // Reversed −3–12 ppm axis, with 22 px margins. Check the actual serialized geometry,
    // allowing only the renderer's intentional rounding to a tenth of a pixel.
    const offsetsHz = [-4.5745, -3.5, -2.4255, 2.4255, 3.5, 4.5745];
    const expectedXs = offsetsHz.map((offsetHz) =>
      Math.round((22 + (12 - (2 + offsetHz / protonFrequencyMHz)) / 15 * 9956) * 10) / 10);
    expect(stickXs(svg)).toEqual(expectedXs);
    expect(svg).toContain(`spin-1 intensities; ${protonFrequencyMHz} MHz`);
    const heights = [...svg.matchAll(/<line[^>]*y1="([\d.]+)"[^>]*y2="([\d.]+)"[^>]*stroke="#2563eb"/g)]
      .map((match) => Number(match[1]) - Number(match[2]));
    expect(new Set(heights).size).toBe(1); // nested doublet of equal-height D triplets
    if (protonFrequencyMHz === 400) {
      expect(svg).toBe(renderStickSpectrumSvg(spectrum, { width: 10000 }));
    }
  });

  it.each([0, -400, NaN, Infinity])("rejects invalid SVG field %s", (protonFrequencyMHz) => {
    expect(() => renderStickSpectrumSvg(result([]), { protonFrequencyMHz })).toThrow(RangeError);
  });
});
