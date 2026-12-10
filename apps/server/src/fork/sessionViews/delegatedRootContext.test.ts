import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CHAT_REPLY_MESSAGE_ID_PREFIX,
  CHAT_REPLY_TURN_ITEM_ID_PREFIX,
  CHAT_THREAD_TAG,
  DELEGATED_TASK_MESSAGE_ID_PREFIX,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  buildDelegatedRootContextBlock,
  formatRootConversationBlock,
  withDelegatedRootContextForProvider,
  withRemoteDelegatedRootContext,
} from "./delegatedRootContext.ts";

const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const projectId = ProjectId.make("project:root-ctx");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

let counter = 0;
const nextEventId = () => EventId.make(`event:root-ctx:${++counter}`);

const makeProjectionLayer = () =>
  ProjectionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  );

const makeThread = (input: {
  readonly id: ThreadId;
  readonly tags?: ReadonlyArray<string>;
  readonly parentThreadId?: ThreadId | null;
  readonly relationshipToParent?: "fork" | "subagent" | null;
  readonly rootThreadId?: ThreadId;
  readonly createdBy?: "user" | "agent";
  readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
}): OrchestrationV2AppThread => ({
  createdBy: input.createdBy ?? "user",
  creationSource: input.createdBy === "agent" ? "mcp" : "web",
  id: input.id,
  projectId,
  title: `Thread ${input.id}`,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.relationshipToParent ?? null,
    rootThreadId: input.rootThreadId ?? input.id,
  },
  forkedFrom: null,
  ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
  ...(input.tags === undefined ? {} : { tags: input.tags }),
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const baseTurnItem = (threadId: ThreadId, runId: RunId, ordinal: number, id: string) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const makeDelegatedMessage = (
  threadId: ThreadId,
  parentThreadId: ThreadId,
  includeRootContext?: false,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(`${DELEGATED_TASK_MESSAGE_ID_PREFIX}cmd-1`),
  threadId,
  runId: RunId.make("run:child-1"),
  nodeId: null,
  role: "user",
  text: "Subtask brief",
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: parentThreadId,
  ...(includeRootContext === false ? { includeRootContext: false as const } : {}),
  createdAt: now,
  updatedAt: now,
});

