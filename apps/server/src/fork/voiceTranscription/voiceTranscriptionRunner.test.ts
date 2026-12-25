import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { NO_VOICE_DETECTED_TRANSCRIPT } from "@t3tools/shared/fork/voiceTranscription";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { LaunchHookNoAvailableAccountError } from "../launchHook/launchHook.ts";
import { antigravityInstanceId, voiceProvidersLayer } from "./testFixture.ts";
import {
  makeVoiceTranscriber,
  NonRetryableVoiceTranscriptionError,
  VOICE_TRANSCRIPTION_MAX_RETRIES,
  VOICE_TRANSCRIPTION_RETRY_DELAY,
} from "./voiceTranscriptionRunner.ts";

type VoiceTranscriptionInput = Parameters<NonNullable<ProviderInstance["transcribeVoice"]>>[0];

const layerConfig = ServerConfig.layerTest("/tmp", { prefix: "t3-voice-runner-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const recording = {
  audioBytes: encodeSpeechWav(new Float32Array(1_600).fill(0.1)),
  mimeType: "audio/wav",
  prompt: "Transcribe.",
  projectId: null,
  logContext: {},
};

it.effect("runs the saved model on its account and never a project's disabled account", () => {
  const secondInstanceId = ProviderInstanceId.make("antigravity-custom");
  const projectId = ProjectId.make("project-voice");
  const calls: Array<Pick<VoiceTranscriptionInput, "model" | "thoughtLevel">> = [];
  const accounts = [antigravityInstanceId, secondInstanceId].map((instanceId) => ({
    instanceId,
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini Neon",
        isCustom: false,
        supportsAudioInput: true,
        capabilities: null,
      },
    ],
    transcribeVoice: ({ model, thoughtLevel }: VoiceTranscriptionInput) => {
      calls.push({ model, thoughtLevel });
      return Effect.succeed(`from ${instanceId}`);
    },
  }));
  return Effect.gen(function* () {
    const { transcribeAudio } = yield* makeVoiceTranscriber;
    assert.deepStrictEqual(yield* transcribeAudio(recording), {
      status: "completed",
      transcript: "from antigravity-custom",
    });
    assert.deepStrictEqual(calls, [{ model: "gemini-4-neon", thoughtLevel: "low" }]);

    assert.strictEqual((yield* transcribeAudio({ ...recording, projectId })).status, "failed");
    assert.deepStrictEqual(
      yield* transcribeAudio({
        ...recording,
        audioBytes: encodeSpeechWav(new Float32Array(1_600)),
      }),
      { status: "completed", transcript: NO_VOICE_DETECTED_TRANSCRIPT },
    );
    assert.strictEqual(calls.length, 1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerConfig,
        voiceProvidersLayer(accounts, {
          voiceTranscriptionModelSelection: {
            instanceId: secondInstanceId,
            model: "gemini-4-neon-low",
          },
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: {
                [antigravityInstanceId]: { enabled: false },
                [secondInstanceId]: { enabled: false },
              },
            },
          },
        }),
      ),
    ),
  );
});

it.effect("retries transient failures 5 seconds apart and logs each cause", () =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const attempts = yield* Queue.unbounded<number>();
    let count = 0;
    let failure = (attempt: number): Error | undefined => new Error(`glitch-${attempt}`);
    const start = Effect.gen(function* () {
      logs.length = 0;
      count = 0;
      const { transcribeAudio } = yield* makeVoiceTranscriber;
      return yield* transcribeAudio(recording);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerConfig,
          Logger.layer([
            Logger.make(({ message }) => logs.push(NodeUtil.inspect(message, { depth: null }))),
          ]),
          voiceProvidersLayer([
            {
              transcribeVoice: () =>
                Effect.suspend(() => {
                  count += 1;
                  const cause = failure(count);
                  return Queue.offer(attempts, count).pipe(
                    Effect.andThen(
                      cause === undefined
                        ? Effect.succeed("Recovered on third attempt")
                        : Effect.fail(
                            new ProviderDriverError({
                              driver: ProviderDriverKind.make("antigravity"),
                              instanceId: antigravityInstanceId,
                              detail: "Temporary provider failure",
                              cause,
                            }),
                          ),
                    ),
                  );
                }),
            },
          ]),
        ),
      ),
    );
    const runThroughRetries = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(start);
      yield* Queue.take(attempts);
      for (let retry = 0; retry < VOICE_TRANSCRIPTION_MAX_RETRIES; retry += 1) {
        yield* TestClock.adjust(VOICE_TRANSCRIPTION_RETRY_DELAY);
        yield* Queue.take(attempts);
      }
      return yield* Fiber.join(fiber);
    });

    failure = (attempt) => (attempt < 3 ? new Error(`glitch-${attempt}`) : undefined);
    assert.deepStrictEqual(yield* runThroughRetries, {
      status: "completed",
      transcript: "Recovered on third attempt",
    });
    assert.isTrue(logs.some((entry) => entry.includes("glitch-1")));
    assert.isTrue(logs.some((entry) => entry.includes("glitch-2")));

    failure = (attempt) => new Error(`glitch-${attempt}`);
    assert.deepStrictEqual(yield* runThroughRetries, {
      status: "failed",
      error: "Temporary provider failure",
    });
    assert.isTrue(
      logs.some(
        (entry) => entry.includes("Voice transcription failed") && entry.includes("glitch-3"),
      ),
    );

    for (const cause of [
      new ProviderSetupError({
        instanceId: antigravityInstanceId,
        operation: "start",
        detail: "Sign in required.",
      }),
      new NonRetryableVoiceTranscriptionError(),
    ]) {
      failure = () => cause;
      assert.strictEqual((yield* start).status, "failed");
      assert.strictEqual(count, 1);
      assert.isFalse(logs.some((entry) => entry.includes("retrying")));
    }
  }),
);

it.effect("retries an interrupted attempt and waits only a short time for a free account", () =>
  Effect.gen(function* () {
    const attempts = yield* Queue.unbounded<void>();
    let next: ReturnType<NonNullable<ProviderInstance["transcribeVoice"]>> = Effect.interrupt;
    const noAccount = (retryAfterSeconds: number) =>
      Effect.fail(
        new ProviderDriverError({
          driver: ProviderDriverKind.make("antigravity"),
          instanceId: antigravityInstanceId,
          detail: "Could not acquire an Antigravity session.",
          cause: new LaunchHookNoAvailableAccountError({
            provider: "agy",
            retryAfterSeconds,
            detail: `No available agy account (retry after ${retryAfterSeconds}s).`,
          }),
        }),
      );
    const start = Effect.gen(function* () {
      const { transcribeAudio } = yield* makeVoiceTranscriber;
      return yield* transcribeAudio(recording);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerConfig,
          voiceProvidersLayer([
            {
              transcribeVoice: () =>
                Effect.suspend(() => Queue.offer(attempts, undefined).pipe(Effect.andThen(next))),
            },
          ]),
        ),
      ),
    );

    const fiber = yield* Effect.forkChild(start);
    yield* Queue.take(attempts);
    next = noAccount(30);
    yield* TestClock.adjust(VOICE_TRANSCRIPTION_RETRY_DELAY);
    yield* Queue.take(attempts);
    next = Effect.succeed("Recovered");
    yield* TestClock.adjust("29 seconds");
    assert.strictEqual(yield* Queue.size(attempts), 0);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(fiber), {
      status: "completed",
      transcript: "Recovered",
    });

    next = noAccount(600);
    assert.deepStrictEqual(yield* start, {
      status: "failed",
      error: "No available agy account (retry after 600s).",
    });
  }),
);
