/// <reference lib="webworker" />

import * as ort from "onnxruntime-web/wasm";
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";

const SILERO_SAMPLE_RATE = 16_000n;
const SILERO_FRAME_SAMPLES = 512;
const SILERO_CONTEXT_SAMPLES = 64;
const SILERO_WINDOW_SAMPLES = SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES;
const SILERO_STATE_SIZE = 2 * 1 * 128;

export interface SileroVadProcessedFrame {
  readonly pcm: ArrayBuffer;
  readonly speechProbability: number;
}

export type SileroVadWorkerRequest =
  | { readonly type: "init"; readonly requestId: number; readonly modelBytes: ArrayBuffer }
  | { readonly type: "process"; readonly pcm: ArrayBuffer }
  | { readonly type: "reset" }
  | { readonly type: "dispose" };

export type SileroVadWorkerResponse =
  | { readonly type: "ready"; readonly requestId: number }
  | { readonly type: "error"; readonly requestId: number | null; readonly message: string }
  | { readonly type: "frames"; readonly frames: ReadonlyArray<SileroVadProcessedFrame> };

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = {
  mjs: ortMjsUrl,
  wasm: ortWasmUrl,
};

let session: ort.InferenceSession | null = null;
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

async function handleInit(requestId: number, modelBytes: ArrayBuffer): Promise<void> {
  if (session) {
    await session.release();
    session = null;
  }
  resetBuffers();
  try {
    session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    postResponse({ type: "ready", requestId });
  } catch (error) {
    session = null;
    postResponse({
      type: "error",
      requestId,
      message: `Failed to initialize Silero VAD: ${errorMessage(error)}`,
    });
  }
}

async function handleProcess(pcmBuffer: ArrayBuffer): Promise<void> {
  const activeSession = session;
  if (!activeSession) {
    return;
  }

  const incoming = new Float32Array(pcmBuffer);
  if (incoming.length === 0) {
    return;
  }

  const combined = new Float32Array(pendingPcm.length + incoming.length);
  combined.set(pendingPcm, 0);
  combined.set(incoming, pendingPcm.length);

  const frameCount = Math.floor(combined.length / SILERO_FRAME_SAMPLES);
  const consumed = frameCount * SILERO_FRAME_SAMPLES;
  pendingPcm = combined.slice(consumed);
  if (frameCount === 0) {
    return;
  }

  const frames: SileroVadProcessedFrame[] = [];
  const transfer: Transferable[] = [];
  const windowBuffer = new Float32Array(SILERO_WINDOW_SAMPLES);

  try {
    for (let i = 0; i < frameCount; i += 1) {
      const start = i * SILERO_FRAME_SAMPLES;
      const frame = combined.slice(start, start + SILERO_FRAME_SAMPLES);

      windowBuffer.set(contextData, 0);
      windowBuffer.set(frame, SILERO_CONTEXT_SAMPLES);

      const inputTensor = new ort.Tensor("float32", windowBuffer, [1, SILERO_WINDOW_SAMPLES]);
      const stateTensor = new ort.Tensor("float32", stateData, [2, 1, 128]);
      const outputs = await activeSession.run({
        input: inputTensor,
        state: stateTensor,
        sr: srTensor,
      });

      const probTensor = outputs.output;
      const nextStateTensor = outputs.stateN;
      const rawProbability =
        probTensor && probTensor.data.length > 0 ? Number(probTensor.data[0]) : 0;
      const speechProbability = Number.isFinite(rawProbability)
        ? Math.max(0, Math.min(1, rawProbability))
        : 0;

      if (nextStateTensor && nextStateTensor.data.length === SILERO_STATE_SIZE) {
        stateData.set(nextStateTensor.data as Float32Array);
      }
      contextData.set(frame.subarray(SILERO_FRAME_SAMPLES - SILERO_CONTEXT_SAMPLES));

      frames.push({ pcm: frame.buffer, speechProbability });
      transfer.push(frame.buffer);
    }

    postResponse({ type: "frames", frames }, transfer);
  } catch (error) {
    postResponse({
      type: "error",
      requestId: null,
      message: `Silero VAD inference failed: ${errorMessage(error)}`,
    });
  }
}

async function handleDispose(): Promise<void> {
  const activeSession = session;
  session = null;
  resetBuffers();
  if (activeSession) {
    await activeSession.release();
  }
}

self.addEventListener("message", (event: MessageEvent<SileroVadWorkerRequest>) => {
  const request = event.data;
  workQueue = workQueue
    .then(async () => {
      switch (request.type) {
        case "init":
          await handleInit(request.requestId, request.modelBytes);
          return;
        case "process":
          await handleProcess(request.pcm);
          return;
        case "reset":
          resetBuffers();
          return;
        case "dispose":
          await handleDispose();
          return;
      }
    })
    .catch((error: unknown) => {
      postResponse({
        type: "error",
        requestId: null,
        message: errorMessage(error),
      });
    });
});
