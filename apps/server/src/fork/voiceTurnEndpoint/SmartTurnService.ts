import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  type VoiceTurnEndpointResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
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
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to download the Smart Turn v3 model.";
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

type SmartTurnError =
  | SmartTurnInvalidAudioError
  | SmartTurnModelDownloadError
  | SmartTurnInferenceError;

export class SmartTurnService extends Context.Service<
  SmartTurnService,
  {
    readonly prepare: Effect.Effect<void, SmartTurnModelDownloadError | SmartTurnInferenceError>;
    readonly detectEndOfTurn: (
      audio: Float32Array,
    ) => Effect.Effect<VoiceTurnEndpointResult, SmartTurnError>;
    readonly release: Effect.Effect<void>;
  }
>()("t3/fork/voiceTurnEndpoint/SmartTurnService") {}

interface SmartTurnServiceOptions {
  readonly model?: SpeechModelStore.ModelFile;
  readonly baseUrl?: string;
}

const loadError = (cause: unknown) => new SmartTurnInferenceError({ stage: "load", cause });
const inferError = (cause: unknown) => new SmartTurnInferenceError({ stage: "infer", cause });

const makeWithOptions = Effect.fn("SmartTurnService.make")(function* (
  options: SmartTurnServiceOptions = {},
) {
  const store = yield* SpeechModelStore.SpeechModelStore;
  const model = options.model ?? SMART_TURN_V3_MODEL;
  const baseUrl = options.baseUrl ?? import.meta.url;
  const lock = yield* Semaphore.make(1);

  let generation = 0;
  let runtime: SmartTurnRuntime | undefined;

  const disposeRuntime = (target: SmartTurnRuntime | undefined) =>
    target === undefined
      ? Effect.void
      : Effect.promise(() => target.dispose().catch(() => undefined));

  const release: SmartTurnService["Service"]["release"] = Effect.gen(function* () {
    generation += 1;
    const current = runtime;
    runtime = undefined;
    yield* disposeRuntime(current);
  }).pipe(Effect.withSpan("SmartTurnService.release"));

  yield* Effect.addFinalizer(() => release);

  const ensureRuntimeLocked = Effect.fnUntraced(function* () {
    if (runtime !== undefined) return runtime;
    const currentGeneration = generation;
    const modelPath = yield* store
      .download(model)
      .pipe(Effect.mapError((cause) => new SmartTurnModelDownloadError({ cause })));
    if (currentGeneration !== generation) {
      return yield* loadError("Smart Turn runtime was released during model acquisition.");
    }
    let candidate: SmartTurnRuntime | undefined;
    const loaded = yield* Effect.tryPromise({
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
    );
    candidate = loaded;
    if (currentGeneration !== generation) {
      yield* disposeRuntime(loaded);
      return yield* loadError("Smart Turn runtime was released while loading.");
    }
    runtime = loaded;
    return loaded;
  });

  const prepare: SmartTurnService["Service"]["prepare"] = lock
    .withPermit(ensureRuntimeLocked().pipe(Effect.asVoid))
    .pipe(Effect.withSpan("SmartTurnService.prepare"));

  const detectEndOfTurn: SmartTurnService["Service"]["detectEndOfTurn"] = Effect.fn(
    "SmartTurnService.detectEndOfTurn",
  )(function* (audio) {
    if (audio.length === 0) {
      return yield* new SmartTurnInvalidAudioError({
        reason: "Audio payload must not be empty.",
      });
    }
    const features = computeWhisperLogMelFeatures(audio);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const active = yield* ensureRuntimeLocked();
        const startedAt = yield* Clock.monotonicTimeNanos;
        const probability = yield* Effect.tryPromise({
          try: () => active.predict(features),
          catch: inferError,
        }).pipe(
          Effect.timeoutOrElse({
            duration: INFERENCE_TIMEOUT,
            orElse: () =>
              disposeRuntime(active).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (runtime === active) runtime = undefined;
                  }),
                ),
                Effect.andThen(Effect.fail(inferError("Smart Turn inference timed out."))),
              ),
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

  return SmartTurnService.of({ prepare, detectEndOfTurn, release });
});

export const makeLayer = (options?: SmartTurnServiceOptions) =>
  Layer.effect(SmartTurnService, makeWithOptions(options));
