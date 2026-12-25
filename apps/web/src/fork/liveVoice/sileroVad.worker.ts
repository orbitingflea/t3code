/// <reference lib="webworker" />

import * as ort from "onnxruntime-web/wasm";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";

const SILERO_SAMPLE_RATE = 16_000n;
const SILERO_FRAME_SAMPLES = 512;
const SILERO_CONTEXT_SAMPLES = 64;
const SILERO_WINDOW_SAMPLES = SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES;
const SILERO_STATE_SIZE = 2 * 1 * 128;

export type SileroVadWorkerRequest =
  | { readonly type: "init"; readonly modelBytes: ArrayBuffer }
  | { readonly type: "process"; readonly generation: number; readonly pcm: ArrayBuffer }
  | { readonly type: "flush"; readonly generation: number }
  | { readonly type: "reset"; readonly generation: number };

export type SileroVadWorkerResponse =
  | { readonly type: "ready" }
  | { readonly type: "flushed" }
  | { readonly type: "error"; readonly generation?: number; readonly message: string }
  | {
      readonly type: "frame";
      readonly generation: number;
      readonly pcm: ArrayBuffer;
      readonly speechProbability: number;
    };

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = {
  mjs: ortMjsUrl,
  wasm: ortWasmUrl,
};

let session: ort.InferenceSession | null = null;
let currentGeneration = 0;
let stateData = new Float32Array(SILERO_STATE_SIZE);
let contextData = new Float32Array(SILERO_CONTEXT_SAMPLES);
let pendingPcm = new Float32Array(0);
const srTensor = new ort.Tensor("int64", BigInt64Array.from([SILERO_SAMPLE_RATE]), []);
let workQueue: Promise<void> = Promise.resolve();

function resetBuffers(): void {
  stateData = new Float32Array(SILERO_STATE_SIZE);
  contextData = new Float32Array(SILERO_CONTEXT_SAMPLES);
  pendingPcm = new Float32Array(0);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : String(error);
}

function postResponse(message: SileroVadWorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

async function handleInit(modelBytes: ArrayBuffer): Promise<void> {
  try {
    session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    postResponse({ type: "ready" });
  } catch (error) {
    postResponse({
      type: "error",
      message: `Failed to initialize Silero VAD: ${errorMessage(error)}`,
    });
  }
}

async function runSingleFrame(
  activeSession: ort.InferenceSession,
  pcm: Float32Array,
): Promise<number> {
  const windowBuffer = new Float32Array(SILERO_WINDOW_SAMPLES);
  windowBuffer.set(contextData, 0);
  windowBuffer.set(pcm, SILERO_CONTEXT_SAMPLES);

  const inputTensor = new ort.Tensor("float32", windowBuffer, [1, SILERO_WINDOW_SAMPLES]);
  const stateTensor = new ort.Tensor("float32", stateData, [2, 1, 128]);
  const outputs = await activeSession.run({
    input: inputTensor,
    state: stateTensor,
    sr: srTensor,
  });

  const probTensor = outputs.output;
  const nextStateTensor = outputs.stateN;
  if (!probTensor || probTensor.data.length === 0) {
    throw new Error("Silero VAD model returned no speech probability output.");
  }
  const rawProbability = Number(probTensor.data[0]);
  if (!Number.isFinite(rawProbability)) {
    throw new Error("Silero VAD model returned a non-finite speech probability.");
  }
  if (
    !nextStateTensor ||
    !(nextStateTensor.data instanceof Float32Array) ||
    nextStateTensor.data.length !== SILERO_STATE_SIZE
  ) {
    throw new Error("Silero VAD model returned an unexpected state tensor.");
  }

  stateData.set(nextStateTensor.data);
  contextData.set(windowBuffer.subarray(SILERO_FRAME_SAMPLES));
  return Math.max(0, Math.min(1, rawProbability));
}

async function processPending(generation: number, minSamples: number): Promise<void> {
  if (!session || generation !== currentGeneration) {
    return;
  }
  while (pendingPcm.length >= minSamples) {
    const pcm = pendingPcm.slice(0, SILERO_FRAME_SAMPLES);
    pendingPcm = pendingPcm.slice(SILERO_FRAME_SAMPLES);
    try {
      const speechProbability = await runSingleFrame(session, pcm);
      postResponse({ type: "frame", generation, pcm: pcm.buffer, speechProbability }, [pcm.buffer]);
    } catch (error) {
      postResponse({
        type: "error",
        generation,
        message: `Silero VAD inference failed: ${errorMessage(error)}`,
      });
    }
  }
}

async function handleProcess(generation: number, pcmBuffer: ArrayBuffer): Promise<void> {
  const incoming = new Float32Array(pcmBuffer);
  const combined = new Float32Array(pendingPcm.length + incoming.length);
  combined.set(pendingPcm, 0);
  combined.set(incoming, pendingPcm.length);
  pendingPcm = combined;
  await processPending(generation, SILERO_FRAME_SAMPLES);
}

async function handleFlush(generation: number): Promise<void> {
  await processPending(generation, 1);
  postResponse({ type: "flushed" });
}

self.addEventListener("message", (event: MessageEvent<SileroVadWorkerRequest>) => {
  const request = event.data;
  workQueue = workQueue
    .then(async () => {
      switch (request.type) {
        case "init":
          await handleInit(request.modelBytes);
          return;
        case "process":
          await handleProcess(request.generation, request.pcm);
          return;
        case "flush":
          await handleFlush(request.generation);
          return;
        case "reset":
          currentGeneration = request.generation;
          resetBuffers();
          return;
      }
    })
    .catch((error: unknown) => {
      postResponse({
        type: "error",
        message: errorMessage(error),
      });
    });
});
