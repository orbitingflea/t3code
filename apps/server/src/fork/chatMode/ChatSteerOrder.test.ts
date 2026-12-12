import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { chatUserMessageReceiptId } from "./ChatReplyReceipt.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

const makeAdapter = (options?: {
  readonly steerTurn?: () => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
}) =>
  ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input: { readonly providerSessionId: ProviderSessionId }) =>
      Effect.succeed({
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: baseNow,
          updatedAt: baseNow,
          lastError: null,
        },
        events: Stream.never,
        startThread: () => Effect.die("unused"),
        resumeThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
        steerTurn: () => (options?.steerTurn ? options.steerTurn() : Effect.void),
        interruptTurn: () => Effect.void,
        respondRuntimeRequest: () => Effect.void,
        close: () => Effect.void,
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

const makeLayer = (
  name: string,
  options?: {
    readonly runEffectWorker?: boolean;
    readonly steerTurn?: () => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  },
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: `chat-steer-git-${name}-` })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: () => Effect.undefined,
  });
  const base = Layer.mergeAll(
    layerDatabase,
    layerGit,
    layerInstances,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    ThreadCommandExecutor.layer,
    McpProviderSessions.layer,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([makeAdapter(options)]),
      { databaseLayer: layerDatabase, runEffectWorker: options?.runEffectWorker ?? false },
    ),
  );
  return ProviderEventIngestor.layer.pipe(Layer.provideMerge(base));
};

const baseNow = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");

