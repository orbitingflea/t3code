import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  type VoiceTurnEndpointResult,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as SpeechModelStore from "../../speech/SpeechModelStore.ts";
import { loadSmartTurnRuntime, type SmartTurnRuntime } from "./smartTurnRuntime.ts";
import { computeWhisperLogMelFeaturesAsync } from "./whisperLogMel.ts";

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

export class SmartTurnInvalidAudioError extends Schema.TaggedError<SmartTurnInvalidAudioError>()(
  "SmartTurnInvalidAudioError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SmartTurnModelDownloadError extends Schema.TaggedError<SmartTurnModelDownloadError>()(
  "SmartTurnModelDownloadError",
  {
    model: Schema.optional(Schema.Literals(["smart-turn-v3", "silero-vad"])),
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

export type SmartTurnError =
  | SmartTurnInvalidAudioError
  | SmartTurnModelDownloadError
  | SmartTurnInferenceError;

export class SmartTurnService extends Context.Service<
  SmartTurnService,
  {
    readonly prepare: Effect.Effect<void, SmartTurnModelDownloadError | SmartTurnInferenceError>;
    readonly readVadModel: Effect.Effect<Uint8Array, SmartTurnModelDownloadError>;
    readonly detectEndOfTurn: (
      audio: Float32Array,
    ) => Effect.Effect<VoiceTurnEndpointResult, SmartTurnError>;
    readonly release: Effect.Effect<void>;
  }
>()("t3/fork/voiceTurnEndpoint/SmartTurnService") {}

interface SmartTurnServiceOptions {
  readonly model?: SpeechModelStore.ModelFile;
  readonly vadModel?: SpeechModelStore.ModelFile;
  readonly baseUrl?: string;
  readonly downloadTimeout?: Duration.Input;
}

const loadError = (cause: unknown) => new SmartTurnInferenceError({ stage: "load", cause });
const inferError = (cause: unknown) => new SmartTurnInferenceError({ stage: "infer", cause });

const makeWithOptions = Effect.fn("SmartTurnService.make")(function* (
  options: SmartTurnServiceOptions = {},
) {
  const store = yield* SpeechModelStore.SpeechModelStore;
  const fs = yield* FileSystem.FileSystem;
  const model = options.model ?? SMART_TURN_V3_MODEL;
  const vadModel = options.vadModel ?? SILERO_VAD_ONNX_MODEL;
  const baseUrl = options.baseUrl ?? import.meta.url;
  const downloadTimeout = options.downloadTimeout ?? DOWNLOAD_TIMEOUT;
  const lock = yield* Semaphore.make(1);
  const vadLock = yield* Semaphore.make(1);

  let generation = 0;
  let releaseSignal = yield* Deferred.make<void>();
  let runtime: SmartTurnRuntime | undefined;

  const disposeRuntime = (target: SmartTurnRuntime | undefined) =>
    target === undefined
      ? Effect.void
      : Effect.promise(() => target.dispose().catch(() => undefined));

  const release: SmartTurnService["Service"]["release"] = Effect.gen(function* () {
    generation += 1;
    const previousSignal = releaseSignal;
    releaseSignal = yield* Deferred.make<void>();
    const current = runtime;
    runtime = undefined;
    yield* Deferred.succeed(previousSignal, undefined).pipe(Effect.ignore);
    yield* disposeRuntime(current);
  }).pipe(Effect.withSpan("SmartTurnService.release"));

  yield* Effect.addFinalizer(() => release);

  const ensureRuntimeLocked = Effect.fnUntraced(function* (
    requestGeneration: number,
    requestReleaseSignal: Deferred.Deferred<void>,
  ) {
    if (requestGeneration !== generation) {
      return yield* loadError("Smart Turn runtime was released.");
    }
    if (runtime !== undefined) return runtime;
    const abortOnRelease = Deferred.await(requestReleaseSignal).pipe(
      Effect.andThen(Effect.fail(loadError("Smart Turn runtime was released."))),
    );
    const modelPath = yield* Effect.raceFirst(
      store.download(model).pipe(
        Effect.timeoutOrElse({
          duration: downloadTimeout,
          orElse: () => Effect.fail("Smart Turn model download timed out."),
        }),
        Effect.mapError((cause) => new SmartTurnModelDownloadError({ cause })),
      ),
      abortOnRelease,
    );
    if (requestGeneration !== generation) {
      return yield* loadError("Smart Turn runtime was released during model acquisition.");
    }
    let candidate: SmartTurnRuntime | undefined;
    const loaded = yield* Effect.raceFirst(
      Effect.tryPromise({
        try: (signal) =>
          loadSmartTurnRuntime(modelPath, baseUrl, {
            signal,
            onExit: () => {
              if (candidate !== undefined && runtime === candidate) runtime = undefined;
            },
          }),
        catch: loadError,
      }).pipe(
        Effect.timeoutOrElse({
          duration: LOAD_TIMEOUT,
          orElse: () => Effect.fail(loadError("Smart Turn runtime startup timed out.")),
        }),
      ),
      abortOnRelease,
    );
    candidate = loaded;
    if (requestGeneration !== generation) {
      yield* disposeRuntime(loaded);
      return yield* loadError("Smart Turn runtime was released while loading.");
    }
    runtime = loaded;
    return loaded;
  });

  const prepare: SmartTurnService["Service"]["prepare"] = Effect.suspend(() => {
    const requestGeneration = generation;
    const requestReleaseSignal = releaseSignal;
    return lock.withPermit(
      ensureRuntimeLocked(requestGeneration, requestReleaseSignal).pipe(Effect.asVoid),
    );
  }).pipe(Effect.withSpan("SmartTurnService.prepare"));

  const detectEndOfTurn: SmartTurnService["Service"]["detectEndOfTurn"] = Effect.fn(
    "SmartTurnService.detectEndOfTurn",
  )(function* (audio) {
    if (audio.length === 0) {
      return yield* new SmartTurnInvalidAudioError({ reason: "Audio payload must not be empty." });
    }
    for (let i = 0; i < audio.length; i += 1) {
      if (!Number.isFinite(audio[i])) {
        return yield* new SmartTurnInvalidAudioError({
          reason: "Audio payload contains non-finite samples.",
        });
      }
    }
    const requestGeneration = generation;
    const requestReleaseSignal = releaseSignal;
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const active = yield* ensureRuntimeLocked(requestGeneration, requestReleaseSignal);
        const features = yield* Effect.raceFirst(
          Effect.tryPromise({
            try: (signal) => computeWhisperLogMelFeaturesAsync(audio, signal),
            catch: inferError,
          }),
          Deferred.await(requestReleaseSignal).pipe(
            Effect.andThen(Effect.fail(inferError("Smart Turn runtime was released."))),
          ),
        );
        const startedAt = yield* Clock.monotonicTimeNanos;
        const probability = yield* Effect.tryPromise({
          try: () => active.predict(features),
          catch: inferError,
        }).pipe(
          Effect.timeoutOrElse({
            duration: INFERENCE_TIMEOUT,
            orElse: () =>
              Effect.sync(() => {
                if (runtime === active) runtime = undefined;
                void active.dispose().catch(() => undefined);
              }).pipe(Effect.andThen(Effect.fail(inferError("Smart Turn inference timed out.")))),
          }),
        );
        const finishedAt = yield* Clock.monotonicTimeNanos;
        return {
          complete: probability > VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
          probability,
          threshold: VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
          inferenceMs: Math.max(0, Number(finishedAt - startedAt) / 1_000_000),
        };
      }),
    );
  });

  const readVadModel: SmartTurnService["Service"]["readVadModel"] = vadLock
    .withPermit(
      Effect.gen(function* () {
        const vadPath = yield* store.download(vadModel).pipe(
          Effect.timeoutOrElse({
            duration: downloadTimeout,
            orElse: () => Effect.fail("Silero VAD model download timed out."),
          }),
        );
        return yield* fs.readFile(vadPath);
      }).pipe(
        Effect.mapError((cause) => new SmartTurnModelDownloadError({ model: "silero-vad", cause })),
      ),
    )
    .pipe(Effect.withSpan("SmartTurnService.readVadModel"));

  return SmartTurnService.of({ prepare, readVadModel, detectEndOfTurn, release });
});

export const makeLayer = (options?: SmartTurnServiceOptions) =>
  Layer.effect(SmartTurnService, makeWithOptions(options));

export const layer = makeLayer();