it.effect(
  "attaches root Classic web conversation across nested subagent hops and honors includeRootContext: false",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const rootId = ThreadId.make("thread:rc-classic-root");
      const childId = ThreadId.make("thread:rc-classic-child");
      const grandchildId = ThreadId.make("thread:rc-classic-grandchild");
      const run1 = RunId.make("run:rc-classic-1");

      const rootThread = makeThread({ id: rootId });
      const childThread = makeThread({
        id: childId,
        parentThreadId: rootId,
        relationshipToParent: "subagent",
        rootThreadId: rootId,
      });
      const grandchildThread = makeThread({
        id: grandchildId,
        parentThreadId: childId,
        relationshipToParent: "subagent",
        rootThreadId: rootId,
      });

      for (const thread of [rootThread, childThread, grandchildThread]) {
        yield* store.apply({
          id: nextEventId(),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        });
      }

      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: rootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(rootId, run1, 10, "item:rc-u1"),
          type: "user_message",
          messageId: MessageId.make("msg:rc-u1"),
          inputIntent: "turn_start",
          text: "Never remove the 5-minute check.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: rootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(rootId, run1, 20, "item:rc-silent"),
          type: "user_message",
          messageId: MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}wake`),
          inputIntent: "turn_start",
          text: "Internal wake noise",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: rootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(rootId, run1, 30, "item:rc-a1"),
          type: "assistant_message",
          messageId: MessageId.make("msg:rc-a1"),
          text: "Got it, keeping the 5-minute check.",
          streaming: false,
        },
      });

      const grandchildText = yield* withDelegatedRootContextForProvider({
        projectionStore: store,
        thread: grandchildThread,
        message: makeDelegatedMessage(grandchildId, childId),
        text: "Do narrow check",
      });
      assert.include(grandchildText, "Do narrow check");
      assert.include(
        grandchildText,
        `Root human conversation (thread "${rootId}"), for reference only.`,
      );
      assert.include(grandchildText, "<user>\nNever remove the 5-minute check.\n</user>");
      assert.include(
        grandchildText,
        "<assistant>\nGot it, keeping the 5-minute check.\n</assistant>",
      );
      assert.notInclude(grandchildText, "Internal wake noise");

      const optedOutText = yield* withDelegatedRootContextForProvider({
        projectionStore: store,
        thread: grandchildThread,
        message: makeDelegatedMessage(grandchildId, childId, false),
        text: "Do narrow check",
      });
      assert.strictEqual(optedOutText, "Do narrow check");

      const remoteText = yield* withRemoteDelegatedRootContext({
        projectionStore: store,
        parentThread: childThread,
        includeRootContext: undefined,
        task: "Remote subtask",
      });
      assert.include(remoteText, "Remote subtask");
      assert.include(remoteText, "Never remove the 5-minute check.");

      const remoteOptedOut = yield* withRemoteDelegatedRootContext({
        projectionStore: store,
        parentThread: childThread,
        includeRootContext: false,
        task: "Remote subtask",
      });
      assert.strictEqual(remoteOptedOut, "Remote subtask");
    }).pipe(Effect.provide(makeProjectionLayer())),
);

it.effect(
  "includes published replies on t3:chat roots and omits raw private assistant replies on external private-output roots",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const chatRootId = ThreadId.make("thread:rc-chat-root");
      const chatChildId = ThreadId.make("thread:rc-chat-child");
      const externalRootId = ThreadId.make("thread:rc-external-root");
      const externalChildId = ThreadId.make("thread:rc-external-child");
      const run1 = RunId.make("run:rc-surf-1");

      const chatRoot = makeThread({ id: chatRootId, tags: [CHAT_THREAD_TAG] });
      const chatChild = makeThread({
        id: chatChildId,
        parentThreadId: chatRootId,
        relationshipToParent: "subagent",
        rootThreadId: chatRootId,
      });
      const externalRoot = makeThread({ id: externalRootId, tags: ["discord"] });
      const externalChild = makeThread({
        id: externalChildId,
        parentThreadId: externalRootId,
        relationshipToParent: "subagent",
        rootThreadId: externalRootId,
      });

      for (const thread of [chatRoot, chatChild, externalRoot, externalChild]) {
        yield* store.apply({
          id: nextEventId(),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        });
      }

      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: chatRootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(chatRootId, run1, 10, "item:rc-chat-u1"),
          type: "user_message",
          messageId: MessageId.make("msg:rc-chat-u1"),
          inputIntent: "turn_start",
          text: "Use plain English.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: chatRootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(chatRootId, run1, 20, "item:rc-chat-raw"),
          type: "assistant_message",
          messageId: MessageId.make("msg:rc-chat-raw"),
          text: "Private internal scratchpad",
          streaming: false,
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: chatRootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(chatRootId, run1, 30, `${CHAT_REPLY_TURN_ITEM_ID_PREFIX}rc-1`),
          type: "assistant_message",
          messageId: MessageId.make(`${CHAT_REPLY_MESSAGE_ID_PREFIX}rc-1`),
          text: "Sure, using plain English.",
          streaming: false,
        },
      });

      const chatBlock = yield* buildDelegatedRootContextBlock(store, chatChild);
      assert.isNotNull(chatBlock);
      assert.include(chatBlock!, "<user>\nUse plain English.\n</user>");
      assert.include(chatBlock!, "<assistant>\nSure, using plain English.\n</assistant>");
      assert.notInclude(chatBlock!, "Private internal scratchpad");

      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: externalRootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(externalRootId, run1, 10, "item:rc-ext-u1"),
          type: "user_message",
          messageId: MessageId.make("msg:rc-ext-u1"),
          inputIntent: "turn_start",
          text: "Your raw output stays private; reply via bridge.\n\nKeep the existing API.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: externalRootId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(externalRootId, run1, 20, "item:rc-ext-a1"),
          type: "assistant_message",
          messageId: MessageId.make("msg:rc-ext-a1"),
          text: "Private assistant monologue never shown to user.",
          streaming: false,
        },
      });

      const externalBlock = yield* buildDelegatedRootContextBlock(store, externalChild);
      assert.isNotNull(externalBlock);
      assert.include(externalBlock!, "Keep the existing API.");
      assert.notInclude(externalBlock!, "Private assistant monologue never shown to user.");
      assert.notInclude(externalBlock!, "<assistant>");
    }).pipe(Effect.provide(makeProjectionLayer())),
);

it("caps long root conversations while preserving initial opener and latest messages", () => {
  const rootId = ThreadId.make("thread:rc-cap");
  const block = formatRootConversationBlock(
    rootId,
    [
      { role: "user", text: "OPENER_RULE: keep strict compatibility" },
      { role: "user", text: `MIDDLE_1 ${"m".repeat(400)}` },
      { role: "user", text: `MIDDLE_2 ${"n".repeat(400)}` },
      { role: "user", text: "LATEST_RULE: fail loud on compact files" },
    ],
    600,
  );
  assert.isNotNull(block);
  assert.isAtMost(block!.length, 600);
  assert.include(block!, "OPENER_RULE: keep strict compatibility");
  assert.include(block!, "LATEST_RULE: fail loud on compact files");
  assert.include(block!, "earlier message(s) omitted");
  assert.notInclude(block!, "MIDDLE_1");
});

it.effect(
  "preserves remote delegated child opener in messages view and forwards embedded root context to local grandchildren",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const remoteChildId = ThreadId.make("thread:rc-remote-child");
      const localGrandchildId = ThreadId.make("thread:rc-remote-grandchild");
      const run1 = RunId.make("run:rc-remote-1");

      const remoteChild = makeThread({
        id: remoteChildId,
        createdBy: "agent",
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:origin-a"),
          threadId: ThreadId.make("thread:origin-parent"),
          title: "Origin Parent",
        },
      });
      const localGrandchild = makeThread({
        id: localGrandchildId,
        createdBy: "agent",
        parentThreadId: remoteChildId,
        relationshipToParent: "subagent",
        rootThreadId: remoteChildId,
      });

      for (const thread of [remoteChild, localGrandchild]) {
        yield* store.apply({
          id: nextEventId(),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        });
      }

      const originRootBlock = formatRootConversationBlock(ThreadId.make("thread:origin-human"), [
        { role: "user", text: "Origin machine boundary: keep API stable." },
      ])!;
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: remoteChildId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(remoteChildId, run1, 10, "item:rc-remote-opener"),
          type: "user_message",
          messageId: MessageId.make("msg:rc-remote-opener"),
          inputIntent: "turn_start",
          text: `Implement remote slice.\n\n${originRootBlock}`,
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: remoteChildId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(remoteChildId, run1, 20, "item:rc-remote-reply"),
          type: "assistant_message",
          messageId: MessageId.make("msg:rc-remote-reply"),
          text: "Remote work done.",
          streaming: false,
        },
      });

      const page = yield* store.getTimelinePage(remoteChildId, { view: "messages", limit: 10 });
      assert.deepEqual(
        page.items.map((row) => row.item.type),
        ["user_message", "assistant_message"],
      );

      const grandchildBlock = yield* buildDelegatedRootContextBlock(store, localGrandchild);
      assert.strictEqual(grandchildBlock, originRootBlock);
    }).pipe(Effect.provide(makeProjectionLayer())),
);
