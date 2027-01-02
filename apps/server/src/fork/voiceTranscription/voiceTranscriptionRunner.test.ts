import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { NO_VOICE_DETECTED_TRANSCRIPT } from "@t3tools/shared/fork/voiceTranscription";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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
const m4aBytes = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
]);
const m4aRecording = {
  ...recording,
  audioBytes: m4aBytes,
  mimeType: "audio/mp4",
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

it.effect("skips silent M4A recordings and sends audible or undecodable ones", () => {
  const sent: Array<Pick<VoiceTranscriptionInput, "audioBytes" | "mimeType">> = [];
  let ffmpegPath: string | undefined = "/usr/bin/ffmpeg";
  let decoded: { readonly code: number; readonly pcm: Uint8Array } = {
    code: 0,
    pcm: new Uint8Array(new Int16Array(1_600).buffer),
  };
  let spawnCount = 0;

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        spawnCount += 1;
        if (command._tag !== "StandardCommand") {
          return assert.fail(`expected StandardCommand, got ${command._tag}`);
        }
        assert.strictEqual(command.command, "/usr/bin/ffmpeg");
        const inputPath = command.args[command.args.indexOf("-i") + 1];
        if (typeof inputPath !== "string") {
          return assert.fail("expected ffmpeg -i input path");
        }
        assert.deepStrictEqual(yield* fs.readFile(inputPath), m4aBytes);
        const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(decoded.code));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: decoded.pcm.byteLength > 0 ? Stream.make(decoded.pcm) : Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    const { transcribeAudio } = yield* makeVoiceTranscriber.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const run = (input: typeof m4aRecording) =>
      transcribeAudio(input).pipe(
        Effect.provideService(SpawnExecutableResolution, async () => ffmpegPath),
      );

    assert.deepStrictEqual(yield* run(m4aRecording), {
      status: "completed",
      transcript: NO_VOICE_DETECTED_TRANSCRIPT,
    });
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(spawnCount, 1);

    decoded = { code: 0, pcm: new Uint8Array(new Int16Array(1_600).fill(1_200).buffer) };
    assert.deepStrictEqual(yield* run(m4aRecording), {
      status: "completed",
      transcript: "Spoken",
    });
    assert.deepStrictEqual(sent, [{ audioBytes: m4aBytes, mimeType: "audio/mp4" }]);
    assert.strictEqual(spawnCount, 2);

    decoded = { code: 1, pcm: new Uint8Array(0) };
    assert.deepStrictEqual(yield* run(m4aRecording), {
      status: "completed",
      transcript: "Spoken",
    });
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(spawnCount, 3);

    ffmpegPath = undefined;
    assert.deepStrictEqual(yield* run(m4aRecording), {
      status: "completed",
      transcript: "Spoken",
    });
    assert.strictEqual(sent.length, 3);
    assert.strictEqual(spawnCount, 3);

    assert.deepStrictEqual(yield* run(recording), {
      status: "completed",
      transcript: "Spoken",
    });
    assert.strictEqual(sent.at(-1)?.mimeType, "audio/wav");
    assert.strictEqual(spawnCount, 3);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerConfig,
        voiceProvidersLayer([
          {
            transcribeVoice: ({ audioBytes, mimeType }) => {
              sent.push({ audioBytes, mimeType });
              return Effect.succeed("Spoken");
            },
          },
        ]),
      ),
    ),
  );
});

it.effect("places selections by phrase times, and asks plainly when the reply has none", () => {
  const prompts: Array<string> = [];
  let wanted = true;
  const replies: ReadonlyArray<() => string> = [
    () => '```json\n[[0, "把这个函数"], [1.0, "改成那个 name"], [1.5, "please"]]\n```',
    () => "No times here",
    () => "one two three four",
    () => "one two three four",
    () => {
      wanted = false;
      return "Still no times here";
    },
    () => "Should not be requested",
  ];
  const account = {
    instanceId: antigravityInstanceId,
    transcribeVoice: ({ prompt }: VoiceTranscriptionInput) => {
      prompts.push(prompt);
      return Effect.succeed(replies[prompts.length - 1]!());
    },
  };
  const selected = {
    ...recording,
    audioBytes: encodeSpeechWav(new Float32Array(32_000).fill(0.1)),
    selections: { timesMs: [-500, 1_000, 1_999], timedPrompt: "With times." },
  };
  return Effect.gen(function* () {
    const { transcribeAudio } = yield* makeVoiceTranscriber;
    assert.deepStrictEqual(yield* transcribeAudio(selected), {
      status: "completed",
      transcript: "把这个函数改成那个 name please",
      selectionOffsets: [0, 5, 21],
    });
    assert.deepStrictEqual(yield* transcribeAudio(selected), {
      status: "completed",
      transcript: "one two three four",
      selectionOffsets: [0, 9, 18],
    });
    // Nothing falls inside the recording, so the model is not asked for times.
    assert.deepStrictEqual(
      yield* transcribeAudio({
        ...selected,
        selections: { ...selected.selections, timesMs: [-500, 2_000] },
      }),
      { status: "completed", transcript: "one two three four", selectionOffsets: [0, 18] },
    );
    assert.strictEqual(
      (yield* transcribeAudio({
        ...selected,
        isWanted: Effect.sync(() => wanted),
      })).status,
      "failed",
    );
    assert.deepStrictEqual(prompts, [
      "With times.",
      "With times.",
      "Transcribe.",
      "Transcribe.",
      "With times.",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(layerConfig, voiceProvidersLayer([account]))));
});
