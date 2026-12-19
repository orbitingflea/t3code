import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderSetupError,
  VoiceMessageError,
} from "@t3tools/contracts";
import { collectSessionConfigOptionValues } from "@t3tools/provider-acp/server/runtimeModel";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { AcpRequestError } from "effect-acp/errors";

import {
  antigravityThinkingConfig,
  applyAntigravityAcpModelSelection,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  antigravityRuntimeStateOf,
  readAntigravityRuntimeState,
  removeAntigravityRuntimeSessionFiles,
  type AntigravityRuntimeState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  LaunchHookSessionContext,
  acquireEphemeralLaunchHookSession,
  launchHookAntigravityRuntimeState,
} from "../launchHook/launchHook.ts";
import {
  getRegisteredAntigravityAudioRunner,
  type AntigravityAudioRunnerRegistration,
} from "./audioTranscriberRegistry.ts";
import { buildVoiceTranscriptionPrompt } from "./voiceContextBuilder.ts";

export const DEFAULT_VOICE_TRANSCRIPTION_MODEL = "gemini-helium";
export const DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL = "medium";

const TRANSCRIPTION_TIMEOUT_MS = 120_000;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 64_000;

const isVoiceMessageError = Schema.is(VoiceMessageError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));

export interface TranscribeAudioWithAntigravityInput {
  readonly audioPath: string;
  readonly mimeType: string;
  readonly contextText: string;
  readonly runner?: AntigravityAudioRunnerRegistration | undefined;
}

function resolveVoiceTranscriptionConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly model: string;
  readonly thoughtLevel: string;
} {
  const model = env.T3CODE_VOICE_TRANSCRIPTION_MODEL?.trim() || DEFAULT_VOICE_TRANSCRIPTION_MODEL;
  const thoughtLevel =
    env.T3CODE_VOICE_TRANSCRIPTION_THOUGHT_LEVEL?.trim() ||
    DEFAULT_VOICE_TRANSCRIPTION_THOUGHT_LEVEL;
  return { model, thoughtLevel };
}

