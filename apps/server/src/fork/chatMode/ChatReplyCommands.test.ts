import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CommandId,
  EventId,
  isChatThread,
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
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as ThreadForkService from "../../orchestration-v2/ThreadForkService.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { chatUserMessageReceiptId } from "./ChatReplyReceipt.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for chat command tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    McpProviderSessions.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ThreadForkService.layer,
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
};

const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");

const seedActiveRun = Effect.fn("chatReplyCommandsTest.seedActiveRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly nodeId: NodeId;
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly sessionId: ProviderSessionId;
  readonly status?: "running" | "completed" | "rolled_back";
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const userMessageId = MessageId.make(`user:${input.runId}`);
  yield* projections.apply({
    id: EventId.make(`evt:session:${input.runId}`),
    type: "provider-session.attached",
    threadId: input.threadId,
    occurredAt: now,
    payload: {
      id: input.sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`evt:pthread:${input.runId}`),
    type: "provider-thread.updated",
    threadId: input.threadId,
    occurredAt: now,
    payload: {
      id: input.providerThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: input.sessionId,
      appThreadId: input.threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native-chat", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: input.ordinal,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make(`evt:run:${input.runId}`),
    type: "run.created",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: input.runId,
      threadId: input.threadId,
      ordinal: input.ordinal,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: input.providerThreadId,
      userMessageId,
      rootNodeId: input.nodeId,
      activeAttemptId: input.attemptId,
      status: input.status ?? "running",
      requestedAt: now,
      startedAt: now,
      completedAt: input.status === "completed" || input.status === "rolled_back" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`evt:attempt:${input.runId}`),
    type: "run-attempt.created",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: input.attemptId,
      runId: input.runId,
      attemptOrdinal: 1,
      rootNodeId: input.nodeId,
      providerInstanceId: instanceId,
      providerThreadId: input.providerThreadId,
      providerTurnId: input.providerTurnId,
      reason: "initial",
      status: input.status === "completed" ? "completed" : "running",
      startedAt: now,
      completedAt: input.status === "completed" ? now : null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`evt:turn:${input.runId}`),
    type: "provider-turn.updated",
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: now,
    payload: {
      id: input.providerTurnId,
      providerThreadId: input.providerThreadId,
      nodeId: input.nodeId,
      runAttemptId: input.attemptId,
      nativeTurnRef: null,
      ordinal: input.ordinal,
      status: input.status === "completed" ? "completed" : "running",
      startedAt: now,
      completedAt: input.status === "completed" ? now : null,
    },
  });
});

it.effect(
  "accepts public chat:true thread.create, blocks mutating t3:chat via thread.tag.set, and inherits t3:chat on fork",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const forkService = yield* ThreadForkService.ThreadForkServiceV2;
      const projectId = ProjectId.make("project:chat-tags");
      const classicId = ThreadId.make("thread:classic-tags");
      const chatId = ThreadId.make("thread:chat-tags");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-classic"),
        threadId: classicId,
        projectId,
        title: "Classic Thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const classic = yield* projections.getThread(classicId);
      assert.isFalse(isChatThread(classic));

      const addReserved = yield* orchestrator
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("cmd:tag-add-reserved"),
          threadId: classicId,
          tag: CHAT_THREAD_TAG,
          tagged: true,
        })
        .pipe(Effect.flip);
      assert.equal(addReserved._tag, "OrchestratorCommandRejectedError");

      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("cmd:tag-add-normal"),
        threadId: classicId,
        tag: "ops",
        tagged: true,
      });
      assert.deepEqual((yield* projections.getThread(classicId)).tags, ["ops"]);

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-chat-public"),
        threadId: chatId,
        projectId,
        title: "Public Chat",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        chat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const chatThread = yield* projections.getThread(chatId);
      assert.isTrue(isChatThread(chatThread));
      assert.deepEqual(chatThread.tags, [CHAT_THREAD_TAG]);

      const removeReserved = yield* orchestrator
        .dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("cmd:tag-remove-reserved"),
          threadId: chatId,
          tag: CHAT_THREAD_TAG,
          tagged: false,
        })
        .pipe(Effect.flip);
      assert.equal(removeReserved._tag, "OrchestratorCommandRejectedError");
      assert.isTrue(isChatThread(yield* projections.getThread(chatId)));

      const forkPlan = yield* forkService.plan({
        sourceProjection: { thread: chatThread },
        sourceRun: null,
        sourceProviderThread: undefined,
        canonicalSourcePoint: { threadId: chatId },
        transferId: "transfer:chat-fork" as never,
        targetThreadId: ThreadId.make("thread:chat-fork"),
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
      });
      assert.isTrue(isChatThread(forkPlan.targetThread));
      assert.deepEqual(forkPlan.targetThread.tags, [CHAT_THREAD_TAG]);
    }).pipe(Effect.provide(makeLayer("chat-tags"))),
);