const createThreadWithActiveRun = Effect.fn("chatSteerOrderTest.createThreadWithActiveRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly chat: boolean;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly attemptId: RunAttemptId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly sessionId: ProviderSessionId;
    readonly initialUserMessageId: MessageId;
  }) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const initialTurnItemId = idAllocator.derive.userTurnItem({
      messageId: input.initialUserMessageId,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`cmd:create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.chat ? "Chat Steer Order" : "Classic Steer Order",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...(input.chat ? { chat: true } : {}),
      createdBy: "user",
      creationSource: "web",
    });

    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`evt:session:${input.runId}`),
          type: "provider-session.attached",
          threadId: input.threadId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.sessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: baseNow,
            updatedAt: baseNow,
            lastError: null,
          },
        },
        {
          id: EventId.make(`evt:pthread:${input.runId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.sessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: `native:${input.threadId}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: baseNow,
            updatedAt: baseNow,
          },
        },
        {
          id: EventId.make(`evt:run:${input.runId}`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: input.providerThreadId,
            userMessageId: input.initialUserMessageId,
            rootNodeId: input.nodeId,
            activeAttemptId: input.attemptId,
            status: "running",
            requestedAt: baseNow,
            startedAt: baseNow,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`evt:attempt:${input.runId}`),
          type: "run-attempt.created",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.attemptId,
            runId: input.runId,
            attemptOrdinal: 1,
            rootNodeId: input.nodeId,
            providerInstanceId: instanceId,
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            reason: "initial",
            status: "running",
            startedAt: baseNow,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`evt:turn:${input.runId}`),
          type: "provider-turn.updated",
          threadId: input.threadId,
          runId: input.runId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.providerTurnId,
            providerThreadId: input.providerThreadId,
            nodeId: input.nodeId,
            runAttemptId: input.attemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: baseNow,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`evt:msg:${input.initialUserMessageId}`),
          type: "message.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.nodeId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: input.initialUserMessageId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId: input.nodeId,
            role: "user",
            text: "Start task",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: baseNow,
            updatedAt: baseNow,
          },
        },
        {
          id: EventId.make(`evt:item:${initialTurnItemId}`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.nodeId,
          providerInstanceId: instanceId,
          occurredAt: baseNow,
          payload: {
            id: initialTurnItemId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId: input.nodeId,
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: baseNow,
            completedAt: baseNow,
            updatedAt: baseNow,
            type: "user_message",
            messageId: input.initialUserMessageId,
            inputIntent: "turn_start",
            text: "Start task",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        },
      ],
    });
  },
);

const openLiveSession = (threadId: ThreadId, providerSessionId: ProviderSessionId, chat: boolean) =>
  Effect.flatMap(ProviderSessionManager.ProviderSessionManagerV2, (sessions) =>
    sessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
        ...(chat ? { chatMode: true } : {}),
      } as ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    }),
  );

const visibleMessageIds = (items: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
  items.flatMap(({ item }) =>
    item.type === "user_message" || item.type === "assistant_message" ? [item.messageId] : [],
  );

describe("t3:chat steer order stability", () => {
  it.effect(
    "does not jump a steer below a chat_reply that already answered it when steer.updated(completed, atPromptStart) arrives",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        const projectId = ProjectId.make("project:chat-steer-jump");
        const threadId = ThreadId.make("thread:chat-steer-jump");
        const runId = RunId.make("run:chat-steer-jump:1");
        const nodeId = NodeId.make("node:chat-steer-jump:1");
        const attemptId = RunAttemptId.make("attempt:chat-steer-jump:1");
        const providerThreadId = ProviderThreadId.make("pthread:chat-steer-jump");
        const providerTurnId = ProviderTurnId.make("pturn:chat-steer-jump:1");
        const sessionId = ProviderSessionId.make("session:steer-order");
        const u1Id = MessageId.make("user:u1");
        const steerId = MessageId.make("user:steer-1");
        const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}r1`);
        const replyTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}r1`);
        const steerTurnItemId = idAllocator.derive.userTurnItem({ messageId: steerId });

        yield* createThreadWithActiveRun({
          threadId,
          projectId,
          chat: true,
          runId,
          nodeId,
          attemptId,
          providerThreadId,
          providerTurnId,
          sessionId,
          initialUserMessageId: u1Id,
        });

        // Open a live session so dispatchSteerIntoRun selects active_steering.
        yield* openLiveSession(threadId, sessionId, true);

        // 1. User sends mid-turn steer while Run 1 is active.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-1"),
          threadId,
          messageId: steerId,
          text: "Switch to approach B",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });

        // 2. Provider buffers the steer and marks it pending.
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "pending",
          },
        });

        const steerBeforeReply = yield* projections.getTurnItem({
          threadId,
          itemId: steerTurnItemId,
        });
        assert.isDefined(steerBeforeReply);
        const initialSteerOrdinal = steerBeforeReply!.ordinal;

        // 3. Model attempts chat_reply with stale after=u1 -> rejected with steer receipt.
        const staleErr = yield* orchestrator
          .dispatch({
            type: "chat.reply.publish",
            commandId: CommandId.make("cmd:reply-stale"),
            threadId,
            runId,
            nodeId,
            messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}stale`),
            turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}stale`),
            after: chatUserMessageReceiptId(threadId, u1Id),
            text: "Old draft",
            attachments: [],
          })
          .pipe(Effect.flip);
        assert.equal(staleErr._tag, "OrchestratorCommandRejectedError");
        const steerReceipt = chatUserMessageReceiptId(threadId, steerId);
        assert.include(String(staleErr.cause), steerReceipt);

        // 4. Model reads steer from conflict and publishes reply with after=steerReceipt.
        yield* orchestrator.dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:reply-r1"),
          threadId,
          runId,
          nodeId,
          messageId: replyId,
          turnItemId: replyTurnItemId,
          after: steerReceipt,
          text: "Switched to approach B.",
          attachments: [],
        });

        const beforePromptStart = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(visibleMessageIds(beforePromptStart.visibleTurnItems), [
          u1Id,
          steerId,
          replyId,
        ]);
        const replyOrdinal = beforePromptStart.turnItems.find(
          (item) => item.id === replyTurnItemId,
        )!.ordinal;
        assert.isBelow(initialSteerOrdinal, replyOrdinal);

        // 5. Provider later pops steer from its native buffer with atPromptStart: true.
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "completed",
            atPromptStart: true,
          },
        });

        const afterPromptStart = yield* projections.getThreadProjection(threadId);
        const steerAfter = afterPromptStart.turnItems.find((item) => item.id === steerTurnItemId)!;
        assert.equal(steerAfter.ordinal, initialSteerOrdinal);
        assert.isBelow(steerAfter.ordinal, replyOrdinal);
        assert.deepEqual(visibleMessageIds(afterPromptStart.visibleTurnItems), [
          u1Id,
          steerId,
          replyId,
        ]);

        const persistedEvents = yield* Stream.runCollect(eventStore.read({ threadId }));
        const persistedSteerOrdinals = persistedEvents.flatMap(({ event }) =>
          event.type === "turn-item.updated" && event.payload.id === steerTurnItemId
            ? [event.payload.ordinal]
            : [],
        );
        assert.isAtLeast(persistedSteerOrdinals.length, 2);
        for (const ordinal of persistedSteerOrdinals) {
          assert.equal(ordinal, initialSteerOrdinal);
        }
      }).pipe(Effect.provide(makeLayer("chat-steer-jump-reply"))),
  );

  it.effect(
    "does not jump an earlier steer below a second steer when steer.updated(completed, atPromptStart) arrives",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        const projectId = ProjectId.make("project:chat-two-steers");
        const threadId = ThreadId.make("thread:chat-two-steers");
        const runId = RunId.make("run:chat-two-steers:1");
        const nodeId = NodeId.make("node:chat-two-steers:1");
        const attemptId = RunAttemptId.make("attempt:chat-two-steers:1");
        const providerThreadId = ProviderThreadId.make("pthread:chat-two-steers");
        const providerTurnId = ProviderTurnId.make("pturn:chat-two-steers:1");
        const sessionId = ProviderSessionId.make("session:steer-order");
        const u1Id = MessageId.make("user:u1");
        const s1Id = MessageId.make("user:steer-1");
        const s2Id = MessageId.make("user:steer-2");

        yield* createThreadWithActiveRun({
          threadId,
          projectId,
          chat: true,
          runId,
          nodeId,
          attemptId,
          providerThreadId,
          providerTurnId,
          sessionId,
          initialUserMessageId: u1Id,
        });
        yield* openLiveSession(threadId, sessionId, true);

        for (const [cmd, messageId, text] of [
          ["cmd:s1", s1Id, "First steer"],
          ["cmd:s2", s2Id, "Second steer"],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(cmd),
            threadId,
            messageId,
            text,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* ingestor.ingestNormalized({
            providerSessionId: sessionId,
            providerInstanceId: instanceId,
            threadId,
            event: {
              type: "steer.updated",
              driver,
              threadId,
              runId,
              messageId,
              status: "pending",
            },
          });
        }

        const s1ItemId = idAllocator.derive.userTurnItem({ messageId: s1Id });
        const s1InitialOrdinal = (yield* projections.getTurnItem({
          threadId,
          itemId: s1ItemId,
        }))!.ordinal;

        // Provider pops S1 first with atPromptStart: true while S2 is still pending.
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: s1Id,
            status: "completed",
            atPromptStart: true,
          },
        });

        const afterS1Start = yield* projections.getThreadProjection(threadId);
        const s1After = afterS1Start.turnItems.find((item) => item.id === s1ItemId)!;
        assert.equal(s1After.ordinal, s1InitialOrdinal);
        assert.deepEqual(visibleMessageIds(afterS1Start.visibleTurnItems), [u1Id, s1Id, s2Id]);

        // chat_reply must still treat S2 (the second user steer) as the latest receipt tip.
        const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}after-s2`);
        yield* orchestrator.dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:reply-after-s2"),
          threadId,
          runId,
          nodeId,
          messageId: replyId,
          turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}after-s2`),
          after: chatUserMessageReceiptId(threadId, s2Id),
          text: "Addressed both steers in order.",
          attachments: [],
        });
      }).pipe(Effect.provide(makeLayer("chat-two-steers"))),
  );

  it.effect(
    "marks an acknowledged pending steer completed on chat.reply.publish so run completion does not requeue or jump it below the reply",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        const projectId = ProjectId.make("project:chat-steer-requeue");
        const threadId = ThreadId.make("thread:chat-steer-requeue");
        const runId = RunId.make("run:chat-steer-requeue:1");
        const nodeId = NodeId.make("node:chat-steer-requeue:1");
        const attemptId = RunAttemptId.make("attempt:chat-steer-requeue:1");
        const providerThreadId = ProviderThreadId.make("pthread:chat-steer-requeue");
        const providerTurnId = ProviderTurnId.make("pturn:chat-steer-requeue:1");
        const sessionId = ProviderSessionId.make("session:steer-order");
        const u1Id = MessageId.make("user:u1");
        const steerId = MessageId.make("user:steer-1");
        const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}r1`);
        const replyTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}r1`);
        const steerTurnItemId = idAllocator.derive.userTurnItem({ messageId: steerId });

        yield* createThreadWithActiveRun({
          threadId,
          projectId,
          chat: true,
          runId,
          nodeId,
          attemptId,
          providerThreadId,
          providerTurnId,
          sessionId,
          initialUserMessageId: u1Id,
        });
        yield* openLiveSession(threadId, sessionId, true);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-requeue"),
          threadId,
          messageId: steerId,
          text: "Answer this steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "pending",
          },
        });

        const steerReceipt = chatUserMessageReceiptId(threadId, steerId);
        yield* orchestrator.dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:reply-requeue"),
          threadId,
          runId,
          nodeId,
          messageId: replyId,
          turnItemId: replyTurnItemId,
          after: steerReceipt,
          text: "Answered via chat_reply.",
          attachments: [],
        });

        const steerAfterReply = yield* projections.getTurnItem({
          threadId,
          itemId: steerTurnItemId,
        });
        assert.equal(steerAfterReply?.status, "completed");

        // Complete Run 1 without any native steer acceptance echo, then dispatch a follow-up to
        // trigger requeueUnreadSteers synchronously on the thread lock.
        const current = yield* projections.getThreadProjection(threadId);
        const run1 = current.runs.find((run) => run.id === runId)!;
        const doneAt = DateTime.makeUnsafe("2026-12-11T00:00:05.000Z");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:run1-done"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId: instanceId,
              occurredAt: doneAt,
              payload: { ...run1, status: "completed", completedAt: doneAt },
            },
          ],
        });

        // A subsequent user message triggers requeueUnreadSteers(threadId) before planning.
        const u2Id = MessageId.make("user:u2");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:u2"),
          threadId,
          messageId: u2Id,
          text: "Next question",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const afterNext = yield* projections.getThreadProjection(threadId);
        assert.equal(afterNext.runs.filter((run) => run.userMessageId === steerId).length, 0);
        assert.deepEqual(visibleMessageIds(afterNext.visibleTurnItems), [
          u1Id,
          steerId,
          replyId,
          u2Id,
        ]);
      }).pipe(Effect.provide(makeLayer("chat-steer-requeue"))),
  );

  it.effect(
    "ignores a late steer.updated(pending) after chat.reply.publish already acknowledged the steer",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        const projectId = ProjectId.make("project:chat-late-pending");
        const threadId = ThreadId.make("thread:chat-late-pending");
        const runId = RunId.make("run:chat-late-pending:1");
        const nodeId = NodeId.make("node:chat-late-pending:1");
        const attemptId = RunAttemptId.make("attempt:chat-late-pending:1");
        const providerThreadId = ProviderThreadId.make("pthread:chat-late-pending");
        const providerTurnId = ProviderTurnId.make("pturn:chat-late-pending:1");
        const sessionId = ProviderSessionId.make("session:steer-order");
        const u1Id = MessageId.make("user:u1");
        const steerId = MessageId.make("user:steer-1");
        const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}r1`);
        const replyTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}r1`);
        const steerTurnItemId = idAllocator.derive.userTurnItem({ messageId: steerId });

        yield* createThreadWithActiveRun({
          threadId,
          projectId,
          chat: true,
          runId,
          nodeId,
          attemptId,
          providerThreadId,
          providerTurnId,
          sessionId,
          initialUserMessageId: u1Id,
        });
        yield* openLiveSession(threadId, sessionId, true);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-late-pending"),
          threadId,
          messageId: steerId,
          text: "Fast steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });

        // Model reads steer via conflict and replies BEFORE provider emits steer.updated(pending).
        yield* orchestrator.dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:reply-late-pending"),
          threadId,
          runId,
          nodeId,
          messageId: replyId,
          turnItemId: replyTurnItemId,
          after: chatUserMessageReceiptId(threadId, steerId),
          text: "Already handled your fast steer.",
          attachments: [],
        });

        // Late steer.updated(pending) arrives from adapter steerTurn.
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "pending",
          },
        });

        const steerAfter = yield* projections.getTurnItem({
          threadId,
          itemId: steerTurnItemId,
        });
        assert.equal(steerAfter?.status, "completed");
      }).pipe(Effect.provide(makeLayer("chat-late-pending"))),
  );

  it.effect(
    "does not dispatch a steer-follow-up run when steerTurn declines/misses after chat.reply.publish already answered the steer",
    () =>
      Effect.gen(function* () {
        let steerTurnCalls = 0;
        const result = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          const projectId = ProjectId.make("project:chat-steer-declined");
          const threadId = ThreadId.make("thread:chat-steer-declined");
          const runId = RunId.make("run:chat-steer-declined:1");
          const nodeId = NodeId.make("node:chat-steer-declined:1");
          const attemptId = RunAttemptId.make("attempt:chat-steer-declined:1");
          const providerThreadId = ProviderThreadId.make("pthread:chat-steer-declined");
          const providerTurnId = ProviderTurnId.make("pturn:chat-steer-declined:1");
          const sessionId = ProviderSessionId.make("session:steer-order");
          const u1Id = MessageId.make("user:u1");
          const steerId = MessageId.make("user:steer-1");
          const replyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}r1`);
          const replyTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}r1`);

          yield* createThreadWithActiveRun({
            threadId,
            projectId,
            chat: true,
            runId,
            nodeId,
            attemptId,
            providerThreadId,
            providerTurnId,
            sessionId,
            initialUserMessageId: u1Id,
          });
          yield* openLiveSession(threadId, sessionId, true);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:steer-declined"),
            threadId,
            messageId: steerId,
            text: "Steer answered before adapter ran",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: runId },
            createdBy: "user",
            creationSource: "web",
          });

          // Model answers steer via chat_reply before EffectWorker executes provider-turn.steer.
          yield* orchestrator.dispatch({
            type: "chat.reply.publish",
            commandId: CommandId.make("cmd:reply-declined"),
            threadId,
            runId,
            nodeId,
            messageId: replyId,
            turnItemId: replyTurnItemId,
            after: chatUserMessageReceiptId(threadId, steerId),
            text: "Already answered.",
            attachments: [],
          });

          // Now run the pending provider-turn.steer effect; adapter declines the steer.
          const drained = yield* effectWorker.drain();
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const pendingEffects = yield* outbox.listByCommandId(
            CommandId.make("cmd:steer-declined"),
          );
          const projection = yield* projections.getThreadProjection(threadId);
          return { drained, pendingEffects, projection, u1Id, steerId, replyId };
        }).pipe(
          Effect.provide(
            makeLayer("chat-steer-declined", {
              steerTurn: () =>
                Effect.suspend(() => {
                  steerTurnCalls += 1;
                  return Effect.fail(
                    new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                      driver,
                      providerThreadId: ProviderThreadId.make("pthread:chat-steer-declined"),
                      providerTurnId: ProviderTurnId.make("pturn:chat-steer-declined:1"),
                    }),
                  );
                }),
            }),
          ),
        );
        assert.isAtLeast(steerTurnCalls, 1);
        assert.isAtLeast(result.drained, 1);
        assert.deepEqual(
          result.pendingEffects.map((effect) => effect.status),
          ["succeeded"],
        );
        assert.equal(
          result.projection.runs.filter((run) => run.userMessageId === result.steerId).length,
          0,
        );
        assert.deepEqual(visibleMessageIds(result.projection.visibleTurnItems), [
          result.u1Id,
          result.steerId,
          result.replyId,
        ]);
      }),
  );

  it.effect(
    "preserves Classic (non-t3:chat) moveTurnItemToEnd behavior on steer.updated(completed, atPromptStart)",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        const projectId = ProjectId.make("project:classic-steer");
        const threadId = ThreadId.make("thread:classic-steer");
        const runId = RunId.make("run:classic-steer:1");
        const nodeId = NodeId.make("node:classic-steer:1");
        const attemptId = RunAttemptId.make("attempt:classic-steer:1");
        const providerThreadId = ProviderThreadId.make("pthread:classic-steer");
        const providerTurnId = ProviderTurnId.make("pturn:classic-steer:1");
        const sessionId = ProviderSessionId.make("session:steer-order");
        const u1Id = MessageId.make("user:u1");
        const steerId = MessageId.make("user:steer-classic");
        const steerTurnItemId = idAllocator.derive.userTurnItem({ messageId: steerId });

        yield* createThreadWithActiveRun({
          threadId,
          projectId,
          chat: false,
          runId,
          nodeId,
          attemptId,
          providerThreadId,
          providerTurnId,
          sessionId,
          initialUserMessageId: u1Id,
        });
        yield* openLiveSession(threadId, sessionId, false);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:classic-steer"),
          threadId,
          messageId: steerId,
          text: "Classic steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "pending",
          },
        });

        const rawAnswerId = MessageId.make("assistant:raw-1");
        const rawAnswerItemId = TurnItemId.make("turn-item:raw-1");
        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: rawAnswerItemId,
              threadId,
              runId,
              nodeId,
              providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: baseNow,
              completedAt: baseNow,
              updatedAt: baseNow,
              type: "assistant_message",
              messageId: rawAnswerId,
              text: "Pre-steer raw answer.",
              streaming: false,
              phase: "final_answer",
            },
          },
        });

        yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId,
            messageId: steerId,
            status: "completed",
            atPromptStart: true,
          },
        });

        const projection = yield* projections.getThreadProjection(threadId);
        const rawAnswerOrdinal = projection.turnItems.find(
          (item) => item.id === rawAnswerItemId,
        )!.ordinal;
        const steerOrdinal = projection.turnItems.find(
          (item) => item.id === steerTurnItemId,
        )!.ordinal;
        assert.isAbove(steerOrdinal, rawAnswerOrdinal);
        assert.deepEqual(visibleMessageIds(projection.visibleTurnItems), [
          u1Id,
          rawAnswerId,
          steerId,
        ]);
      }).pipe(Effect.provide(makeLayer("classic-steer-preserved"))),
  );
});
