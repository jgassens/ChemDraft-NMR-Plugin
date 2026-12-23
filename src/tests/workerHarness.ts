/** Runs the plugin's commands through the real worker entry, as a host does, with the models on, absent or failing. */
import { readFile } from "node:fs/promises";
import {
  PluginPanelReportSchema,
  type PluginAnalysisRecordInput,
  type PluginPanelReport,
  type PluginSelectedMolecule
} from "@chemdraft/plugin-api";
import { expect, vi } from "vitest";

import type { ChemicalStructureInput, NmrNucleus, NmrPredictionResult } from "../domain/contracts";
import { NmrPredictionResultSchema } from "../domain/schemas";
import {
  nmrPredictCarbonCommandId,
  nmrPredictFluorineCommandId,
  nmrPredictPhosphorusCommandId,
  nmrPredictProtonCommandId
} from "../manifest";
import { GnnModelRuntime, type OrtModuleLike } from "../providers/gnn/runtime";

/** `on`: the shipped models. `absent`: no model file can be read. `failed`: every model loads, no inference succeeds. */
export type ModelMode = "on" | "absent" | "failed";
export const MODEL_MODES: readonly ModelMode[] = ["on", "absent", "failed"];

interface WorkerMessage {
  kind: string;
  [key: string]: unknown;
}

type Listener = (event: { data: WorkerMessage }) => void;

const COMMAND = {
  "13C": nmrPredictCarbonCommandId,
  "1H": nmrPredictProtonCommandId,
  "19F": nmrPredictFluorineCommandId,
  "31P": nmrPredictPhosphorusCommandId
} as const;

const failingOrt: OrtModuleLike = {
  env: { wasm: {} },
  Tensor: class { constructor(readonly type: string, readonly data: unknown, readonly dims: readonly number[]) {} },
  InferenceSession: { create: async () => ({ run: async () => { throw new Error("out of memory"); } }) }
};

/** The model source the worker entry has in `mode`, for a predictor run beside it. */
export function modelsFor(mode: ModelMode): GnnModelRuntime {
  return new GnnModelRuntime({
    fetchAsset: async (url) => {
      if (mode === "absent") throw new Error("no such file");
      return new Uint8Array(await readFile(url));
    },
    ...(mode === "failed" ? { loadOrt: async () => failingOrt } : {})
  });
}

export async function startWorkerEntry(mode: ModelMode = "on") {
  const globals = globalThis as unknown as Record<string, unknown>;
  // No nested Worker in Node: the entry predicts in its own thread. ONNX Runtime Web sets `Worker`.
  const names = ["Worker", "fetch", "postMessage", "addEventListener", "removeEventListener"];
  const previous = names.map((name) => [name, name in globals, globals[name]] as const);
  const previousFetch = globalThis.fetch;
  const outbox: WorkerMessage[] = [];
  let onMessage: Listener | undefined;

  delete globals.Worker;
  globals.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "file:") return previousFetch(input, init);
    if (mode === "absent" && url.pathname.endsWith(".onnx")) return new Response(null, { status: 404 });
    return new Response(await readFile(url));
  };
  globals.postMessage = (message: WorkerMessage) => outbox.push(message);
  globals.addEventListener = (type: string, callback: Listener) => {
    if (type === "message") onMessage = callback;
  };
  globals.removeEventListener = () => undefined;
  vi.resetModules();
  if (mode === "failed") vi.doMock("onnxruntime-web/wasm", () => failingOrt);
  await import("../workerEntry");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(outbox.some((message) => message.kind === "ready")).toBe(true);
  outbox.length = 0;

  const send = (message: WorkerMessage): void => {
    if (!onMessage) throw new Error("worker entry did not register its message listener");
    onMessage({ data: message });
  };

  async function runReport(structure: ChemicalStructureInput, nucleus: NmrNucleus) {
    const source: PluginSelectedMolecule = {
      objectId: "m1", documentId: "d1", pageId: "p1",
      structureFormat: structure.format, structure: structure.value, sourceFingerprint: "fixture"
    };
    const reports: PluginPanelReport[] = [];
    const writes: PluginAnalysisRecordInput[] = [];
    outbox.length = 0;
    const commandRequestId = `estimate-${nucleus}`;
    send({ kind: "invokeCommand", commandRequestId, commandId: COMMAND[nucleus] });

    let settled: WorkerMessage | undefined;
    for (let round = 0; round < 6000 && !settled; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      for (const message of outbox.splice(0, outbox.length)) {
        if (message.kind === "commandSettled" && message.commandRequestId === commandRequestId) {
          settled = message;
          continue;
        }
        if (message.kind !== "capabilityRequest") continue;
        const { requestId, namespace, method, args } = message as WorkerMessage & {
          requestId: number; namespace: string; method: string; args: unknown[];
        };
        let value: unknown;
        if (namespace === "selection" && method === "getSelection") {
          value = { objectIds: [source.objectId], molecules: [source] };
        } else if (namespace === "panels" && method === "showReport") {
          reports.push(args[1] as PluginPanelReport);
        } else if (namespace === "analysis" && method === "write") {
          writes.push(args[0] as PluginAnalysisRecordInput);
          value = { id: "r", pluginId: "p", createdAt: "t" };
        }
        send({ kind: "capabilityResult", requestId, ok: true, value });
      }
    }
    expect(settled).toMatchObject({ ok: true });
    const outcome = (settled as WorkerMessage & { value: { ok: boolean; data?: NmrPredictionResult; error?: { message: string } } }).value;
    if (!outcome.ok || !outcome.data) throw new Error(outcome.error?.message ?? "worker command failed");
    const result = NmrPredictionResultSchema.parse(structuredClone(outcome.data)) as NmrPredictionResult;
    const report = reports.at(-1);
    if (!report) throw new Error("the command showed no report");
    expect(PluginPanelReportSchema.safeParse(report).success).toBe(true);
    expect(writes).toHaveLength(1);
    return { result, report };
  }

  const stop = (): void => {
    vi.doUnmock("onnxruntime-web/wasm");
    for (const [name, existed, value] of previous) {
      if (existed) globals[name] = value;
      else delete globals[name];
    }
  };
  return { runReport, stop };
}