it.effect(
  "commits chat.reply.publish (multiple replies + attachments) and chat.reply.edit (editedAt + retained attachments)",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:chat-replies");
      const threadId = ThreadId.make("thread:chat-replies");
      const run1 = RunId.make("run:chat:1");
      const run2 = RunId.make("run:chat:2");
      const node1 = NodeId.make("node:chat:1");
      const node2 = NodeId.make("node:chat:2");
      const providerThreadId = ProviderThreadId.make("pthread:chat");
      const turn1 = ProviderTurnId.make("pturn:chat:1");
      const turn2 = ProviderTurnId.make("pturn:chat:2");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-chat-replies"),
        threadId,
        projectId,
        title: "Chat Replies",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        chat: true,
        createdBy: "user",
        creationSource: "web",
      });

      yield* seedActiveRun({
        threadId,
        runId: run1,
        ordinal: 1,
        nodeId: node1,
        attemptId: RunAttemptId.make("attempt:chat:1"),
        providerThreadId,
        providerTurnId: turn1,
        sessionId: ProviderSessionId.make("session:chat:1"),
      });

      const attachment = {
        type: "file" as const,
        id: ChatAttachmentId.make("thread-chat-replies-00000000-0000-0000-0000-000000000001-svg"),
        name: "diagram.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 64,
      };
      const firstId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}first`);
      const firstTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}first`);
      const secondId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}second`);
      const secondTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}second`);

      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-1"),
        threadId,
        runId: run1,
        nodeId: node1,
        messageId: firstId,
        turnItemId: firstTurnItemId,
        after: "none",
        text: "First reply",
        attachments: [attachment],
      });
      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-2"),
        threadId,
        runId: run1,
        nodeId: node1,
        messageId: secondId,
        turnItemId: secondTurnItemId,
        after: "none",
        text: "Second reply",
        attachments: [],
      });

      const afterPublish = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
      const firstMsg = afterPublish.messages.find((m) => m.id === firstId);
      const firstItem = afterPublish.turnItems.find((i) => i.id === firstTurnItemId);
      const secondItem = afterPublish.turnItems.find((i) => i.id === secondTurnItemId);

      expect(firstMsg).toMatchObject({
        id: firstId,
        role: "assistant",
        text: "First reply",
        streaming: false,
        attachments: [attachment],
      });
      expect(firstMsg?.editedAt).toBeUndefined();
      expect(firstItem).toMatchObject({
        id: firstTurnItemId,
        type: "assistant_message",
        messageId: firstId,
        status: "completed",
        text: "First reply",
        streaming: false,
        attachments: [attachment],
        runId: run1,
        nodeId: node1,
        providerThreadId,
        providerTurnId: turn1,
      });
      assert.isBelow(firstItem!.ordinal, secondItem!.ordinal);

      yield* seedActiveRun({
        threadId,
        runId: run2,
        ordinal: 2,
        nodeId: node2,
        attemptId: RunAttemptId.make("attempt:chat:2"),
        providerThreadId,
        providerTurnId: turn2,
        sessionId: ProviderSessionId.make("session:chat:2"),
      });

      yield* orchestrator.dispatch({
        type: "chat.reply.edit",
        commandId: CommandId.make("cmd:edit-1"),
        threadId,
        runId: run2,
        messageId: firstId,
        text: "First reply (edited)",
      });

      const afterEdit = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
      const editedMsg = afterEdit.messages.find((m) => m.id === firstId);
      const editedItem = afterEdit.turnItems.find((i) => i.id === firstTurnItemId);

      expect(editedMsg).toMatchObject({
        id: firstId,
        text: "First reply (edited)",
        attachments: [attachment],
      });
      assert.isString(editedMsg?.editedAt);
      expect(editedItem).toMatchObject({
        id: firstTurnItemId,
        text: "First reply (edited)",
        attachments: [attachment],
        editedAt: editedMsg?.editedAt,
      });

      const invalidEdit = yield* orchestrator
        .dispatch({
          type: "chat.reply.edit",
          commandId: CommandId.make("cmd:edit-non-chat"),
          threadId,
          runId: run2,
          messageId: MessageId.make("msg:raw-private"),
          text: "nope",
        })
        .pipe(Effect.flip);
      assert.equal(invalidEdit._tag, "OrchestratorCommandRejectedError");

      // C3: editing a reply whose owning run was rolled back is rejected.
      const rolledBackRunId = RunId.make("run:chat:rolled-back");
      const rolledBackNodeId = NodeId.make("node:chat:rolled-back");
      const rolledBackReplyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}rolled-back`);
      const rolledBackTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}rolled-back`);
      yield* seedActiveRun({
        threadId,
        runId: rolledBackRunId,
        ordinal: 3,
        nodeId: rolledBackNodeId,
        attemptId: RunAttemptId.make("attempt:chat:3"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("pturn:chat:3"),
        sessionId: ProviderSessionId.make("session:chat:3"),
      });
      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-before-rollback"),
        threadId,
        runId: rolledBackRunId,
        nodeId: rolledBackNodeId,
        messageId: rolledBackReplyId,
        turnItemId: rolledBackTurnItemId,
        after: "none",
        text: "Will be rolled back",
        attachments: [],
      });
      yield* seedActiveRun({
        threadId,
        runId: rolledBackRunId,
        ordinal: 3,
        nodeId: rolledBackNodeId,
        attemptId: RunAttemptId.make("attempt:chat:3"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("pturn:chat:3"),
        sessionId: ProviderSessionId.make("session:chat:3"),
        status: "rolled_back",
      });
      const rolledBackEdit = yield* orchestrator
        .dispatch({
          type: "chat.reply.edit",
          commandId: CommandId.make("cmd:edit-rolled-back"),
          threadId,
          runId: run2,
          messageId: rolledBackReplyId,
          text: "Should not resurrect rolled-back reply",
        })
        .pipe(Effect.flip);
      assert.equal(rolledBackEdit._tag, "OrchestratorCommandRejectedError");

      // C5: lock-checked expectedProviderSessionId rejects cleared or rotated sessions.
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const lockedReplyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}locked`);
      const lockedTurnItemId = TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}locked`);
      const rejectedNoSession = yield* orchestrator
        .dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:publish-no-session"),
          threadId,
          runId: run2,
          nodeId: node2,
          messageId: lockedReplyId,
          turnItemId: lockedTurnItemId,
          after: "none",
          text: "No active session",
          attachments: [],
          expectedProviderSessionId: "mcp-session-active",
        })
        .pipe(Effect.flip);
      assert.equal(rejectedNoSession._tag, "OrchestratorCommandRejectedError");

      yield* mcpSessions.set({
        environmentId: "env-chat-cmd" as never,
        threadId,
        providerSessionId: "mcp-session-active",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer active",
        browserToolsAvailable: false,
      });
      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-active-session"),
        threadId,
        runId: run2,
        nodeId: node2,
        messageId: lockedReplyId,
        turnItemId: lockedTurnItemId,
        after: "none",
        text: "Active session reply",
        attachments: [],
        expectedProviderSessionId: "mcp-session-active",
      });
      yield* mcpSessions.set({
        environmentId: "env-chat-cmd" as never,
        threadId,
        providerSessionId: "mcp-session-rotated",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer rotated",
        browserToolsAvailable: false,
      });
      const rejectedStaleEdit = yield* orchestrator
        .dispatch({
          type: "chat.reply.edit",
          commandId: CommandId.make("cmd:edit-stale-session"),
          threadId,
          runId: run2,
          messageId: lockedReplyId,
          text: "Stale session edit",
          expectedProviderSessionId: "mcp-session-active",
        })
        .pipe(Effect.flip);
      assert.equal(rejectedStaleEdit._tag, "OrchestratorCommandRejectedError");
    }).pipe(Effect.provide(makeLayer("chat-replies"))),
);

