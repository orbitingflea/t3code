import type { SileroVadWorkerRequest, SileroVadWorkerResponse } from "./sileroVad.worker";

export interface SileroVadFrame {
  readonly pcm: Float32Array;
  readonly speechProbability: number;
}

export interface SileroVadClient {
  readonly feedPcm: (pcm: Float32Array) => void;
  readonly reset: () => void;
  readonly dispose: () => void;
}

export interface CreateSileroVadClientOptions {
  readonly modelBytes: Uint8Array;
  readonly onFrames: (frames: ReadonlyArray<SileroVadFrame>) => void;
  readonly onError: (message: string) => void;
}

let nextRequestId = 1;

export async function createSileroVadClient(
  options: CreateSileroVadClientOptions,
): Promise<SileroVadClient> {
  if (typeof Worker !== "function") {
    throw new Error("Web Workers are not available in this browser.");
  }

  const worker = new Worker(new URL("./sileroVad.worker.ts", import.meta.url), {
    type: "module",
  });
  const requestId = nextRequestId++;
  let disposed = false;
  let initialized = false;

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    try {
      const request: SileroVadWorkerRequest = { type: "dispose" };
      worker.postMessage(request, []);
    } catch {
      // Worker may already be terminated.
    }
    worker.terminate();
  };

  await new Promise<void>((resolve, reject) => {
    const failInit = (message: string) => {
      dispose();
      reject(new Error(message));
    };

    worker.addEventListener("message", (event: MessageEvent<SileroVadWorkerResponse>) => {
      if (disposed) {
        return;
      }
      const response = event.data;
      if (response.type === "ready" && response.requestId === requestId) {
        initialized = true;
        resolve();
        return;
      }
      if (response.type === "error") {
        if (!initialized && (response.requestId === requestId || response.requestId === null)) {
          failInit(response.message);
          return;
        }
        options.onError(response.message);
        return;
      }
      if (response.type === "frames") {
        const frames: SileroVadFrame[] = response.frames.map((frame) => ({
          pcm: new Float32Array(frame.pcm),
          speechProbability: frame.speechProbability,
        }));
        options.onFrames(frames);
      }
    });

    worker.addEventListener("error", (event) => {
      const message = event.message || "Silero VAD worker crashed.";
      if (!initialized) {
        failInit(message);
        return;
      }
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
      if (!disposed) {
        options.onError(message);
      }
    });

    const modelCopy = options.modelBytes.slice();
    const initRequest: SileroVadWorkerRequest = {
      type: "init",
      requestId,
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
      const request: SileroVadWorkerRequest = { type: "process", pcm: copy.buffer };
      worker.postMessage(request, [copy.buffer]);
    },
    reset: () => {
      if (disposed) {
        return;
      }
      const request: SileroVadWorkerRequest = { type: "reset" };
      worker.postMessage(request, []);
    },
    dispose,
  };
}
