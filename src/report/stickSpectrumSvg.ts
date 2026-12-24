import type { NmrNucleus, NmrPredictionResult } from "../domain/contracts";
import { isEstimated, isRuleEstimated, isTypicalEstimated } from "../domain/contracts";
import { HD_ESTIMATE_LABEL, HD_SVG_FOOTER_PREFIX, RULE_ESTIMATE_MARKER } from "./labels";
import { DEFAULT_PROTON_FREQUENCY_MHZ, deuteriumMultipletLines, hasDeuteriumCoupling } from "./deuteriumMultiplet";
import { groupTypicalEstimates, typicalEstimateLabel } from "./typicalEstimateDisplay";

export interface StickSpectrumOptions {
  width?: number;
  height?: number;
  /** Proton-rated instrument frequency; standalone SVGs default to 400 MHz. */
  protonFrequencyMHz?: number;
}

/**
 * Render predicted resonances as a stick spectrum SVG *string*. It is fully self-contained (own white
 * plot background, explicit colors, no CSS variables or script) because the desktop renders panel SVGs
 * through an `<img>` data URL — an isolated context that neither inherits page theme nor executes
 * script. The ppm axis is reversed (high → low, left → right) per NMR convention; stick height scales
 * with the predicted equivalent-nuclei count. Fixture results are explicitly labeled as synthetic.
 */
export function renderStickSpectrumSvg(result: NmrPredictionResult, options: StickSpectrumOptions = {}): string {
  const width = options.width ?? 640;
  const height = options.height ?? 220;
  const protonFrequencyMHz = options.protonFrequencyMHz ?? DEFAULT_PROTON_FREQUENCY_MHZ;
  if (!Number.isFinite(protonFrequencyMHz) || protonFrequencyMHz <= 0) {
    throw new RangeError("protonFrequencyMHz must be finite and greater than zero");
  }
  const hasEstimates = result.resonances.some(isEstimated);
  const hasTypical = result.resonances.some(isTypicalEstimated);
  const hasRules = result.resonances.some(isRuleEstimated);
  const estimateLegend = hasTypical && hasRules
    ? "dashed: est. value (low to high) = typical estimate; value est. = rule estimate"
    : `est. / dashed stick = ${hasTypical ? "typical" : "rule"} estimate; no database match`;
  const hasDeuterium = result.resonances.some(hasDeuteriumCoupling);
  const margin = { top: 18, right: 22, bottom: (hasEstimates ? 50 : 34) + (hasDeuterium ? 16 : 0), left: 22 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const baseY = margin.top + plotHeight;

  const resonances = groupTypicalEstimates(result.resonances);
  const nucleus: NmrNucleus = resonances[0]?.resonance.nucleus ?? "13C";
  const { min, max } = domain(nucleus, resonances.map(({ resonance }) => resonance.deltaPpm));
  const span = max - min || 1;
  const x = (ppm: number): number => margin.left + ((max - ppm) / span) * plotWidth;

  const maxEquivalent = Math.max(1, ...resonances.map(({ resonance }) => resonance.equivalentNuclei ?? 1));

  const sticks = resonances
    .map(({ resonance, mergedResonanceCount }) => {
      const px = round(x(resonance.deltaPpm));
      const stickHeight = 18 + ((resonance.equivalentNuclei ?? 1) / maxEquivalent) * (plotHeight - 28);
      const topY = round(baseY - stickHeight);
      const estimated = isEstimated(resonance);
      const label = isTypicalEstimated(resonance)
        ? typicalEstimateLabel(resonance, mergedResonanceCount)
        : `${resonance.deltaPpm.toFixed(1)}${estimated ? ` ${RULE_ESTIMATE_MARKER}` : ""}`;
      const lines = deuteriumMultipletLines(resonance);
      if (lines) {
        const maxIntensity = Math.max(...lines.map((line) => line.intensity));
        const multipletLabel = `${label} (${escapeXml(resonance.multiplet?.label ?? "m")}; ${HD_ESTIMATE_LABEL})`;
        const placement = labelPlacement(px, multipletLabel, width);
        return lines.map((line) => {
          const lineX = round(x(resonance.deltaPpm + line.offsetHz / protonFrequencyMHz));
          const lineTop = round(baseY - stickHeight * line.intensity / maxIntensity);
          return `<line x1="${lineX}" y1="${baseY}" x2="${lineX}" y2="${lineTop}" stroke="${estimated ? "#64748b" : "#2563eb"}" stroke-width="2"${estimated ? ' stroke-dasharray="4 3"' : ""} />`;
        }).join("") +
          `<text x="${placement.x}" y="${round(topY - 4)}" font-size="10" text-anchor="${placement.anchor}" fill="#1e3a8a">${multipletLabel}</text>`;
      }
      const placement = labelPlacement(px, label, width);
      return (
        `<line x1="${px}" y1="${baseY}" x2="${px}" y2="${topY}" stroke="${estimated ? "#64748b" : "#2563eb"}" stroke-width="2"${estimated ? ' stroke-dasharray="4 3"' : ""} />` +
        `<text x="${placement.x}" y="${round(topY - 4)}" font-size="10" text-anchor="${placement.anchor}" fill="#1e3a8a">${label}</text>`
      );
    })
    .join("");

  const ticks = axisTicks(min, max)
    .map((tick) => {
      const px = round(x(tick));
      return (
        `<line x1="${px}" y1="${baseY}" x2="${px}" y2="${baseY + 4}" stroke="#334155" stroke-width="1" />` +
        `<text x="${px}" y="${baseY + 16}" font-size="10" text-anchor="middle" fill="#334155">${tick}</text>`
      );
    })
    .join("");

  const sourceLabel = result.backend.method === "fixture-fragment" ? "synthetic fixture" : "predicted";
  const isotopeLabel = { "1H": "¹H", "13C": "¹³C", "31P": "³¹P", "19F": "¹⁹F" }[nucleus];
  const nucleusName = { "1H": "proton", "13C": "carbon-13", "31P": "phosphorus-31", "19F": "fluorine-19" }[nucleus];
  const axisLabel = `${isotopeLabel} δ (ppm) — ${sourceLabel}`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" ` +
    `role="img" aria-label="Predicted ${nucleusName} stick spectrum">` +
    `<rect x="0" y="0" width="${width}" height="${height}" rx="8" fill="#ffffff" />` +
    `<line x1="${margin.left}" y1="${baseY}" x2="${margin.left + plotWidth}" y2="${baseY}" stroke="#334155" stroke-width="1.5" />` +
    ticks +
    sticks +
    `<text x="${round(width / 2)}" y="${height - (hasEstimates ? 22 : 6) - (hasDeuterium ? 16 : 0)}" font-size="11" text-anchor="middle" fill="#0f172a">${axisLabel}</text>` +
    (hasEstimates
      ? `<text x="${round(width / 2)}" y="${height - 6 - (hasDeuterium ? 16 : 0)}" font-size="10" text-anchor="middle" fill="#475569">${estimateLegend}</text>`
      : "") +
    (hasDeuterium
      ? `<text x="${round(width / 2)}" y="${height - 6}" font-size="10" text-anchor="middle" fill="#475569">${HD_SVG_FOOTER_PREFIX}${protonFrequencyMHz} MHz</text>`
      : "") +
    `</svg>`
  );
}

