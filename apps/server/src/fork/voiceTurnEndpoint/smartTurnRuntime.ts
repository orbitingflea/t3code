import * as NodeWorkerThreads from "node:worker_threads";

import { rawAsset } from "../../rawAsset.ts";
import { SMART_TURN_NUM_FRAMES, SMART_TURN_NUM_MELS } from "./whisperLogMel.ts";

const workerEntry = rawAsset("fork/voiceTurnEndpoint/smartTurnWorker.raw.cjs");

type WorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "failed"; readonly error: string }
  | { readonly type: "prediction"; readonly id: number; readonly probability: number }
  | { readonly type: "error"; readonly id: number; readonly error: string };

export interface SmartTurnRuntime {
  readonly predict: (features: Float32Array) => Promise<number>;
  readonly dispose: () => Promise<void>;
}

export async function loadSmartTurnRuntime(
  modelPath: string,
  baseUrl: string,
  lifetime: { readonly onExit?: () => void; readonly signal?: AbortSignal } = {},
): Promise<SmartTurnRuntime> {
  if (lifetime.signal?.aborted) throw new Error("Smart Turn runtime startup aborted.");
  const worker = new NodeWorkerThreads.Worker(workerEntry, {
    eval: true,
    workerData: {
      baseUrl,
      modelPath,
      numMels: SMART_TURN_NUM_MELS,
      numFrames: SMART_TURN_NUM_FRAMES,
    },
  });

  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<number>>>();
  const ready = Promise.withResolvers<void>();
  let nextId = 0;
  let isReady = false;
  let stopped: Error | undefined;
  let disposePromise: Promise<void> | undefined;

  const stop = (error: Error) => {
    stopped ??= error;
    ready.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  worker.on("error", stop);
  worker.on("exit", (code) => {
    stop(new Error(`Smart Turn worker exited (${code}).`));
    if (isReady && disposePromise === undefined) lifetime.onExit?.();
  });
  worker.on("message", (reply: WorkerReply) => {
    if (reply.type === "ready") {
      isReady = true;
      return ready.resolve();
    }
    if (reply.type === "failed") return stop(new Error(reply.error));
    const request = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.type === "prediction") request?.resolve(reply.probability);
    else request?.reject(new Error(reply.error));
  });
  worker.unref();

  const dispose = () => {
    disposePromise ??= (async () => {
      stop(new Error("Smart Turn runtime released."));
      await worker.terminate();
    })();
    return disposePromise;
  };

  const onAbort = () => void dispose();
  lifetime.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await ready.promise;
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  } finally {
    lifetime.signal?.removeEventListener("abort", onAbort);
  }

  return {
    predict: (features) => {
      if (stopped) return Promise.reject(stopped);
      const id = nextId++;
      const request = Promise.withResolvers<number>();
      pending.set(id, request);
      const transferable = features.slice();
      worker.postMessage({ id, features: transferable }, [transferable.buffer]);
      return request.promise;
    },
    dispose,
  };
}