export const transcribeAudioWithAntigravity = Effect.fn("VoiceMessage.transcribeWithAntigravity")(
  function* (input: TranscribeAudioWithAntigravityInput) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = input.runner ?? getRegisteredAntigravityAudioRunner();
    if (runner === undefined) {
      return yield* new VoiceMessageError({
        code: "unavailable",
        message: "No Antigravity provider runtime is available for voice transcription.",
      });
    }

    const { model, thoughtLevel } = resolveVoiceTranscriptionConfig(
      runner.environment ?? process.env,
    );

    const audioBytes = yield* fs.stream(input.audioPath, { bytesToRead: MAX_AUDIO_BYTES + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.tapError((cause) =>
        Effect.logDebug("Voice recording file read failed", { audioPath: input.audioPath, cause }),
      ),
      Effect.mapError(
        () =>
          new VoiceMessageError({
            code: "not_found",
            message: "Voice recording file is unavailable.",
          }),
      ),
    );
    if (audioBytes.length === 0 || audioBytes.length > MAX_AUDIO_BYTES) {
      return yield* new VoiceMessageError({
        code: "invalid_request",
        message: "Voice recording size is out of bounds.",
      });
    }

    const hasOnlyRuntimeDirectories = Effect.fn("VoiceMessage.hasOnlyRuntimeDirectories")(
      function* (cwd: string) {
        const root = yield* fs.realPath(cwd);
        const allowed = new Set([
          path.join(root, ".agents"),
          path.join(root, ".agents", "skills"),
          path.join(root, ".gemini"),
          path.join(root, ".gemini", "skills"),
        ]);
        const directories = [root];
        for (const directory of directories) {
          for (const name of yield* fs.readDirectory(directory)) {
            const entry = path.join(directory, name);
            if (
              !allowed.has(entry) ||
              (yield* fs.realPath(entry)) !== entry ||
              (yield* fs.stat(entry)).type !== "Directory"
            ) {
              return false;
            }
            directories.push(entry);
          }
        }
        return true;
      },
    );

    const scope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));

    const helper = Effect.gen(function* () {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-transcribe-" });
      const requestedModel =
        model === ANTIGRAVITY_DEFAULT_MODEL
          ? yield* runner.defaultModel ?? Effect.undefined
          : model;
      const launchHookSession = yield* acquireEphemeralLaunchHookSession({
        provider: "agy",
        cwd,
        env: runner.environment,
        model: requestedModel,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new VoiceMessageError({
              code: "unavailable",
              message: cause.message,
            }),
        ),
      );
      const effectiveState =
        launchHookSession !== undefined
          ? launchHookAntigravityRuntimeState(launchHookSession)
          : yield* antigravityRuntimeStateOf(runner);

      let sessionId: string | undefined;
      let boundRuntimeState: AntigravityRuntimeState | undefined =
        launchHookSession === undefined ? undefined : effectiveState;
      yield* Effect.addFinalizer(() =>
        removeAntigravityRuntimeSessionFiles({
          runtimeState:
            boundRuntimeState === undefined
              ? antigravityRuntimeStateOf(runner)
              : Effect.succeed(boundRuntimeState),
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      );

      const transcript = yield* Effect.gen(function* () {
        const runtime = yield* runner.makeRuntime(cwd);
        boundRuntimeState = readAntigravityRuntimeState(runtime) ?? boundRuntimeState;
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) =>
            event._tag === "EventStreamBarrier"
              ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkScoped,
        );

        const output = yield* Ref.make("");
        const rejected = yield* Deferred.make<never, VoiceMessageError>();
        const reject = (message: string) =>
          Deferred.fail(rejected, new VoiceMessageError({ code: "internal", message })).pipe(
            Effect.asVoid,
          );
        const rejectToolRequest = () =>
          reject("Voice transcription runtime attempted tool or user input.").pipe(
            Effect.andThen(
              Effect.fail(
                new AcpRequestError({
                  code: -32601,
                  errorMessage: "Tools and user input are disabled for voice transcription.",
                }),
              ),
            ),
          );

        yield* runtime.handleRequestPermission(() =>
          reject("Voice transcription requested a tool permission.").pipe(
            Effect.as({ outcome: { outcome: "cancelled" as const } }),
          ),
        );
        yield* runtime.handleElicitation(() =>
          reject("Voice transcription requested user input.").pipe(
            Effect.as({ action: "decline" as const }),
          ),
        );
        yield* runtime.handleReadTextFile(rejectToolRequest);
        yield* runtime.handleWriteTextFile(rejectToolRequest);
        yield* runtime.handleCreateTerminal(rejectToolRequest);
        yield* runtime.handleTerminalOutput(rejectToolRequest);
        yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
        yield* runtime.handleTerminalKill(rejectToolRequest);
        yield* runtime.handleTerminalRelease(rejectToolRequest);
        yield* runtime.handleUnknownExtRequest(rejectToolRequest);
        yield* runtime.handleSessionUpdate((notification) =>
          Effect.gen(function* () {
            const update = notification.update;
            if (
              update.sessionUpdate === "tool_call" ||
              update.sessionUpdate === "tool_call_update"
            ) {
              return yield* reject("Voice transcription attempted tool work.");
            }
            if (
              notification.sessionId !== sessionId ||
              update.sessionUpdate !== "agent_message_chunk" ||
              update.content.type !== "text"
            ) {
              return;
            }
            const chunk = update.content.text;
            const exceeded = yield* Ref.modify(output, (current) =>
              current.length + chunk.length > MAX_TRANSCRIPT_CHARS
                ? [true, current]
                : [false, current + chunk],
            );
            if (exceeded) {
              return yield* reject("Voice transcription output exceeded the character limit.");
            }
          }),
        );

        return yield* Effect.gen(function* () {
          const started = yield* runtime.start();
          sessionId = started.sessionId;
          if (!isNativeSessionId(sessionId)) {
            return yield* new VoiceMessageError({
              code: "internal",
              message: "Antigravity returned an invalid transcription session ID.",
            });
          }
          if (started.initializeResult.agentCapabilities?.promptCapabilities?.audio !== true) {
            return yield* new VoiceMessageError({
              code: "unavailable",
              message: "Antigravity runtime does not advertise audio input capability.",
            });
          }
          yield* runtime.setMode("default");
          yield* applyAntigravityAcpModelSelection({
            runtime,
            model,
            defaultModel: yield* runner.defaultModel ?? Effect.undefined,
            mapError: () =>
              new VoiceMessageError({
                code: "unavailable",
                message: `Could not select Antigravity model '${model}' for voice transcription.`,
              }),
          });

          const thinking = antigravityThinkingConfig(yield* runtime.getConfigOptions);
          if (
            thinking !== undefined &&
            thoughtLevel !== thinking.currentValue &&
            collectSessionConfigOptionValues(thinking).includes(thoughtLevel)
          ) {
            yield* runtime.setConfigOption(thinking.id, thoughtLevel).pipe(
              Effect.catchTags({
                AcpRequestError: (error) =>
                  error.code === -32602
                    ? Effect.logDebug("Antigravity rejected transcription thinking level", {
                        optionId: thinking.id,
                        value: thoughtLevel,
                      })
                    : Effect.fail(error),
              }),
            );
          }

          const promptResult = yield* runtime
            .prompt({
              prompt: [
                {
                  type: "text",
                  text: buildVoiceTranscriptionPrompt(input.contextText),
                },
                {
                  type: "audio",
                  data: audioBytes.toString("base64"),
                  mimeType: input.mimeType.split(";", 1)[0]?.trim().toLowerCase() || "audio/wav",
                },
              ],
            })
            .pipe(
              Effect.onInterrupt(() =>
                runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore),
              ),
            );
          if (yield* Deferred.isDone(rejected)) {
            return yield* Deferred.await(rejected);
          }
          if (promptResult.stopReason === "cancelled") {
            return yield* new VoiceMessageError({
              code: "internal",
              message: "Voice transcription was cancelled.",
            });
          }
          return (yield* Ref.get(output)).trim();
        }).pipe(Effect.raceFirst(Deferred.await(rejected)));
      }).pipe(
        launchHookSession === undefined
          ? (effect) => effect
          : Effect.provideService(LaunchHookSessionContext, launchHookSession),
        Effect.scoped,
      );

      if (!(yield* hasOnlyRuntimeDirectories(cwd))) {
        return yield* new VoiceMessageError({
          code: "internal",
          message: "Voice transcription wrote unexpected workspace files.",
        });
      }
      if (transcript.length === 0) {
        return yield* new VoiceMessageError({
          code: "internal",
          message: "Voice transcription returned empty output.",
        });
      }
      return transcript;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(TRANSCRIPTION_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new VoiceMessageError({
                code: "internal",
                message: "Voice transcription timed out.",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

    return yield* runner
      .withProcess(Scope.close(scope, Exit.void), helper)
      .pipe(Effect.provideService(Scope.Scope, scope));
  },
  (effect) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isVoiceMessageError(cause)
          ? cause
          : new VoiceMessageError({
              code: "internal",
              message: isProviderSetupError(cause)
                ? cause.detail
                : cause instanceof Error
                  ? cause.message
                  : "Voice transcription failed.",
            }),
      ),
      Effect.scoped,
    ),
);
