import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { collectSessionConfigOptionValues } from "@t3tools/provider-acp/server/runtimeModel";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { normalizeVoiceTranscriptText } from "@t3tools/shared/fork/voiceTranscription";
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
import { type AcpError, AcpRequestError } from "effect-acp/errors";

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
import { NonRetryableVoiceTranscriptionError } from "./voiceTranscriptionRunner.ts";

const TRANSCRIPTION_TIMEOUT_MS = 90_000;
const MAX_OUTPUT_CHARS = 64_000;
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const isProviderDriverError = Schema.is(ProviderDriverError);

type AntigravityVoiceRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setModel"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityVoiceRuntimeOptions {
  readonly instanceId: ProviderInstanceId;
  readonly profileDirectory: string;
  readonly runtimeState?: Effect.Effect<AntigravityRuntimeState>;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly makeRuntime: (
    cwd: string,
  ) => Effect.Effect<AntigravityVoiceRuntime, AcpError | ProviderSetupError, Scope.Scope>;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

export const makeAntigravityVoiceTranscriber = Effect.fn("makeAntigravityVoiceTranscriber")(
  function* (
    options: AntigravityVoiceRuntimeOptions,
  ): Effect.fn.Return<
    NonNullable<ProviderInstance["transcribeVoice"]>,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driverError = (detail: string, cause?: unknown) =>
      new ProviderDriverError({
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: options.instanceId,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    return Effect.fn("antigravityVoiceTranscriber.run")(function* (input) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const processScope = yield* Scope.make();
          yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));

          const runSession = Effect.gen(function* () {
            const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-voice-transcribe-" });
            const launchHookSession = yield* acquireEphemeralLaunchHookSession({
              provider: "agy",
              cwd,
              env: options.environment,
              model: input.model,
            }).pipe(
              Effect.mapError((cause) =>
                driverError(
                  "Could not acquire an Antigravity session for voice transcription.",
                  cause,
                ),
              ),
            );
            let sessionId: string | undefined;
            let boundRuntimeState: AntigravityRuntimeState | undefined =
              launchHookSession === undefined
                ? undefined
                : launchHookAntigravityRuntimeState(launchHookSession);
            yield* Effect.addFinalizer(() =>
              removeAntigravityRuntimeSessionFiles({
                runtimeState:
                  boundRuntimeState === undefined
                    ? antigravityRuntimeStateOf(options)
                    : Effect.succeed(boundRuntimeState),
                sessionId,
                cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            );

            return yield* Effect.gen(function* () {
              const runtime = yield* options.makeRuntime(cwd);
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
              const rejected = yield* Deferred.make<never, ProviderDriverError>();
              const reject = (
                detail: string,
                reason: NonRetryableVoiceTranscriptionError["reason"] = "disallowed-interaction",
              ) =>
                Deferred.fail(
                  rejected,
                  driverError(detail, new NonRetryableVoiceTranscriptionError({ reason })),
                ).pipe(Effect.asVoid);
              const rejectToolRequest = () =>
                reject("Voice transcription requested a tool or user input.").pipe(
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
                    current.length + chunk.length > MAX_OUTPUT_CHARS
                      ? [true, current]
                      : [false, current + chunk],
                  );
                  if (exceeded) {
                    return yield* reject(
                      "Voice transcription exceeded the output limit.",
                      "output-limit",
                    );
                  }
                }),
              );

              return yield* Effect.gen(function* () {
                const started = yield* runtime.start();
                sessionId = started.sessionId;
                if (!isNativeSessionId(sessionId)) {
                  return yield* driverError(
                    "Antigravity returned an invalid transcription session ID.",
                  );
                }
                yield* runtime.setMode("default");
                yield* applyAntigravityAcpModelSelection({
                  runtime,
                  model: input.model,
                  mapError: (cause) =>
                    driverError(
                      `Could not select Antigravity model '${input.model}' for voice transcription.`,
                      cause,
                    ),
                });
                const thinking = antigravityThinkingConfig(yield* runtime.getConfigOptions);
                if (
                  thinking !== undefined &&
                  input.thoughtLevel !== thinking.currentValue &&
                  collectSessionConfigOptionValues(thinking).includes(input.thoughtLevel)
                ) {
                  yield* runtime.setConfigOption(thinking.id, input.thoughtLevel).pipe(
                    Effect.catchTags({
                      AcpRequestError: (error) =>
                        error.code === -32602
                          ? Effect.logDebug(
                              "Antigravity rejected voice transcription thought level",
                              {
                                optionId: thinking.id,
                                value: input.thoughtLevel,
                              },
                            )
                          : Effect.fail(error),
                    }),
                  );
                }

                const result = yield* runtime
                  .prompt({
                    prompt: [
                      { type: "text", text: input.prompt },
                      {
                        type: "audio",
                        data: Buffer.from(input.audioBytes).toString("base64"),
                        mimeType: input.mimeType,
                      },
                    ],
                  })
                  .pipe(
                    Effect.onInterrupt(() =>
                      runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore),
                    ),
                  );
                if (result.stopReason !== "end_turn") {
                  return yield* driverError(
                    `Voice transcription did not complete (${result.stopReason}).`,
                  );
                }
                const transcript = normalizeVoiceTranscriptText(yield* Ref.get(output));
                if (transcript.length === 0) {
                  return yield* driverError("Voice transcription returned empty output.");
                }
                return transcript;
              }).pipe(Effect.raceFirst(Deferred.await(rejected)));
            }).pipe(
              launchHookSession === undefined
                ? (effect) => effect
                : Effect.provideService(LaunchHookSessionContext, launchHookSession),
              Effect.scoped,
            );
          });

          return yield* options.withProcess(Scope.close(processScope, Exit.void), runSession).pipe(
            Effect.provideService(Scope.Scope, processScope),
            Effect.timeoutOption(TRANSCRIPTION_TIMEOUT_MS),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(driverError("Voice transcription timed out.")),
                onSome: Effect.succeed,
              }),
            ),
            Effect.mapError((cause) =>
              isProviderDriverError(cause)
                ? cause
                : driverError("Voice transcription failed.", cause),
            ),
          );
        }),
      );
    });
  },
);
