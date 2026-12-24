import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  MessageId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeTurnInput as makeBaseTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";

type ForegroundIdleFlavor = NonNullable<AcpAdapterFlavor["foregroundIdleEarlyRelease"]>;
type AcpForegroundIdleDiskProbeResult = Effect.Success<
  ReturnType<ForegroundIdleFlavor["probeDiskSandwich"]>
>;
type AcpForegroundIdleOutcomeResult = Effect.Success<
  ReturnType<ForegroundIdleFlavor["readOutcome"]>
>;
type AcpForegroundIdleSummary = NonNullable<
  Effect.Success<ReturnType<ForegroundIdleFlavor["readConversationSummary"]>>
>;
type AcpForegroundIdleCompactionCheckpointResult = Effect.Success<
  ReturnType<ForegroundIdleFlavor["readCompactionCheckpoint"]>
>;
const ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX = "antigravity-open-prompt:";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const DRIVER = ProviderDriverKind.make("antigravity");

const defaultPolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
};

const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("agy-test"),
  model: "gemini-test",
} as const;

interface PromptHandle {
  readonly payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">;
  readonly response: Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly released: Deferred.Deferred<void> | undefined;
}

function makeHarness(options?: {
  readonly sessionId?: string;
  readonly probeDiskSandwich?: (input: {
    readonly sessionId: string;
    readonly turnKind: "user" | "rwake";
    readonly compaction?: boolean | undefined;
    readonly expectedUserInputs?: number | undefined;
    readonly slotIdleIdx?: number | undefined;
    readonly preSupersededIdx?: number | undefined;
  }) => Effect.Effect<AcpForegroundIdleDiskProbeResult>;
  readonly readOutcome?: (input: {
    readonly sessionId: string;
    readonly idleIdx: number;
    readonly stopReason: EffectAcpSchema.StopReason;
    readonly retired?: boolean | undefined;
  }) => Effect.Effect<AcpForegroundIdleOutcomeResult>;
  readonly readB1Outcome?: (input: {
    readonly sessionId: string;
    readonly preSupersededIdx: number;
  }) => Effect.Effect<AcpForegroundIdleOutcomeResult>;
  readonly readConversationSummary?: (
    sessionId: string,
  ) => Effect.Effect<AcpForegroundIdleSummary | undefined>;
  readonly readCompactionCheckpoint?: (input: {
    readonly sessionId: string;
    readonly expectedUserInputs: number;
    readonly preSupersededIdx?: number | undefined;
  }) => Effect.Effect<AcpForegroundIdleCompactionCheckpointResult>;
  readonly countUserInputs?: (sessionId: string) => Effect.Effect<number | undefined>;
  readonly containAfterClose?: () => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onCancel?: () => Effect.Effect<void>;
  readonly onResumeSession?: (sessionId: string) => Effect.Effect<void>;
  readonly onTurnRuntimeReady?: () => Effect.Effect<
    void,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly supportsCompaction?: boolean;
}) {
  const sessionId = options?.sessionId ?? "sess-1";
  const prompts: Array<PromptHandle> = [];
  const promptWaiters: Array<Deferred.Deferred<PromptHandle>> = [];
  const continuations: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const eventsLog: Array<ProviderAdapter.ProviderAdapterEvent> = [];
  let updateHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
    | undefined;
  let permissionHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleRequestPermission"]>[0]
    | undefined;
  let runtimeSpawnCount = 0;
  let cancelCount = 0;
  let resumeSessionCount = 0;
  let closeSessionCount = 0;
  let containCount = 0;

  const initializeResult: EffectAcpSchema.InitializeResponse = {
    protocolVersion: 1,
    agentInfo: { name: "agy", version: "1.5.24" },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {}, close: {} },
      promptCapabilities: { image: true },
    },
  };
  const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-test",
      options: [{ value: "gemini-test", name: "Gemini Test" }],
    },
  ];
  const makeStart = (sid: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId: sid,
    modelConfigId: "model",
    initializeResult,
    sessionSetupResult: { sessionId: sid, configOptions },
  });

  const makeRuntime = (): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
    runtimeSpawnCount += 1;
    const currentSid = runtimeSpawnCount === 1 ? sessionId : `${sessionId}-r${runtimeSpawnCount}`;
    return {
      handleRequestPermission: (handler) =>
        Effect.sync(() => {
          permissionHandler = handler;
        }),
      handleElicitation: () => Effect.void,
      handleMcpConnect: () => Effect.void,
      handleMcpMessage: () => Effect.void,
      handleMcpDisconnect: () => Effect.void,
      handleMcpNotification: () => Effect.void,
      handleReadTextFile: () => Effect.void,
      handleWriteTextFile: () => Effect.void,
      handleCreateTerminal: () => Effect.void,
      handleTerminalOutput: () => Effect.void,
      handleTerminalWaitForExit: () => Effect.void,
      handleTerminalKill: () => Effect.void,
      handleTerminalRelease: () => Effect.void,
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          updateHandler = handler;
        }),
      handleElicitationComplete: () => Effect.void,
      handleUnknownExtRequest: () => Effect.void,
      handleUnknownExtNotification: () => Effect.void,
      handleExtRequest: () => Effect.void,
      handleExtNotification: () => Effect.void,
      initialize: () => Effect.succeed(initializeResult),
      newSession: () => Effect.succeed(makeStart(currentSid)),
      start: () => Effect.succeed(makeStart(currentSid)),
      getEvents: () => Stream.empty,
      drainEvents: Effect.void,
      getModeState: Effect.undefined,
      getConfigOptions: Effect.succeed(configOptions),
      configOptionChanges: Stream.empty,
      loadSession: (sid) => Effect.succeed(makeStart(sid)),
      resumeSession: (sid) =>
        Effect.gen(function* () {
          resumeSessionCount += 1;
          if (options?.onResumeSession !== undefined) yield* options.onResumeSession(sid);
          return makeStart(sid);
        }),
      forkSession: () => Effect.succeed(makeStart(`${currentSid}-fork`)),
      listSessions: () => Effect.succeed({ sessions: [] }),
      closeSession: () =>
        Effect.sync(() => {
          closeSessionCount += 1;
          return {};
        }),
      deleteSession: () => Effect.succeed({}),
      listProviders: Effect.succeed({ providers: [] }),
      setProvider: () => Effect.succeed({}),
      disableProvider: () => Effect.succeed({}),
      logout: Effect.succeed({}),
      prompt: (payload, promptOptions) =>
        Effect.gen(function* () {
          const response = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const handle: PromptHandle = { payload, response, released: promptOptions?.released };
          const idx = prompts.length;
          prompts.push(handle);
          const waiter = promptWaiters[idx];
          if (waiter !== undefined) {
            yield* Deferred.succeed(waiter, handle).pipe(Effect.ignore);
          }
          if (promptOptions?.dispatched !== undefined) {
            yield* Deferred.succeed(promptOptions.dispatched, undefined);
          }
          return yield* Deferred.await(response);
        }),
      cancel: Effect.gen(function* () {
        cancelCount += 1;
        if (options?.onCancel !== undefined) yield* options.onCancel();
      }),
      containAfterClose: Effect.gen(function* () {
        containCount += 1;
        if (options?.containAfterClose !== undefined) {
          yield* options.containAfterClose();
        }
      }),
      setMode: () => Effect.succeed({}),
      setSessionModel: () => Effect.succeed({}),
      setConfigOption: () => Effect.succeed({ configOptions }),
      setModel: () => Effect.void,
      request: () => Effect.succeed({}),
      notify: () => Effect.void,
    };
  };

  const flavor: AcpAdapterFlavor = {
    driver: DRIVER,
    runtimeHarness: "Antigravity",
    capabilities: {
      ...AcpProviderCapabilities,
      tools: { ...AcpProviderCapabilities.tools, supportsBackgroundWait: true },
      subagents: { ...AcpProviderCapabilities.subagents, supportsSubagents: true },
    },
    makeRuntime: () => Effect.succeed(makeRuntime()),
    resumeMethod: "resume",
    subagentsIdleOnTurnCompletion: true,
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    preserveRuntimeOnSettledInterrupt: true,
    promptInactivityTimeout: "15 minutes",
    steersWithPrompt: () => true,
    toolOutlivesPrompt: (tool: AcpToolCallState) => {
      const input = tool.data.rawInput;
      const isDaemon = Predicate.isObject(input) && input.IsDaemon === true;
      if (tool.title === "Run run_workflow") return true;
      if (tool.title === "Run schedule") return !isDaemon;
      return tool.kind === "execute" && !isDaemon;
    },
    toolDaemonOutlivesPrompt: (tool: AcpToolCallState) => {
      const input = tool.data.rawInput;
      return (
        Predicate.isObject(input) &&
        input.IsDaemon === true &&
        (tool.kind === "execute" || tool.title === "Run schedule")
      );
    },
    extractSubagentUpdate: (tool: AcpToolCallState) => {
      if (tool.title !== "Run invoke_subagent") return undefined;
      return {
        nativeTaskId: tool.toolCallId,
        prompt: "child prompt",
        title: "Worker",
        model: null,
        status:
          tool.status === "failed" ? "failed" : tool.status === "pending" ? "pending" : "running",
        childSessionId: null,
        result: null,
      };
    },
    ...(options?.supportsCompaction === true ? { compactViaAdvertisedCommand: true } : {}),
    ...(options?.onTurnRuntimeReady === undefined
      ? {}
      : { onTurnRuntimeReady: () => options.onTurnRuntimeReady!() }),
    foregroundIdleEarlyRelease: {
      supported: () => true,
      countUserInputs: (sid) => options?.countUserInputs?.(sid) ?? Effect.succeed(0),
      probeDiskSandwich: (input) =>
        options?.probeDiskSandwich?.(input) ?? Effect.succeed({ kind: "ready", idleIdx: 3 }),
      readOutcome: (input) => options?.readOutcome?.(input) ?? Effect.succeed({ kind: "clean" }),
      readB1Outcome: (input) =>
        options?.readB1Outcome?.(input) ?? Effect.succeed({ kind: "clean" }),
      readConversationSummary: (sid) => options?.readConversationSummary?.(sid) ?? Effect.undefined,
      readCompactionCheckpoint: (input) =>
        options?.readCompactionCheckpoint?.(input) ?? Effect.succeed({ kind: "missing" }),
    },
  };

  const emitUpdate = (update: EffectAcpSchema.SessionUpdate, sid = sessionId) =>
    updateHandler === undefined
      ? Effect.die("session update handler not registered")
      : updateHandler({ sessionId: sid, update }).pipe(Effect.asVoid, Effect.orDie);

  const open = (initialNativeThreadId?: string) =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const adapter = yield* makeAcpAdapter({
        instanceId: ProviderInstanceId.make("agy-test"),
        flavor,
        selfInvocation,
        continuationRequests: {
          offer: (req) =>
            Effect.sync(() => {
              continuations.push(req);
            }),
        },
      });
      const session = yield* adapter.openSession({
        threadId: ThreadId.make("thread-1"),
        providerSessionId: ProviderSessionId.make("psess-1"),
        modelSelection: defaultModelSelection,
        runtimePolicy: defaultPolicy,
        ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
      });
      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      yield* session.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            eventsLog.push(event);
          }).pipe(Effect.andThen(Queue.offer(eventQueue, event)), Effect.asVoid),
        ),
        Effect.forkScoped,
      );
      const thread = yield* session.ensureThread({
        threadId: ThreadId.make("thread-1"),
        modelSelection: defaultModelSelection,
        runtimePolicy: defaultPolicy,
      });
      if (options?.supportsCompaction === true) {
        yield* emitUpdate({
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact" }],
        });
      }
      return { session, thread, eventQueue };
    });

  const awaitPrompt = (index: number) =>
    Effect.gen(function* () {
      const existing = prompts[index];
      if (existing !== undefined) return existing;
      let waiter = promptWaiters[index];
      if (waiter === undefined) {
        waiter = yield* Deferred.make<PromptHandle>();
        promptWaiters[index] = waiter;
      }
      return yield* Deferred.await(waiter);
    });

  const makeTurnInput = (
    thread: OrchestrationV2ProviderThread,
    ordinal: number,
    text: string,
    opts?: { readonly continuation?: boolean },
  ): ProviderAdapter.ProviderAdapterTurnInput =>
    makeBaseTurnInput({
      threadId: ThreadId.make("thread-1"),
      providerThread: thread,
      instanceId: ProviderInstanceId.make("agy-test"),
      modelSelection: defaultModelSelection,
      runtimePolicy: defaultPolicy,
      now: DateTime.makeUnsafe(0),
      ordinal,
      messageText: text,
      ...(opts?.continuation === true
        ? { messageCreatedBy: "agent" as const, messageCreationSource: "provider" as const }
        : { messageCreatedBy: "user" as const, messageCreationSource: "web" as const }),
    });

  const takeTerminal = (eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(eventQueue);
        if (event.type === "turn.terminal") return event;
      }
    });

  const takeTurnStarted = (
    eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
    ordinal: number,
  ) =>
    Effect.gen(function* () {
      const existing = eventsLog.findLast(
        (
          e,
        ): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_turn.updated" }> =>
          e.type === "provider_turn.updated" &&
          e.providerTurn.ordinal === ordinal &&
          e.providerTurn.status === "running",
      );
      if (existing !== undefined) return existing;
      while (true) {
        const event = yield* Queue.take(eventQueue);
        if (
          event.type === "provider_turn.updated" &&
          event.providerTurn.ordinal === ordinal &&
          event.providerTurn.status === "running"
        ) {
          return event;
        }
      }
    });

  return {
    prompts,
    awaitPrompt,
    continuations,
    eventsLog,
    emitUpdate,
    getPermissionHandler: () => permissionHandler,
    getCounts: () => ({
      runtimeSpawnCount,
      cancelCount,
      resumeSessionCount,
      closeSessionCount,
      containCount,
    }),
    open,
    makeTurnInput,
    takeTerminal,
    takeTurnStarted,
  };
}

