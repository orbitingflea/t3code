import { makeNativeToolGuard } from "../../fork/agyBashTrial/nativeToolGuard.ts";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
} from "@t3tools/contracts";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  bindAntigravityRuntimeState,
  makeAntigravityLiveStateResolver,
  readAntigravityRuntimeState,
  writeAntigravitySessionState,
  type AntigravityRuntimeState,
} from "../../fork/antigravityCliRuntime/antigravityCliRuntime.ts";
import { antigravityToolKeepsSessionAlive } from "../../fork/acpIdlePinning/antigravityDaemonPin.ts";
import { makeAntigravityForegroundIdleEarlyRelease } from "../../fork/antigravityForegroundIdle/antigravityForegroundIdle.ts";
import {
  antigravityAwaitedToolOutlivesPrompt,
  antigravityToolDaemonOutlivesPrompt,
} from "../../fork/antigravityForegroundIdle/toolClassification.ts";
import { readAntigravityPromptHistoryEpoch } from "../../fork/antigravityPromptHistory/antigravityPromptHistoryEpoch.ts";
import {
  LaunchHookSessionContext,
  type LaunchHookPreparedSession,
} from "../../fork/launchHook/launchHook.ts";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

const AntigravityProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterRuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly profileMcpLogFile?: string;
  readonly bashTrialMarker?: string | undefined;
};

export interface AntigravityAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterFlavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  /** Where the running runtime keeps its state; the managed profile when absent. */
  readonly runtimeState?: Effect.Effect<AntigravityRuntimeState>;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterFlavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