function labelPlacement(px: number, label: string, width: number): { x: number; anchor: "start" | "middle" | "end" } {
  const halfWidth = label.length * 3;
  if (px - halfWidth < 4) return { x: Math.max(4, px), anchor: "start" };
  if (px + halfWidth > width - 4) return { x: Math.min(width - 4, px), anchor: "end" };
  return { x: px, anchor: "middle" };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
  })[character]!);
}

function domain(nucleus: NmrNucleus, shifts: readonly number[]): { min: number; max: number } {
  if ((nucleus === "31P" || nucleus === "19F") && shifts.length > 0) {
    return { min: Math.floor(Math.min(...shifts) - 5), max: Math.ceil(Math.max(...shifts) + 5) };
  }
  const defaults = {
    "1H": { min: 0, max: 12 },
    "13C": { min: 0, max: 220 },
    "31P": { min: -10, max: 10 },
    "19F": { min: -200, max: 0 }
  }[nucleus];
  if (shifts.length === 0) {
    return defaults;
  }
  return {
    min: Math.min(defaults.min, Math.floor(Math.min(...shifts) - 5)),
    max: Math.max(defaults.max, Math.ceil(Math.max(...shifts) + 5))
  };
}

function axisTicks(min: number, max: number): number[] {
  const step = niceStep((max - min) / 6);
  const ticks: number[] = [];
  for (let tick = Math.ceil(min / step) * step; tick <= max + 1e-9; tick += step) {
    ticks.push(Math.round(tick));
  }
  return ticks;
}

function niceStep(rough: number): number {
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(rough, 1))));
  return ([1, 2, 2.5, 5, 10].map((multiple) => multiple * magnitude).find((candidate) => candidate >= rough) ??
    10 * magnitude);
}
