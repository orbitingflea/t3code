import type { SileroVadWorkerRequest, SileroVadWorkerResponse } from "./sileroVad.worker";

export interface SileroVadFrame {
  readonly pcm: Float32Array;
  readonly speechProbability: number;
}

export interface SileroVadClient {
  readonly feedPcm: (pcm: Float32Array) => void;
  readonly flush: () => Promise<void>;
  readonly reset: () => void;
  readonly dispose: () => void;
}

export interface CreateSileroVadClientOptions {
  readonly modelBytes: Uint8Array;
  readonly onFrames: (frames: ReadonlyArray<SileroVadFrame>) => void;
  readonly onError: (message: string) => void;
}

const INIT_TIMEOUT_MS = 160_000;

export async function createSileroVadClient(
  options: CreateSileroVadClientOptions,
): Promise<SileroVadClient> {
  if (typeof Worker !== "function") {
    throw new Error("Web Workers are not available in this browser.");
  }

  const worker = new Worker(new URL("./sileroVad.worker.ts", import.meta.url), {
    type: "module",
  });
  let generation = 0;
  let disposed = false;
  let initialized = false;
  const pendingFlushes = new Array<() => void>();

  const settlePendingFlushes = () => {
    for (const resolveFlush of pendingFlushes.splice(0)) {
      resolveFlush();
    }
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    settlePendingFlushes();
    worker.terminate();
  };

  await new Promise<void>((resolve, reject) => {
    const failInit = (message: string) => {
      clearTimeout(initTimer);
      dispose();
      reject(new Error(message));
    };
    const initTimer = setTimeout(
      () => failInit("Speech detection took too long to load."),
      INIT_TIMEOUT_MS,
    );

    worker.addEventListener("message", (event: MessageEvent<SileroVadWorkerResponse>) => {
      if (disposed) {
        return;
      }
      const response = event.data;
      if (response.type === "ready") {
        initialized = true;
        clearTimeout(initTimer);
        resolve();
        return;
      }
      if (response.type === "flushed") {
        pendingFlushes.shift()?.();
        return;
      }
      if (response.type === "error") {
        if (!initialized) {
          failInit(response.message);
          return;
        }
        if (response.generation !== undefined && response.generation !== generation) {
          return;
        }
        options.onError(response.message);
        return;
      }
      if (response.type === "frame") {
        if (response.generation !== generation) {
          return;
        }
        options.onFrames([
          {
            pcm: new Float32Array(response.pcm),
            speechProbability: response.speechProbability,
          },
        ]);
      }
    });

    worker.addEventListener("error", (event) => {
      const message = event.message || "Silero VAD worker crashed.";
      if (!initialized) {
        failInit(message);
        return;
      }
      settlePendingFlushes();
      if (!disposed) {
        options.onError(message);
      }
    });

    worker.addEventListener("messageerror", () => {
      const message = "Silero VAD worker sent an unreadable message.";
      if (!initialized) {
        failInit(message);
        return;
      }
      settlePendingFlushes();
      if (!disposed) {
        options.onError(message);
      }
    });

    const modelCopy = options.modelBytes.slice();
    const initRequest: SileroVadWorkerRequest = {
      type: "init",
      modelBytes: modelCopy.buffer,
    };
    worker.postMessage(initRequest, [modelCopy.buffer]);
  });

  return {
    feedPcm: (pcm: Float32Array) => {
      if (disposed || pcm.length === 0) {
        return;
      }
      const copy = pcm.slice();
      const request: SileroVadWorkerRequest = {
        type: "process",
        generation,
        pcm: copy.buffer,
      };
      worker.postMessage(request, [copy.buffer]);
    },
    flush: () => {
      if (disposed) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveFlush) => {
        pendingFlushes.push(resolveFlush);
        const request: SileroVadWorkerRequest = { type: "flush", generation };
        worker.postMessage(request, []);
      });
    },
    reset: () => {
      if (disposed) {
        return;
      }
      generation += 1;
      const request: SileroVadWorkerRequest = { type: "reset", generation };
      worker.postMessage(request, []);
    },
    dispose,
  };
}