interface AntigravityFlavorServices {
  readonly bashTrial?: Effect.Success<ReturnType<typeof makeNativeToolGuard>>;
  readonly digest?: Digest.Digest["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly activeLaunchHookByThreadId?: ReadonlyMap<string, LaunchHookPreparedSession>;
}

export function makeAntigravityAcpAdapterFlavor(
<<<<<<< origin/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const resolveLiveState = makeAntigravityLiveStateResolver(options);
  const persistedSessionStates = new Set<string>();
=======
  options: AntigravityAdapterOptions & AntigravityFlavorServices,
): AcpAdapterFlavor {
>>>>>>> upstream/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts
  const { profileDirectory } = options;
  const antigravityClientFileRoots = (cwd: string | null, extraRoots: ReadonlyArray<string>) => [
    ...(cwd === null ? [] : [cwd]),
    ...extraRoots,
    options.host.paths.attachmentsDir,
  ];
  const makeRuntime = Effect.fn("AntigravityAdapter.makeRuntime")(
    function* (input: AcpAdapterRuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const threadId = yield* AgentScopeThreadId;
      const launchHookSession =
        (yield* LaunchHookSessionContext) ??
        (threadId === undefined ? undefined : options.activeLaunchHookByThreadId?.get(threadId));
      const profileMcpLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-t3-${yield* options.random.uuidV4()}.log`,
            );
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
<<<<<<< origin/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts
          options
            .makeRuntime({
              ...input,
              bashTrialMarker: options.bashTrial?.forRuntime(input),
              ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
              clientFileReads: true,
              sessionSystemPromptAppend: PULL_REQUEST_LINKING_INSTRUCTIONS,
            })
            .pipe(Effect.provideService(LaunchHookSessionContext, launchHookSession)),
=======
          options.makeRuntime({
            ...input,
            ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend: PULL_REQUEST_LINKING_INSTRUCTIONS,
            eagerMcpServers: ["t3-code"],
          }),
>>>>>>> upstream/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      const wrapped = {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (served === undefined || projectUpdate === undefined) return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapter.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (
            !profileMcpChecked &&
            profileDirectory !== undefined &&
            profileMcpLogFile !== undefined
          ) {
            const stopped = yield* Deferred.make<void>();
            stopProfileMcpWait = stopped;
            const ready = yield* waitForAntigravityProfileMcpServers(
              profileDirectory,
              profileMcpLogFile,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              Effect.provideService(Path.Path, options.path),
              Effect.as(true),
              Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
              Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
            );
            if (!ready) {
              // Stop came before the prompt reached agy, so its cancel had nothing to target.
              if (promptOptions?.dispatched) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              return { stopReason: "cancelled" as const };
            }
            profileMcpChecked = true;
          }
          reads.reset();
          return yield* runtime.prompt(payload, promptOptions);
        }),
        cancel: Effect.suspend(() =>
          stopProfileMcpWait === undefined
            ? Effect.void
            : Deferred.succeed(stopProfileMcpWait, undefined),
        ).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            const update = plans(reads.repair(notification));
            return update === undefined ? Effect.void : updates.withPermit(handler(update));
          });
        },
        ...(launchHookSession === undefined
          ? {}
          : {
              setModel: (model: string) =>
                runtime
                  .setConfigOption("model", model, { resendCurrentValue: true })
                  .pipe(Effect.asVoid),
            }),
        start: () =>
          runtime.start().pipe(
            Effect.tap(
              (started) =>
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void,
            ),
          ),
      } satisfies typeof runtime;
      const boundState = readAntigravityRuntimeState(runtime);
      return boundState === undefined ? wrapped : bindAntigravityRuntimeState(wrapped, boundState);
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilities,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Antigravity freezes its toolbox per turn, so optional T3 tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    resumeMethod: "resume",
    preferResumeSession: true,
    // agy auto-resumes interrupted sessions during startup before session/resume attaches T3 MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityAwaitedToolOutlivesPrompt,
    toolDaemonOutlivesPrompt: antigravityToolDaemonOutlivesPrompt,
    toolKeepsSessionAlive: antigravityToolKeepsSessionAlive,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapter.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd, extraRoots) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          cwd,
          allowedRoots: antigravityClientFileRoots(cwd, extraRoots),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    ...(resolveLiveState === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
<<<<<<< origin/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts
          onTurnRuntimeReady: ({ sessionId, runtime }) =>
            options.digest === undefined
              ? Effect.void
              : resolveLiveState(runtime).pipe(
                  Effect.flatMap((state) => {
                    const key = `${sessionId}\0${state.root}\0${state.appFolder}`;
                    if (persistedSessionStates.has(key)) return Effect.void;
                    return writeAntigravitySessionState({
                      stateDir: options.host.paths.stateDir,
                      sessionId,
                      state,
                    }).pipe(
                      Effect.provideService(Digest.Digest, options.digest!),
                      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                      Effect.provideService(Path.Path, options.path),
                      Effect.tap(() => Effect.sync(() => persistedSessionStates.add(key))),
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: ANTIGRAVITY_PROVIDER,
                            detail: "Could not persist the Antigravity session state location.",
                            cause,
                          }),
                      ),
                    );
                  }),
                ),
          watchPromptOutcome: (sessionId, turnStart, runtime) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) => watchAntigravityPromptOutcome(state, sessionId, turnStart)),
            ),
          readPromptHistoryEpoch: (sessionId, mode, runtime) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) => readAntigravityPromptHistoryEpoch(state, sessionId, mode)),
            ),
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds, childSessionIds, runtime }) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) =>
                readAntigravityChildrenAtWork({
                  state,
                  rootSessionId: sessionId,
                  toolCallIds: nativeTaskIds,
                  ...(childSessionIds === undefined ? {} : { childSessionIds }),
                }),
              ),
            ),
=======
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId, turnStart),
          subagentsOutlivingPrompt: ({
            sessionId,
            nativeTaskIds,
            childSessionIds,
            parkedChildrenOnly,
            parkedTaskIds,
          }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
              ...(childSessionIds === undefined ? {} : { childSessionIds }),
              ...(parkedChildrenOnly === undefined ? {} : { parkedChildrenOnly }),
              ...(parkedTaskIds === undefined ? {} : { parkedTaskIds }),
            }),
>>>>>>> upstream/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            profileDirectory === undefined
              ? Effect.succeed([])
              : readAntigravityDetachedChildrenAtWork({
                  profileDirectory,
                  rootSessionId: sessionId,
                }),
          readSubagentTranscript: ({
            sessionId,
            nativeTaskId,
            childSessionId,
            launch,
            siblings,
            finalize,
            runtime,
          }) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) =>
                readAntigravitySubagentTranscript({
                  state,
                  rootSessionId: sessionId,
                  nativeTaskId,
                  childSessionId,
                  launch,
                  siblings,
                  finalize,
                }),
              ),
            ),
          hasPendingReply: (sessionId, runtime) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) =>
                readAntigravityPendingReply({
                  state,
                  sessionId,
                }),
              ),
            ),
          readPromptBackgroundActivity: (sessionId, agentStartedAt, runtime) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) =>
                readAntigravityPromptBackgroundActivity({
                  state,
                  rootSessionId: sessionId,
                  agentStartedAt,
                }),
              ),
            ),
          executedModel: (sessionId, runtime) =>
            resolveLiveState(runtime).pipe(
              Effect.flatMap((state) => readAntigravityExecutedModel({ state, sessionId })),
            ),
          foregroundIdleEarlyRelease: makeAntigravityForegroundIdleEarlyRelease({
            resolveLiveState,
          }),
        }),
  };
}

export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (
  options: AntigravityAdapterOptions,
) {
  const activeLaunchHookByThreadId = new Map<string, LaunchHookPreparedSession>();
  const services: AntigravityFlavorServices = {
    bashTrial: yield* makeNativeToolGuard(options.instanceId),
    digest: yield* Digest.Digest,
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    activeLaunchHookByThreadId,
  };
<<<<<<< origin/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts
  const adapter = yield* makeAcpAdapterV2({
=======
  return yield* makeAcpAdapter({
>>>>>>> upstream/main:apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
  return {
    ...adapter,
    openSession: Effect.fn("AntigravityAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const launchHookSession = yield* LaunchHookSessionContext;
      if (launchHookSession !== undefined) {
        const key = String(input.threadId);
        activeLaunchHookByThreadId.set(key, launchHookSession);
        yield* Scope.addFinalizer(
          yield* Effect.scope,
          Effect.sync(() => {
            if (activeLaunchHookByThreadId.get(key) === launchHookSession) {
              activeLaunchHookByThreadId.delete(key);
            }
          }),
        );
      }
      return yield* (
        services.bashTrial?.open(input, adapter.openSession) ?? adapter.openSession(input)
      );
    }),
  };
});