it.effect(
  "blocks chat.reply.publish on unread queued/steered user follow-ups, ignores hidden wakes and rolled-back/cancelled-queued runs, and emits zero events on conflict",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("project:chat-unread-cmd");
      const threadId = ThreadId.make("thread:chat-unread-cmd");
      const run1 = RunId.make("run:unread:1");
      const node1 = NodeId.make("node:unread:1");
      const providerThreadId = ProviderThreadId.make("pthread:unread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-chat-unread"),
        threadId,
        projectId,
        title: "Chat Unread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        chat: true,
        createdBy: "user",
        creationSource: "web",
      });
      yield* seedActiveRun({
        threadId,
        runId: run1,
        ordinal: 1,
        nodeId: node1,
        attemptId: RunAttemptId.make("attempt:unread:1"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("pturn:unread:1"),
        sessionId: ProviderSessionId.make("session:unread:1"),
      });

      const m1Id = MessageId.make("user:run:unread:1");
      const m1Receipt = chatUserMessageReceiptId(threadId, m1Id);
      yield* projections.apply({
        id: EventId.make("evt:msg:m1"),
        type: "message.updated",
        threadId,
        runId: run1,
        nodeId: node1,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:01.000Z"),
        payload: {
          id: m1Id,
          threadId,
          runId: run1,
          nodeId: node1,
          role: "user",
          text: "First human question",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:01.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:01.000Z"),
        },
      });

      // Hidden internal wake must NOT advance tip or block replies.
      yield* projections.apply({
        id: EventId.make("evt:msg:hidden"),
        type: "message.updated",
        threadId,
        runId: run1,
        nodeId: node1,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:02.000Z"),
        payload: {
          id: MessageId.make("user:hidden-wake"),
          threadId,
          runId: run1,
          nodeId: node1,
          role: "user",
          text: "Delegated task finished",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: run1,
            generation: 1,
            taskIds: [NodeId.make("task:1")],
          },
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:02.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:02.000Z"),
        },
      });

      // Rolled-back user message must NOT block replies.
      const rolledBackRunId = RunId.make("run:unread:rolled-back");
      yield* seedActiveRun({
        threadId,
        runId: rolledBackRunId,
        ordinal: 2,
        nodeId: NodeId.make("node:unread:rolled-back"),
        attemptId: RunAttemptId.make("attempt:unread:rolled-back"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("pturn:unread:rolled-back"),
        sessionId: ProviderSessionId.make("session:unread:rolled-back"),
        status: "rolled_back",
      });
      yield* projections.apply({
        id: EventId.make("evt:msg:rolled-back"),
        type: "message.updated",
        threadId,
        runId: rolledBackRunId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:03.000Z"),
        payload: {
          id: MessageId.make("user:rolled-back"),
          threadId,
          runId: rolledBackRunId,
          nodeId: null,
          role: "user",
          text: "Rolled back prompt",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:03.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:03.000Z"),
        },
      });

      // Cancelled unstarted queued run must NOT block replies.
      const cancelledQueuedRunId = RunId.make("run:unread:cancelled-queued");
      yield* projections.apply({
        id: EventId.make("evt:run:cancelled-queued"),
        type: "run.created",
        threadId,
        runId: cancelledQueuedRunId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:03.500Z"),
        payload: {
          id: cancelledQueuedRunId,
          threadId,
          ordinal: 3,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("user:cancelled-queued"),
          rootNodeId: NodeId.make("node:cancelled-queued"),
          activeAttemptId: null,
          status: "cancelled",
          requestedAt: DateTime.makeUnsafe("2026-12-01T12:00:03.500Z"),
          startedAt: null,
          completedAt: DateTime.makeUnsafe("2026-12-01T12:00:03.600Z"),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("evt:msg:cancelled-queued"),
        type: "message.updated",
        threadId,
        runId: cancelledQueuedRunId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:03.500Z"),
        payload: {
          id: MessageId.make("user:cancelled-queued"),
          threadId,
          runId: cancelledQueuedRunId,
          nodeId: null,
          role: "user",
          text: "Cancelled queued follow-up",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:03.500Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:03.500Z"),
        },
      });

      // Unknown `after` must fail WITHOUT leaking m1Receipt.
      const unknownErr = yield* orchestrator
        .dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:publish-unknown"),
          threadId,
          runId: run1,
          nodeId: node1,
          messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}unknown`),
          turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}unknown`),
          after: "m-000000000000",
          text: "Guess",
          attachments: [],
        })
        .pipe(Effect.flip);
      assert.equal(unknownErr._tag, "OrchestratorCommandRejectedError");
      assert.notInclude(String(unknownErr.cause), m1Receipt);

      // Valid tip m1Receipt succeeds despite hidden wake, rolled-back run, and cancelled queued run.
      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-m1"),
        threadId,
        runId: run1,
        nodeId: node1,
        messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}ok-1`),
        turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}ok-1`),
        after: m1Receipt,
        text: "Answering first question",
        attachments: [],
      });

      // Steered user follow-up arrives on the active run -> blocks stale m1Receipt.
      const steeredId = MessageId.make("user:steered-1");
      const steeredReceipt = chatUserMessageReceiptId(threadId, steeredId);
      yield* projections.apply({
        id: EventId.make("evt:msg:steered"),
        type: "message.updated",
        threadId,
        runId: run1,
        nodeId: node1,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:05.000Z"),
        payload: {
          id: steeredId,
          threadId,
          runId: run1,
          nodeId: node1,
          role: "user",
          text: "Wait, change approach",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:05.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:05.000Z"),
        },
      });

      // Queued user follow-up also arrives -> both appear in conflict, tip is queuedReceipt.
      const queuedRunId = RunId.make("run:unread:queued");
      const queuedId = MessageId.make("user:queued-1");
      const queuedReceipt = chatUserMessageReceiptId(threadId, queuedId);
      yield* projections.apply({
        id: EventId.make("evt:run:queued"),
        type: "run.created",
        threadId,
        runId: queuedRunId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:06.000Z"),
        payload: {
          id: queuedRunId,
          threadId,
          ordinal: 4,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: queuedId,
          rootNodeId: NodeId.make("node:queued"),
          activeAttemptId: null,
          status: "queued",
          requestedAt: DateTime.makeUnsafe("2026-12-01T12:00:06.000Z"),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("evt:msg:queued"),
        type: "message.updated",
        threadId,
        runId: queuedRunId,
        occurredAt: DateTime.makeUnsafe("2026-12-01T12:00:06.000Z"),
        payload: {
          id: queuedId,
          threadId,
          runId: queuedRunId,
          nodeId: null,
          role: "user",
          text: "And also add tests",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-01T12:00:06.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-01T12:00:06.000Z"),
        },
      });

      const blockedReplyId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}blocked`);
      const conflictErr = yield* orchestrator
        .dispatch({
          type: "chat.reply.publish",
          commandId: CommandId.make("cmd:publish-stale"),
          threadId,
          runId: run1,
          nodeId: node1,
          messageId: blockedReplyId,
          turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}blocked`),
          after: m1Receipt,
          text: "Stale draft",
          attachments: [],
        })
        .pipe(Effect.flip);
      assert.equal(conflictErr._tag, "OrchestratorCommandRejectedError");
      const conflictText = String(conflictErr.cause);
      assert.include(conflictText, `[${steeredReceipt}] user: Wait, change approach`);
      assert.include(conflictText, `[${queuedReceipt}] user: And also add tests`);
      assert.include(conflictText, "stale");
      assert.include(conflictText, `Latest user msg_id: ${queuedReceipt}`);
      assert.isBelow(
        conflictText.indexOf("And also add tests"),
        conflictText.indexOf("Your previous draft is now stale"),
      );
      assert.isBelow(
        conflictText.indexOf("Your previous draft is now stale"),
        conflictText.indexOf(`Latest user msg_id: ${queuedReceipt}`),
      );

      // Zero events emitted for the blocked reply.
      const afterConflict = yield* projections.getThreadRecords(threadId, [
        "messages",
        "turnItems",
      ]);
      assert.isUndefined(afterConflict.messages.find((m) => m.id === blockedReplyId));

      // Re-publishing with latest queuedReceipt succeeds.
      const revisedId = MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}revised`);
      yield* orchestrator.dispatch({
        type: "chat.reply.publish",
        commandId: CommandId.make("cmd:publish-revised"),
        threadId,
        runId: run1,
        nodeId: node1,
        messageId: revisedId,
        turnItemId: TurnItemId.make(`${CHAT_REPLY_TURN_ITEM_ID_PREFIX}revised`),
        after: queuedReceipt,
        text: "Updated reply addressing both follow-ups",
        attachments: [],
      });
      const afterRevised = yield* projections.getThreadRecords(threadId, ["messages"]);
      assert.isDefined(afterRevised.messages.find((m) => m.id === revisedId));
    }).pipe(Effect.provide(makeLayer("chat-unread-cmd"))),
);

it.effect("sets chatMode on RuntimePolicyV2 only for t3:chat threads", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const baseThread = {
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: ThreadId.make("thread:policy-check"),
      projectId: ProjectId.make("project:policy-check"),
      title: "Policy check",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: "/repo/worktree",
      activeProviderThreadId: null,
      pullRequests: [],
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread:policy-check"),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    const classicPolicy = yield* policy.resolve({ thread: baseThread, modelSelection });
    assert.isUndefined(classicPolicy.chatMode);

    const chatPolicy = yield* policy.resolve({
      thread: { ...baseThread, tags: [CHAT_THREAD_TAG] },
      modelSelection,
    });
    assert.equal(chatPolicy.chatMode, true);
  }).pipe(
    Effect.provide(
      RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedNone,
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            ServerSettings.layerTest(),
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
            }),
            AgentSourceControlEnvironment.layerNone,
          ),
        ),
      ),
    ),
  ),
);
