import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  type VoiceTurnEndpointResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import { loadSmartTurnRuntime, type SmartTurnRuntime } from "./smartTurnRuntime.ts";
import { computeWhisperLogMelFeatures } from "./whisperLogMel.ts";

export const SMART_TURN_V3_MODEL: SpeechModelStore.ModelFile = {
  id: "pipecat-ai/smart-turn-v3",
  revision: "f766f81d3cfdf7737ac64aad813d91bbfd56bf93",
  filename: "smart-turn-v3.2-cpu.onnx",
  size: 8_679_182,
  sha256: "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
};

const SILERO_VAD_ONNX_MODEL: SpeechModelStore.ModelFile = {
  id: "onnx-community/silero-vad",
  revision: "e71cae966052b992a7eca6b17738916ce0eca4ec",
  filename: "onnx/model.onnx",
  size: 2_243_022,
  sha256: "a4a068cd6cf1ea8355b84327595838ca748ec29a25bc91fc82e6c299ccdc5808",
};

const DOWNLOAD_TIMEOUT = Duration.seconds(120);
const LOAD_TIMEOUT = Duration.seconds(30);
const INFERENCE_TIMEOUT = Duration.seconds(10);

export class SmartTurnModelDownloadError extends Schema.TaggedError<SmartTurnModelDownloadError>()(
  "SmartTurnModelDownloadError",
  {
    model: Schema.Literals(["smart-turn-v3", "silero-vad"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.model === "silero-vad"
      ? "Failed to download the Silero VAD model."
      : "Failed to download the Smart Turn v3 model.";
  }
}

export class SmartTurnInferenceError extends Schema.TaggedError<SmartTurnInferenceError>()(
  "SmartTurnInferenceError",
  { stage: Schema.Literals(["load", "infer"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return this.stage === "load"
      ? "Failed to load the Smart Turn v3 ONNX runtime."
      : "Failed to run Smart Turn v3 end-of-turn inference.";
  }
}

export type SmartTurnError = SmartTurnModelDownloadError | SmartTurnInferenceError;

export class SmartTurnService extends Context.Service<
  SmartTurnService,
  {
    readonly prepare: Effect.Effect<void, SmartTurnError>;
    readonly readVadModel: Effect.Effect<Uint8Array, SmartTurnModelDownloadError>;
    /** Takes 16 kHz mono samples and judges their last eight seconds. */
    readonly detectEndOfTurn: (
      audio: Float32Array,
    ) => Effect.Effect<VoiceTurnEndpointResult, SmartTurnError>;
  }
>()("t3/fork/voiceTurnEndpoint/SmartTurnService") {}

interface SmartTurnServiceOptions {
  readonly model?: SpeechModelStore.ModelFile;
  readonly vadModel?: SpeechModelStore.ModelFile;
  readonly downloadTimeout?: Duration.Input;
}

const loadError = (cause: unknown) => new SmartTurnInferenceError({ stage: "load", cause });
const inferError = (cause: unknown) => new SmartTurnInferenceError({ stage: "infer", cause });

const makeWithOptions = Effect.fn("SmartTurnService.make")(function* (
  options: SmartTurnServiceOptions = {},
) {
  const store = yield* SpeechModelStore.SpeechModelStore;
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const downloadTimeout = options.downloadTimeout ?? DOWNLOAD_TIMEOUT;
  const predicting = yield* Semaphore.make(1);

  const download = (
    model: SmartTurnModelDownloadError["model"],
    file: SpeechModelStore.ModelFile,
  ) =>
    store.download(file).pipe(
      Effect.timeoutOrElse({
        duration: downloadTimeout,
        orElse: () => Effect.fail("Model download timed out."),
      }),
      Effect.mapError((cause) => new SmartTurnModelDownloadError({ model, cause })),
    );

  interface RuntimeEntry {
    readonly runtime: SmartTurnRuntime;
    readonly reload: Effect.Effect<RuntimeEntry, SmartTurnError>;
  }

  const loadRuntime: Effect.Effect<RuntimeEntry, SmartTurnError> = Effect.gen(function* () {
    const modelPath = yield* download("smart-turn-v3", options.model ?? SMART_TURN_V3_MODEL);
    const runtime = yield* Effect.tryPromise({
      try: (signal) => loadSmartTurnRuntime(modelPath, import.meta.url, signal),
      catch: loadError,
    }).pipe(
      Effect.timeoutOrElse({
        duration: LOAD_TIMEOUT,
        orElse: () => Effect.fail(loadError("Smart Turn runtime startup timed out.")),
      }),
    );
    yield* Scope.addFinalizer(
      scope,
      Effect.promise(() => runtime.dispose().catch(() => undefined)),
    );
    const reload = yield* Effect.cached(
      Cache.invalidateWhen(runtimes, "shared", (entry) => entry.runtime === runtime).pipe(
        Effect.andThen(Cache.get(runtimes, "shared")),
      ),
    );
    return { runtime, reload };
  });

  // Concurrent callers share one attempt, so an outage fails them together instead of one by one.
  const runtimes = yield* Cache.makeWith((_key: "shared") => loadRuntime, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  const ensureRunning = Effect.fn("SmartTurnService.ensureRunning")(function* (
    entry: RuntimeEntry,
  ) {
    let current = entry;
    while (!current.runtime.isRunning()) current = yield* current.reload;
    return current;
  });
  const runningRuntime = Cache.get(runtimes, "shared").pipe(Effect.flatMap(ensureRunning));

  const vadDownload = yield* Effect.cachedWithTTL(
    download("silero-vad", options.vadModel ?? SILERO_VAD_ONNX_MODEL),
    Duration.zero,
  );

  const prepare: SmartTurnService["Service"]["prepare"] = runningRuntime.pipe(
    Effect.asVoid,
    Effect.withSpan("SmartTurnService.prepare"),
  );

  const detectEndOfTurn: SmartTurnService["Service"]["detectEndOfTurn"] = Effect.fn(
    "SmartTurnService.detectEndOfTurn",
  )(function* (audio) {
    const features = yield* Effect.tryPromise({
      try: (signal) => computeWhisperLogMelFeatures(audio, signal),
      catch: inferError,
    });
    const entry = yield* runningRuntime;
    const [elapsed, probability] = yield* ensureRunning(entry).pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.tryPromise({ try: () => runtime.predict(features), catch: inferError }).pipe(
          Effect.timeoutOrElse({
            duration: INFERENCE_TIMEOUT,
            orElse: () =>
              Effect.sync(() => void runtime.dispose().catch(() => undefined)).pipe(
                Effect.andThen(Effect.fail(inferError("Smart Turn inference timed out."))),
              ),
          }),
          Effect.timed,
          // The worker cannot drop a prediction, so a cancelled caller holds its turn until it settles.
          Effect.uninterruptible,
        ),
      ),
      predicting.withPermit,
    );
    return {
      complete: probability > VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
      probability,
      threshold: VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
      inferenceMs: Duration.toMillis(elapsed),
    };
  });

  const readVadModel: SmartTurnService["Service"]["readVadModel"] = vadDownload.pipe(
    Effect.flatMap((path) =>
      fs
        .readFile(path)
        .pipe(
          Effect.mapError(
            (cause) => new SmartTurnModelDownloadError({ model: "silero-vad", cause }),
          ),
        ),
    ),
    Effect.withSpan("SmartTurnService.readVadModel"),
  );

  return SmartTurnService.of({ prepare, readVadModel, detectEndOfTurn });
});

export const makeLayer = (options?: SmartTurnServiceOptions) =>
  Layer.effect(SmartTurnService, makeWithOptions(options));

export const layer = makeLayer();
