// @vitest-environment node
/** The tier step next to a metal reuses the molecule each GNN path already parsed: no extra parse. */
import { readFile } from "node:fs/promises";
import * as OCL from "openchemlib";
import { afterAll, describe, expect, it, vi } from "vitest";

import * as normalize from "../application/normalizeStructure";
import type { NmrNucleus } from "../domain/contracts";
import { NEAR_METAL_FLAG } from "../domain/metals";
import { GnnShiftPredictor } from "../providers/gnn/GnnShiftPredictor";
import { GnnModelRuntime } from "../providers/gnn/runtime";

vi.mock("../application/normalizeStructure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../application/normalizeStructure")>();
  return { ...actual, normalizeStructure: vi.fn(actual.normalizeStructure) };
});

// ONNX Runtime Web sets `global.Worker` in Node; undo it for later test files.
const hadWorker = "Worker" in globalThis;
const previousWorker = (globalThis as { Worker?: unknown }).Worker;
afterAll(() => {
  if (hadWorker) (globalThis as { Worker?: unknown }).Worker = previousWorker;
  else delete (globalThis as { Worker?: unknown }).Worker;
});

const readAsset = async (url: URL): Promise<Uint8Array> => new Uint8Array(await readFile(url));
const gnn = new GnnShiftPredictor({ models: new GnnModelRuntime({ fetchAsset: readAsset }), now: () => "t" });
const OPTIONS = { statistic: "median" as const, hoseLevels: [4, 3, 2, 1], ignoreLabileHydrogens: true };

describe("GNN predictor: parses per request", () => {
  // The HOSE engine parses once; the ¹H/¹³C path once more for its features. Nothing else.
  const expected: [NmrNucleus[], number][] = [[["31P"], 1], [["13C"], 2], [["1H", "13C", "31P"], 2]];
  for (const value of ["CP(C)c1ccccc1", "Cl[Pd]CCP(C)c1ccccc1"]) {
    for (const [nuclei, parses] of expected) {
      it(`${value}, ${nuclei.join("+")}: ${parses} parse(s)`, async () => {
        const spy = vi.mocked(normalize.normalizeStructure);
        spy.mockClear();
        await gnn.predict({ structure: { format: "smiles", value }, nuclei, options: OPTIONS, sourceFingerprint: "fp" });
        expect(spy).toHaveBeenCalledTimes(parses);
      }, 60_000);
    }
  }
});

describe("GNN predictor: the cap next to a metal reaches ¹⁹F", () => {
  // The F atoms are 4 bonds from Pd: at most medium, marked "near a metal".
  const molfile = (() => {
    const molecule = OCL.Molecule.fromSmiles("Cl[Pd]CCC(F)(F)F");
    for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) molecule.setAtomAbnormalValence(atom, -1);
    return molecule.toMolfile();
  })();
  const structure = { format: "molfile-v2000" as const, value: molfile };

  for (const nuclei of [["19F"], ["1H", "13C", "19F"]] as NmrNucleus[][]) {
    it(`${nuclei.join("+")}: the ¹⁹F signal is at most medium and says "near a metal"`, async () => {
      const result = await gnn.predict({ structure, nuclei, options: OPTIONS, sourceFingerprint: "fp" });
      const fluorine = result.resonances.filter((resonance) => resonance.nucleus === "19F");
      expect(fluorine.length).toBeGreaterThan(0);
      for (const resonance of fluorine) {
        expect(["low", "medium"]).toContain(resonance.tier);
        expect(resonance.flags).toContain(NEAR_METAL_FLAG);
      }
    }, 60_000);
  }
});