describe("ACP foreground-idle early release (PR 2)", () => {
  it.effect(
    "releases P1 early on identical-token chunk (replyOpen=true), pins idle/ensureThread, runs P2 via Fence, and supports text-only P2 re-release",
    () =>
      Effect.gen(function* () {
        let probeCalls = 0;
        let uiCount = 0;
        const h = makeHarness({
          countUserInputs: () => Effect.sync(() => uiCount),
          probeDiskSandwich: (input) =>
            Effect.sync(() => {
              probeCalls += 1;
              if (probeCalls === 1) return { kind: "lagging" as const };
              return { kind: "ready" as const, idleIdx: input.expectedUserInputs === 1 ? 3 : 5 };
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // Start P1: awaited bg command + daemon tool + agent_message_chunk (NO usage_update!)
        yield* session.startTurn(h.makeTurnInput(thread, 1, "start bg work"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-bg",
          kind: "execute",
          title: "Run sleep",
          status: "in_progress",
          rawInput: { CommandLine: "sleep 10", IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "daemon-1",
          kind: "execute",
          title: "Run dev server",
          status: "in_progress",
          rawInput: { CommandLine: "vite", IsDaemon: true },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started background command." },
        });

        // 300ms -> lagging; +1000ms -> ready & early release!
        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual(probeCalls, 1);
        yield* TestClock.adjust("1000 millis");
        const term1 = yield* Fiber.join(term1Fiber);
        assert.strictEqual(term1.status, "completed");

        // Verify marker emitted, daemon was NOT falsely completed, hasPendingBackgroundWork=true,
        // and forceNewNativeThread refused while Open.
        const latestThread1 = h.eventsLog.findLast(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_thread.updated" }
          > => e.type === "provider_thread.updated",
        );
        assert.isTrue(
          latestThread1?.providerThread.pendingBackgroundTasks?.some((t) =>
            t.taskId.startsWith(ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX),
          ) === true,
        );
        const daemonUpdates = h.eventsLog.filter(
          (e) =>
            e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "daemon-1",
        );
        assert.isFalse(
          daemonUpdates.some(
            (e) => e.type === "turn_item.updated" && e.turnItem.status === "completed",
          ),
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        const forceNewExit = yield* Effect.exit(
          session.ensureThread({
            threadId: ThreadId.make("thread-1"),
            modelSelection: defaultModelSelection,
            runtimePolicy: defaultPolicy,
            forceNewNativeThread: true,
          }),
        );
        assert.isTrue(Exit.isFailure(forceNewExit));

        // Queue P2 (text-only, inheriting P1's detached cmd-bg!) -> Fence supersedes P1
        uiCount = 1;
        yield* session.startTurn(
          h.makeTurnInput(latestThread1!.providerThread, 2, "follow-up question"),
        );
        const p2Prompt = yield* h.awaitPrompt(1);
        assert.strictEqual(h.prompts.length, 2);

        // Late P1 end_turn settlement MUST be a no-op (superseded!)
        yield* Deferred.succeed(h.prompts[0]!.response, { stopReason: "end_turn" });

        // Text-only P2 emits closing text while cmd-bg still runs -> ALSO early-releases (F03)!
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Answered while bg still runs." },
        });
        const term2Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        const term2 = yield* Fiber.join(term2Fiber);
        assert.strictEqual(term2.status, "completed");

        // Now P2's wire prompt settles cleanly -> completes detached cmd-bg & clears marker!
        yield* Deferred.succeed(p2Prompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("50 millis");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        const finalThread = h.eventsLog.findLast(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_thread.updated" }
          > => e.type === "provider_thread.updated",
        );
        assert.deepEqual(finalThread?.providerThread.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "late Fence leaves Open intact on pre-Fence refusal so P1 429 wake is caught and persisted across eviction",
    () =>
      Effect.gen(function* () {
        let refuseReady = false;
        const quotaFailure = makeProviderFailure({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        });
        const h = makeHarness({
          onTurnRuntimeReady: () =>
            refuseReady
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: DRIVER,
                    detail: "simulated pre-fence refusal",
                  }),
                )
              : Effect.void,
          readOutcome: () =>
            Effect.succeed({
              kind: "failed",
              failure: quotaFailure,
              threadDisposition: "broken",
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 early-releases
        yield* session.startTurn(h.makeTurnInput(thread, 1, "start"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "wf-1",
          kind: "other",
          title: "Run run_workflow",
          status: "in_progress",
          rawInput: {},
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Workflow running." },
        });
        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(term1Fiber)).status, "completed");

        // P2 fails onTurnRuntimeReady BEFORE Fence -> Open MUST stay intact (F01)!
        refuseReady = true;
        const p2Exit = yield* Effect.exit(session.startTurn(h.makeTurnInput(thread, 2, "p2")));
        assert.isTrue(Exit.isFailure(p2Exit));
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Now P1 settles with silent error (stopReason: "end_turn", DB has broken error)!
        yield* Deferred.succeed(h.prompts[0]!.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("50 millis");

        // Failure persisted in provider_thread.updated with sessionScoped: true and continuation offered once!
        const persistedEvent = h.eventsLog.findLast(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { type: "provider_thread.updated" }
          > =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeMetadata?.pendingWakeFailure != null,
        );
        assert.isDefined(persistedEvent);
        assert.isTrue(persistedEvent!.sessionScoped === true);
        assert.strictEqual(persistedEvent!.providerThread.status, "idle");
        assert.deepEqual(persistedEvent!.providerThread.pendingBackgroundTasks, []);
        assert.strictEqual(
          persistedEvent!.providerThread.nativeMetadata?.pendingWakeFailure?.threadDisposition,
          "broken",
        );
        assert.strictEqual(h.continuations.length, 1);

        // Simulate continuation dropped + session evicted -> fresh session opens from persisted thread!
        const h2 = makeHarness({ sessionId: "sess-fresh" });
        const { session: s2, eventQueue: q2 } = yield* h2.open();
        const persistedThread = persistedEvent!.providerThread;

        // resumeThread MUST NOT call activateSession / resumeSession (S2)!
        const resumed = yield* s2.resumeThread({ providerThread: persistedThread });
        assert.strictEqual(resumed.status, "idle");
        assert.strictEqual(h2.getCounts().resumeSessionCount, 0);

        // User's P3 consumes persisted pendingWakeFailure with promptDropped: true & threadDisposition: "broken"!
        const term3Fiber = yield* Effect.forkChild(h2.takeTerminal(q2));
        yield* s2.startTurn(h2.makeTurnInput(resumed, 3, "next prompt"));
        const term3 = yield* Fiber.join(term3Fiber);
        assert.strictEqual(term3.status, "failed");
        assert.strictEqual(term3.threadDisposition, "broken");
        assert.strictEqual(term3.promptDropped, true);
        assert.strictEqual(h2.prompts.length, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "subagent-only release keeps carryoverSubagents running so Watchdog pauses and clean settlement idles them",
    () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const { session, thread, eventQueue } = yield* h.open();

        yield* session.startTurn(h.makeTurnInput(thread, 1, "spawn child"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sub-1",
          kind: "other",
          title: "Run invoke_subagent",
          status: "in_progress",
          rawInput: {},
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent started." },
        });

        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(term1Fiber)).status, "completed");

        // Subagent must NOT have been idled on foreground-idle release (F02)!
        const subUpdatesAfterRelease = h.eventsLog.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
            e.type === "subagent.updated",
        );
        assert.strictEqual(subUpdatesAfterRelease.at(-1)?.subagent.status, "running");

        // Advance past 15m Watchdog -> MUST pause because carryover subagent is still running!
        yield* TestClock.adjust("20 minutes");
        assert.strictEqual(h.getCounts().containCount, 0);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Wire settles cleanly -> idles carryover subagent & clears marker!
        yield* Deferred.succeed(h.prompts[0]!.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("50 millis");
        const finalSub = h.eventsLog.findLast(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
            e.type === "subagent.updated",
        );
        assert.strictEqual(finalSub?.subagent.status, "idle");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "R_wake soft interrupt preserves Open without cancel; Hard Stop contains before finalizing R_wake and retries failed containment",
    () =>
      Effect.gen(function* () {
        let containAttempts = 0;
        const h = makeHarness({
          containAfterClose: () =>
            Effect.suspend(() => {
              containAttempts += 1;
              return containAttempts === 1
                ? Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "transient containment failure",
                      cause: undefined,
                    }),
                  )
                : Effect.void;
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 early-releases
        yield* session.startTurn(h.makeTurnInput(thread, 1, "start"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting." },
        });
        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(term1Fiber)).status, "completed");

        // Wake arrives -> R_wake attaches to Open(slot)
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial wake." },
        });
        assert.strictEqual(h.continuations.length, 1);

        yield* session.startTurn(h.makeTurnInput(thread, 2, "continue", { continuation: true }));
        const rwakeTurn = yield* h.takeTurnStarted(eventQueue, 2);
        assert.isDefined(rwakeTurn);

        // Soft interrupt on R_wake+Open MUST NOT call runtime.cancel and MUST preserve Open (F15)!
        const softTermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* session.interruptTurn({
          providerThread: thread,
          providerTurnId: rwakeTurn.providerTurn.id,
          requestRuntimeRestart: false,
        });
        assert.strictEqual((yield* Fiber.join(softTermFiber)).status, "interrupted");
        assert.strictEqual(h.getCounts().cancelCount, 0);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Attach a second R_wake, then issue Hard Stop (requestRuntimeRestart: true)!
        yield* session.startTurn(h.makeTurnInput(thread, 3, "continue", { continuation: true }));
        const rwake3 = yield* h.takeTurnStarted(eventQueue, 3);

        // First Hard Stop fails containment -> MUST NOT finalize R_wake (S5 / F25) and MUST skip session/cancel!
        const stop1Exit = yield* Effect.exit(
          session.interruptTurn({
            providerThread: thread,
            providerTurnId: rwake3.providerTurn.id,
            requestRuntimeRestart: true,
          }),
        );
        assert.isTrue(Exit.isFailure(stop1Exit));
        assert.strictEqual(h.getCounts().cancelCount, 0);
        assert.strictEqual(containAttempts, 1);
        assert.isFalse(
          h.eventsLog.some(
            (e) => e.type === "turn.terminal" && e.providerTurnId === rwake3.providerTurn.id,
          ),
        );

        // Second Hard Stop retries containment -> succeeds, finalizes R_wake "interrupted", retires Idle (F12)!
        const stop2TermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* session.interruptTurn({
          providerThread: thread,
          providerTurnId: rwake3.providerTurn.id,
          requestRuntimeRestart: true,
        });
        const stop2Term = yield* Fiber.join(stop2TermFiber);
        assert.strictEqual(stop2Term.status, "interrupted");
        assert.strictEqual(stop2Term.providerTurnId, rwake3.providerTurn.id);
        assert.strictEqual(containAttempts, 2);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "Watchdog clean retirement sets requireRuntimeRestart and clears marker; off-CB resume race aborts expiry",
    () =>
      Effect.gen(function* () {
        const readGate = yield* Deferred.make<void>();
        const readEntered = yield* Deferred.make<void>();
        let summaryReads = 0;

        const h = makeHarness({
          readConversationSummary: () =>
            Effect.gen(function* () {
              summaryReads += 1;
              if (summaryReads === 1) {
                yield* Deferred.succeed(readEntered, undefined);
                yield* Deferred.await(readGate);
              }
              return { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0, stepCount: 6 };
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 early-releases, then cmd-1 finishes so Watchdog is unpaused
        yield* session.startTurn(h.makeTurnInput(thread, 1, "start"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting." },
        });
        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(term1Fiber)).status, "completed");

        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "completed",
        });

        // Advance 15m -> Watchdog enters off-CB read!
        const advanceFiber = yield* Effect.forkChild(TestClock.adjust("15 minutes"));
        yield* Deferred.await(readEntered);

        // While Watchdog is off CB, wire activity arrives (bumping slot.wireSeq without buffering a wake)!
        yield* h.emitUpdate({
          sessionUpdate: "usage_update",
          used: 1200,
          size: 100000,
        });
        yield* Deferred.succeed(readGate, undefined);
        yield* Fiber.join(advanceFiber);

        // Watchdog re-verified under CB -> aborted expiry and stayed alive (F23)!
        assert.strictEqual(h.getCounts().containCount, 0);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Advance another 15m with NO activity -> clean retirement (IDLE, 0)!
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual(h.getCounts().containCount, 1);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // Next turn restarts runtime because clean Watchdog retirement set requireRuntimeRestart (F22)!
        const spawnsBefore = h.getCounts().runtimeSpawnCount;
        yield* session.startTurn(h.makeTurnInput(thread, 2, "after clean watchdog"));
        assert.strictEqual(h.getCounts().runtimeSpawnCount, spawnsBefore + 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "Idle R_wake clears replyOpen on identical-token wake so it settles via short debounce instead of 2m",
    () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const { session, thread, eventQueue } = yield* h.open();

        yield* session.startTurn(h.makeTurnInput(thread, 1, "start"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting." },
        });
        const term1Fiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(term1Fiber)).status, "completed");

        // Identical-token wake chunk arrives (no usage_update), then 5ms later P1 settles Open -> Idle!
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "completed",
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done with identical tokens." },
        });
        yield* Deferred.succeed(h.prompts[0]!.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("10 millis");
        // Buffered wake still pins hasPendingBackgroundWork until R_wake drains it.
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // R_wake attaches on Idle -> drains chunk, clears replyOpen, completes in 3s (not 2m, F17)!
        const rwakeTermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* session.startTurn(h.makeTurnInput(thread, 2, "continue", { continuation: true }));
        yield* TestClock.adjust("3 seconds");
        const rwakeTerm = yield* Fiber.join(rwakeTermFiber);
        assert.strictEqual(rwakeTerm.status, "completed");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "B1 terminal 17 fails P2 while recovered 17->15 succeeds; rollbackThread clears Open and pendingWakeFailure",
    () =>
      Effect.gen(function* () {
        let b1Result: AcpForegroundIdleOutcomeResult = { kind: "clean" };
        const h = makeHarness({
          readB1Outcome: () => Effect.succeed(b1Result),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 releases -> P2 supersedes -> B1 terminal 17 fails P2 on settlement
        yield* session.startTurn(h.makeTurnInput(thread, 1, "p1"));
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "p1 waiting" },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        yield* session.startTurn(h.makeTurnInput(thread, 2, "p2"));
        const p2Prompt = yield* h.awaitPrompt(1);
        b1Result = {
          kind: "failed",
          failure: makeProviderFailure({ class: "usage_limit", code: "QUOTA_EXHAUSTED" }),
          threadDisposition: "reusable",
        };
        const t2 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(p2Prompt.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(t2)).status, "failed");

        // Re-open slot and test rollbackThread clears Open & contains runtime
        b1Result = { kind: "clean" };
        yield* session.startTurn(h.makeTurnInput(thread, 3, "p3"));
        yield* h.awaitPrompt(2);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-3",
          kind: "execute",
          title: "Run cmd 3",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "p3 waiting" },
        });
        const t3 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t3)).status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        const containBefore = h.getCounts().containCount;
        const rolled = yield* session.rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-1"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
        assert.isNull(rolled.providerThread.nativeMetadata?.pendingWakeFailure ?? null);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        assert.strictEqual(h.getCounts().containCount, containBefore + 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "R_wake re-releases on K > slot.idleIdx, wire cancelled terminalizes open items (F16), and steerTurn supersedes Open",
    () =>
      Effect.gen(function* () {
        let probeIdx = 3;
        const h = makeHarness({
          probeDiskSandwich: (input) =>
            Effect.sync(() => {
              if (input.turnKind === "rwake" && input.slotIdleIdx !== undefined) {
                assert.strictEqual(input.slotIdleIdx, 3);
                return { kind: "ready" as const, idleIdx: 7 };
              }
              return { kind: "ready" as const, idleIdx: probeIdx };
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 early-releases with cmd-1 running (idleIdx = 3)
        yield* session.startTurn(h.makeTurnInput(thread, 1, "p1"));
        yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "waiting" },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        // R_wake 1 attaches to Open(slot) and re-releases on idleIdx = 7 > 3!
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "first wake still waiting" },
        });
        yield* session.startTurn(h.makeTurnInput(thread, 2, "continue", { continuation: true }));
        const rwake1TermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(rwake1TermFiber)).status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // R_wake 2 attaches with open foreground tool + subagent, then P1 wire settles "cancelled" (F16)!
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "second wake" },
        });
        yield* session.startTurn(h.makeTurnInput(thread, 3, "continue", { continuation: true }));
        yield* h.takeTurnStarted(eventQueue, 3);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "fg-read-1",
          kind: "read",
          title: "Read file",
          status: "in_progress",
          rawInput: {},
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sub-wake-1",
          kind: "other",
          title: "Run invoke_subagent",
          status: "in_progress",
          rawInput: {},
        });
        const rwake2TermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(h.prompts[0]!.response, { stopReason: "cancelled" });
        const rwake2Term = yield* Fiber.join(rwake2TermFiber);
        assert.strictEqual(rwake2Term.status, "cancelled");
        const fgToolLast = h.eventsLog.findLast(
          (e) =>
            e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "fg-read-1",
        );
        assert.isTrue(
          fgToolLast?.type === "turn_item.updated" && fgToolLast.turnItem.status === "interrupted",
        );
        const subWakeLast = h.eventsLog.findLast(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
            e.type === "subagent.updated" && e.subagent.nativeTaskRef?.nativeId === "sub-wake-1",
        );
        assert.strictEqual(subWakeLast?.subagent.status, "interrupted");

        // Now verify steerTurn on R_wake + Open supersedes slot and dispatches prompt via Fence!
        probeIdx = 9;
        yield* session.startTurn(h.makeTurnInput(thread, 4, "p4"));
        const p4Prompt = yield* h.awaitPrompt(1);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-4",
          kind: "execute",
          title: "Run cmd 4",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "p4 waiting" },
        });
        const t4 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t4)).status, "completed");

        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "wake before steer" },
        });
        yield* session.startTurn(h.makeTurnInput(thread, 5, "continue", { continuation: true }));
        const rwake5 = yield* h.takeTurnStarted(eventQueue, 5);
        yield* session.steerTurn!({
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run:thread-1:5"),
          providerThread: thread,
          providerTurnId: rwake5.providerTurn.id,
          message: {
            messageId: MessageId.make("steer-msg-1"),
            text: "steer during rwake",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const steerPrompt = yield* h.awaitPrompt(2);
        // Superseded p4 wire settlement must be a no-op; steerPrompt settles rwake5 cleanly.
        yield* Deferred.succeed(p4Prompt.response, { stopReason: "end_turn" });
        const rwake5TermFiber = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(steerPrompt.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(rwake5TermFiber)).status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("stops quiet probing after 5 consecutive structural disk probe errors", () =>
    Effect.gen(function* () {
      let probeCalls = 0;
      const h = makeHarness({
        probeDiskSandwich: () =>
          Effect.sync(() => {
            probeCalls += 1;
            return { kind: "error" as const };
          }),
      });
      const { session, thread, eventQueue } = yield* h.open();

      yield* session.startTurn(h.makeTurnInput(thread, 1, "p1"));
      const p1Prompt = yield* h.awaitPrompt(0);
      yield* h.emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "cmd-1",
        kind: "execute",
        title: "Run cmd",
        status: "in_progress",
        rawInput: { IsDaemon: false },
      });
      yield* h.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "waiting" },
      });

      // 300ms + 10s -> caps at exactly 5 structural error probes and stays held until wire settles!
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(probeCalls, 5);

      const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
      yield* h.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-1",
        status: "completed",
      });
      yield* h.emitUpdate({
        sessionUpdate: "usage_update",
        used: 1000,
        size: 100000,
      });
      yield* Deferred.succeed(p1Prompt.response, { stopReason: "end_turn" });
      assert.strictEqual((yield* Fiber.join(t1)).status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "session finalizer aborts and contains an Open slot without calling session/cancel",
    () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const sessionScope = yield* Scope.make();
        const { session, thread, eventQueue } = yield* h
          .open()
          .pipe(Effect.provideService(Scope.Scope, sessionScope));

        yield* session.startTurn(h.makeTurnInput(thread, 1, "p1"));
        yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          kind: "execute",
          title: "Run cmd",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "waiting" },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        yield* Scope.close(sessionScope, Exit.void);
        assert.strictEqual(h.getCounts().cancelCount, 0);
        assert.strictEqual(h.getCounts().containCount, 1);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "early-releases /compact during an awaited schedule or carryover native subagent wait and keeps wakes working",
    () =>
      Effect.gen(function* () {
        let probeIdx = 3;
        const observedCompactionFlags: Array<boolean | undefined> = [];
        const h = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: (input) =>
            Effect.sync(() => {
              observedCompactionFlags.push(input.compaction);
              return { kind: "ready" as const, idleIdx: probeIdx };
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // 1) Awaited Run schedule: P1 early-releases, then /compact runs and early-releases on usage_update.
        yield* session.startTurn(h.makeTurnInput(thread, 1, "start schedule"));
        const p1Prompt = yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sched-1",
          kind: "other",
          title: "Run schedule",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Timer set." },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        probeIdx = 5;
        yield* session.startTurn(h.makeTurnInput(thread, 2, "/compact"));
        const compactPrompt = yield* h.awaitPrompt(1);
        // P1 settles end_turn immediately when /compact supersedes it.
        yield* Deferred.succeed(p1Prompt.response, { stopReason: "end_turn" });
        yield* h.emitUpdate({
          sessionUpdate: "usage_update",
          used: 40_000,
          size: 1_000_000,
        });
        yield* TestClock.adjust("300 millis");
        const compactTerminal = h.eventsLog.find(
          (e) => e.type === "turn.terminal" && e.runOrdinal === 2,
        );
        assert.isTrue(
          compactTerminal?.type === "turn.terminal" && compactTerminal.status === "completed",
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "compaction" &&
              e.turnItem.status === "completed",
          ),
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Schedule completes and wakes cleanly on the new open slot.
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-1",
          status: "completed",
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Schedule wake reply." },
        });
        yield* Deferred.succeed(compactPrompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("10 millis");
        const wakeTerm = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* session.startTurn(h.makeTurnInput(thread, 3, "continue", { continuation: true }));
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wakeTerm)).status, "completed");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // 2) Native carryover subagent: P3 early-releases, then /compact early-releases while subagent still runs.
        probeIdx = 9;
        yield* session.startTurn(h.makeTurnInput(thread, 4, "start subagent"));
        const p3Prompt = yield* h.awaitPrompt(2);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sub-1",
          kind: "other",
          title: "Run invoke_subagent",
          status: "in_progress",
          rawInput: {},
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent launched." },
        });
        const t3 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t3)).status, "completed");

        probeIdx = 11;
        yield* session.startTurn(h.makeTurnInput(thread, 5, "/compact"));
        const compactSubPrompt = yield* h.awaitPrompt(3);
        yield* Deferred.succeed(p3Prompt.response, { stopReason: "end_turn" });
        yield* h.emitUpdate({
          sessionUpdate: "usage_update",
          used: 35_000,
          size: 1_000_000,
        });
        yield* TestClock.adjust("300 millis");
        const compactSubTerminal = h.eventsLog.find(
          (e) => e.type === "turn.terminal" && e.runOrdinal === 5,
        );
        assert.isTrue(
          compactSubTerminal?.type === "turn.terminal" && compactSubTerminal.status === "completed",
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Subagent finishes and wire settles cleanly.
        yield* Deferred.succeed(compactSubPrompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("10 millis");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        assert.deepEqual(observedCompactionFlags, [false, true, false, true]);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "pauses prompt inactivity watchdog while an earlier released schedule holds a follow-up turn whose probe declines",
    () =>
      Effect.gen(function* () {
        let probeResult: AcpForegroundIdleDiskProbeResult = { kind: "ready", idleIdx: 3 };
        const h = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: () => Effect.succeed(probeResult),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // P1 starts an awaited Run schedule and early-releases into detachedUnawaitedTools.
        yield* session.startTurn(h.makeTurnInput(thread, 1, "wait 25m"));
        const p1Prompt = yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sched-hold-1",
          kind: "other",
          title: "Run schedule",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on timer." },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        // Disk probe now declines (stale summary -> lagging), then plain follow-up P2 arrives with no tools of its own.
        probeResult = { kind: "lagging" };
        yield* session.startTurn(h.makeTurnInput(thread, 2, "status check"));
        const p2Prompt = yield* h.awaitPrompt(1);
        yield* Deferred.succeed(p1Prompt.response, { stopReason: "end_turn" });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Still waiting." },
        });

        // 20 silent minutes pass while Run schedule is still running -> must NOT retire or restart!
        yield* TestClock.adjust("20 minutes");
        const retiredDuringHold = h.eventsLog.some(
          (e) => e.type === "turn.terminal" && e.runOrdinal === 2,
        );
        assert.isFalse(retiredDuringHold);
        assert.strictEqual(h.getCounts().runtimeSpawnCount, 1);

        // Once the detached Run schedule completes, 15 silent minutes DO retire the truly hung prompt.
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-hold-1",
          status: "completed",
        });
        const t2 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("15 minutes");
        const term2 = yield* Fiber.join(t2);
        assert.strictEqual(term2.status, "failed");
        assert.isFalse(yield* Deferred.isDone(p2Prompt.response));

        // Also verify /compact after 5 structural probe errors (e.g., >256 inbox files) stays paused while schedule runs.
        probeResult = { kind: "ready", idleIdx: 9 };
        yield* session.startTurn(h.makeTurnInput(thread, 3, "wait again"));
        const p3Prompt = yield* h.awaitPrompt(2);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sched-hold-2",
          kind: "other",
          title: "Run schedule",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting again." },
        });
        const t3 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t3)).status, "completed");

        probeResult = { kind: "error" };
        yield* session.startTurn(h.makeTurnInput(thread, 4, "/compact"));
        const p4Prompt = yield* h.awaitPrompt(3);
        yield* Deferred.succeed(p3Prompt.response, { stopReason: "end_turn" });
        yield* h.emitUpdate({
          sessionUpdate: "usage_update",
          used: 30_000,
          size: 1_000_000,
        });

        // 5 structural errors stop probing, and 20 silent minutes must NOT kill the running schedule.
        yield* TestClock.adjust("20 minutes");
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 4));

        // Schedule finishes and wire answers -> /compact settles cleanly as completed.
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-hold-2",
          status: "completed",
        });
        const t4 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(p4Prompt.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(t4)).status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "early-releases /compact during an awaited run_command wait even when no usage_update arrives",
    () =>
      Effect.gen(function* () {
        let probeIdx = 3;
        const h = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: () => Effect.succeed({ kind: "ready" as const, idleIdx: probeIdx }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        yield* session.startTurn(h.makeTurnInput(thread, 1, "run background job"));
        const p1Prompt = yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-silent-1",
          kind: "execute",
          title: "Run sleep",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started background command." },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        // Send /compact while cmd-silent-1 is running and emit zero wire updates during compaction.
        probeIdx = 5;
        yield* session.startTurn(h.makeTurnInput(thread, 2, "/compact"));
        const compactPrompt = yield* h.awaitPrompt(1);
        yield* Deferred.succeed(p1Prompt.response, { stopReason: "end_turn" });

        yield* TestClock.adjust("300 millis");
        const compactTerminal = h.eventsLog.find(
          (e) => e.type === "turn.terminal" && e.runOrdinal === 2,
        );
        assert.isTrue(
          compactTerminal?.type === "turn.terminal" && compactTerminal.status === "completed",
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Later wake lands on a normal continuation run, never on the /compact run.
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-silent-1",
          status: "completed",
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background job finished." },
        });
        assert.strictEqual(h.continuations.length, 1);
        assert.isFalse(
          h.eventsLog.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.runId === RunId.make("run:thread-1:2") &&
              e.message.role === "assistant",
          ),
        );

        yield* session.startTurn(h.makeTurnInput(thread, 3, "continue", { continuation: true }));
        const wakeTerm = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(compactPrompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wakeTerm)).status, "completed");
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.runId === RunId.make("run:thread-1:3") &&
              e.message.text.includes("Background job finished."),
          ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "hands off open /compact to a visible continuation run when a wake arrives while disk probing declines or lags",
    () =>
      Effect.gen(function* () {
        let probeResult: AcpForegroundIdleDiskProbeResult = { kind: "ready", idleIdx: 3 };
        let checkpointResult: AcpForegroundIdleCompactionCheckpointResult = {
          kind: "ready",
          checkpointIdx: 5,
        };
        const readOutcomeIdleIdxs: Array<number> = [];
        const h = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: () => Effect.succeed(probeResult),
          readCompactionCheckpoint: () => Effect.succeed(checkpointResult),
          readOutcome: (input) =>
            Effect.sync(() => {
              readOutcomeIdleIdxs.push(input.idleIdx);
              return { kind: "clean" as const };
            }),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // 1) Detached run_command finishes while /compact is open and disk probing errors (e.g. >256 inbox files).
        yield* session.startTurn(h.makeTurnInput(thread, 1, "run build"));
        const p1Prompt = yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-mid-1",
          kind: "execute",
          title: "Run build",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Build running." },
        });
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        probeResult = { kind: "error" };
        yield* session.startTurn(h.makeTurnInput(thread, 2, "/compact"));
        const compactPrompt1 = yield* h.awaitPrompt(1);
        yield* Deferred.succeed(p1Prompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("10 seconds");
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 2));

        // Detached command completes before wake model output: /compact must NOT release on tool_call_update alone.
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-mid-1",
          status: "completed",
        });
        yield* TestClock.adjust("10 millis");
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 2));
        assert.strictEqual(h.continuations.length, 0);

        // First model wake frame arrives after CHECKPOINT -> releases /compact and starts visible continuation run.
        yield* h.emitUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Inspecting build result." },
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "mcp-wake-1",
          kind: "other",
          title: "delegate_task",
          status: "in_progress",
          rawInput: { task: "follow up" },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake handled cleanly." },
        });
        yield* TestClock.adjust("10 millis");
        assert.isTrue(
          h.eventsLog.some(
            (e) => e.type === "turn.terminal" && e.runOrdinal === 2 && e.status === "completed",
          ),
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.strictEqual(h.continuations.length, 1);

        // Compaction run never captures wake messages or wake tool calls.
        assert.isFalse(
          h.eventsLog.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.runId === RunId.make("run:thread-1:2") &&
              e.message.role !== "user",
          ),
        );
        assert.isFalse(
          h.eventsLog.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.runId === RunId.make("run:thread-1:2") &&
              e.turnItem.type !== "compaction",
          ),
        );

        // Continuation run attaches to the open slot, receives all wake output, and settles cleanly.
        yield* session.startTurn(h.makeTurnInput(thread, 3, "continue", { continuation: true }));
        yield* h.takeTurnStarted(eventQueue, 3);
        const wake1Term = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(compactPrompt1.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wake1Term)).status, "completed");
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.runId === RunId.make("run:thread-1:3") &&
              e.message.text.includes("Wake handled cleanly."),
          ),
        );
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.runId === RunId.make("run:thread-1:3") &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === "mcp-wake-1",
          ),
        );

        // 2) Carryover subagent wake starting directly with thought + in-progress tool_call (no root tool_call_update).
        probeResult = { kind: "ready", idleIdx: 9 };
        checkpointResult = { kind: "ready", checkpointIdx: 11 };
        yield* session.startTurn(h.makeTurnInput(thread, 4, "launch subagent"));
        const p4Prompt = yield* h.awaitPrompt(2);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "sub-wake-1",
          kind: "other",
          title: "Run invoke_subagent",
          status: "in_progress",
          rawInput: {},
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent running." },
        });
        const t4 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t4)).status, "completed");

        probeResult = { kind: "lagging" };
        yield* session.startTurn(h.makeTurnInput(thread, 5, "/compact"));
        const compactPrompt2 = yield* h.awaitPrompt(3);
        yield* Deferred.succeed(p4Prompt.response, { stopReason: "end_turn" });

        // First wake frame is a thought chunk (not normally a continuation-offer trigger), followed by in-progress tool_call.
        yield* h.emitUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Subagent returned." },
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "mcp-wake-2",
          kind: "other",
          title: "watch_pull_request",
          status: "in_progress",
          rawInput: {},
        });
        yield* TestClock.adjust("10 millis");

        assert.isTrue(
          h.eventsLog.some(
            (e) => e.type === "turn.terminal" && e.runOrdinal === 5 && e.status === "completed",
          ),
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.strictEqual(h.continuations.length, 2);

        yield* session.startTurn(h.makeTurnInput(thread, 6, "continue", { continuation: true }));
        yield* h.takeTurnStarted(eventQueue, 6);
        const wake2Term = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(compactPrompt2.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wake2Term)).status, "completed");
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.runId === RunId.make("run:thread-1:6") &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === "mcp-wake-2",
          ),
        );

        // 3) Wake starting directly with a permission request while /compact is open.
        probeResult = { kind: "ready", idleIdx: 15 };
        checkpointResult = { kind: "ready", checkpointIdx: 17 };
        yield* session.startTurn(h.makeTurnInput(thread, 7, "start another job"));
        const p7Prompt = yield* h.awaitPrompt(4);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-perm-1",
          kind: "execute",
          title: "Run long job",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Job started." },
        });
        const t7 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t7)).status, "completed");

        probeResult = { kind: "error" };
        yield* session.startTurn(h.makeTurnInput(thread, 8, "/compact"));
        const compactPrompt3 = yield* h.awaitPrompt(5);
        yield* Deferred.succeed(p7Prompt.response, { stopReason: "end_turn" });

        const permissionHandler = h.getPermissionHandler();
        assert.isDefined(permissionHandler);
        const permissionFiber = yield* Effect.forkChild(
          permissionHandler!(
            {
              sessionId: "sess-1",
              toolCall: {
                toolCallId: "perm-tool-1",
                kind: "execute",
                title: "Run follow-up",
                status: "pending",
              },
              options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
            },
            { requestId: "req-perm-1", method: "session/request_permission" },
          ),
        );
        yield* TestClock.adjust("10 millis");
        assert.isTrue(
          h.eventsLog.some(
            (e) => e.type === "turn.terminal" && e.runOrdinal === 8 && e.status === "completed",
          ),
        );
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.strictEqual(h.continuations.length, 3);

        yield* session.startTurn(h.makeTurnInput(thread, 9, "continue", { continuation: true }));
        yield* h.takeTurnStarted(eventQueue, 9);
        const permissionResponse = yield* Fiber.join(permissionFiber);
        assert.deepEqual(permissionResponse, {
          outcome: { outcome: "selected", optionId: "allow-once" },
        });
        const wake3Term = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(compactPrompt3.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wake3Term)).status, "completed");
        // Verify each wake slot used the CHECKPOINT step index (5, 11, 17), not preSupersededIdx (3, 9, 15) or -1.
        assert.deepEqual(readOutcomeIdleIdxs, [3, 5, 9, 11, 15, 17]);

        // 4) Inherited-hold /compact with NO superseded slot (preSupersededIdx === undefined) uses CHECKPOINT idx, not -1.
        probeResult = { kind: "lagging" };
        checkpointResult = { kind: "ready", checkpointIdx: 21 };
        yield* session.startTurn(
          h.makeTurnInput(thread, 10, "launch detached job without early release"),
        );
        const p10Prompt = yield* h.awaitPrompt(6);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-noslot-1",
          kind: "execute",
          title: "Run detached job",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* session.awaitBackgroundTasks!({
          providerThread: thread,
          taskIds: ["cmd-noslot-1"],
          awaited: false,
        });
        const t10 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(p10Prompt.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(t10)).status, "completed");

        yield* session.startTurn(h.makeTurnInput(thread, 11, "/compact"));
        const compactPrompt4 = yield* h.awaitPrompt(7);
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake without prior open slot." },
        });
        yield* TestClock.adjust("10 millis");
        assert.strictEqual((yield* h.takeTerminal(eventQueue)).status, "completed");
        assert.strictEqual(h.continuations.length, 4);

        yield* session.startTurn(h.makeTurnInput(thread, 12, "continue", { continuation: true }));
        yield* h.takeTurnStarted(eventQueue, 12);
        const wake4Term = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(compactPrompt4.response, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual((yield* Fiber.join(wake4Term)).status, "completed");
        assert.strictEqual(readOutcomeIdleIdxs.at(-1), 21);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not prematurely wake-release standalone /compact, non-terminal or daemon detached updates, or steered /compact",
    () =>
      Effect.gen(function* () {
        let probeResult: AcpForegroundIdleDiskProbeResult = { kind: "ready", idleIdx: 3 };
        const h = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: () => Effect.succeed(probeResult),
        });
        const { session, thread, eventQueue } = yield* h.open();

        // 1) Standalone /compact (no background wait): stays open until wire settles even if updates arrive.
        yield* session.startTurn(h.makeTurnInput(thread, 1, "/compact"));
        const standalonePrompt = yield* h.awaitPrompt(0);
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Compaction summary note." },
        });
        yield* TestClock.adjust("1 second");
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 1));
        assert.strictEqual(h.continuations.length, 0);
        const t1 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(standalonePrompt.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(t1)).status, "completed");

        // 2) Inherited-hold /compact ignores non-terminal detached progress and daemon completions,
        //    and keeps replies on the turn after a user steer.
        yield* session.startTurn(h.makeTurnInput(thread, 2, "start awaited and daemon"));
        const p2Prompt = yield* h.awaitPrompt(1);
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-awaited-1",
          kind: "execute",
          title: "Run job",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-daemon-1",
          kind: "execute",
          title: "Run dev server",
          status: "in_progress",
          rawInput: { IsDaemon: true },
        });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started both." },
        });
        const t2 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(t2)).status, "completed");

        probeResult = { kind: "error" };
        yield* session.startTurn(h.makeTurnInput(thread, 3, "/compact"));
        const compactPrompt = yield* h.awaitPrompt(2);
        const compactStarted = yield* h.takeTurnStarted(eventQueue, 3);
        yield* Deferred.succeed(p2Prompt.response, { stopReason: "end_turn" });

        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-awaited-1",
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text: "still running" } }],
        });
        yield* h.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-daemon-1",
          status: "completed",
        });
        yield* TestClock.adjust("10 seconds");
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 3));
        assert.strictEqual(h.continuations.length, 0);

        // User steers into the active /compact turn: subsequent model reply stays on turn 3.
        yield* session.steerTurn!({
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run:thread-1:3"),
          providerThread: thread,
          providerTurnId: compactStarted.providerTurn.id,
          message: {
            messageId: MessageId.make("steer-compact-1"),
            text: "actually check status",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const steerPrompt = yield* h.awaitPrompt(3);
        yield* Deferred.succeed(compactPrompt.response, { stopReason: "end_turn" });
        yield* h.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered reply stays on turn 3." },
        });
        assert.isFalse(h.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 3));
        assert.strictEqual(h.continuations.length, 0);

        const t3 = yield* Effect.forkChild(h.takeTerminal(eventQueue));
        yield* Deferred.succeed(steerPrompt.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(t3)).status, "completed");
        assert.isTrue(
          h.eventsLog.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.runId === RunId.make("run:thread-1:3") &&
              e.message.text.includes("Steered reply stays on turn 3."),
          ),
        );

        // 3) Missing CHECKPOINT on disk keeps /compact open (does not mark completed) and bounds reads.
        probeResult = { kind: "ready", idleIdx: 9 };
        let missingReads = 0;
        const hMissing = makeHarness({
          supportsCompaction: true,
          probeDiskSandwich: () => Effect.succeed(probeResult),
          readCompactionCheckpoint: () =>
            Effect.sync(() => {
              missingReads += 1;
              return { kind: "missing" as const };
            }),
        });
        const missingOpened = yield* hMissing.open();
        yield* missingOpened.session.startTurn(
          hMissing.makeTurnInput(missingOpened.thread, 1, "start job"),
        );
        const pm1 = yield* hMissing.awaitPrompt(0);
        yield* hMissing.emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "cmd-missing-cp",
          kind: "execute",
          title: "Run job",
          status: "in_progress",
          rawInput: { IsDaemon: false },
        });
        yield* hMissing.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started." },
        });
        const tm1 = yield* Effect.forkChild(hMissing.takeTerminal(missingOpened.eventQueue));
        yield* TestClock.adjust("300 millis");
        assert.strictEqual((yield* Fiber.join(tm1)).status, "completed");

        probeResult = { kind: "error" };
        yield* missingOpened.session.startTurn(
          hMissing.makeTurnInput(missingOpened.thread, 2, "/compact"),
        );
        const pmCompact = yield* hMissing.awaitPrompt(1);
        yield* Deferred.succeed(pm1.response, { stopReason: "end_turn" });
        for (let i = 0; i < 8; i++) {
          yield* hMissing.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `chunk ${i}` },
          });
        }
        yield* TestClock.adjust("10 millis");
        assert.strictEqual(missingReads, 5);
        assert.isFalse(
          hMissing.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 2),
        );
        assert.strictEqual(hMissing.continuations.length, 0);
        const tm2 = yield* Effect.forkChild(hMissing.takeTerminal(missingOpened.eventQueue));
        yield* Deferred.succeed(pmCompact.response, { stopReason: "end_turn" });
        assert.strictEqual((yield* Fiber.join(tm2)).status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );
});
