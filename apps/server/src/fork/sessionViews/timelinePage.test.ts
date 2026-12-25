import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { DELEGATED_TASK_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/sessionViews";
import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/threadSendOptions";
import { WHILE_IDLE_COMPACTION_ID_PREFIX } from "@t3tools/contracts/fork/idleCompactionLevels";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Statement from "effect/sql/Statement";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
const projectId = ProjectId.make("project:session-views");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

const makeProjectionLayer = () =>
  ProjectionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  );

let eventCounter = 0;
const nextEventId = () => EventId.make(`event:sv:${++eventCounter}`);

const makeThreadPayload = (input: {
  readonly id: ThreadId;
  readonly tags?: ReadonlyArray<string>;
  readonly parentThreadId?: ThreadId | null;
  readonly relationshipToParent?: "fork" | "subagent" | null;
  readonly rootThreadId?: ThreadId;
}) => ({
  createdBy: "user" as const,
  creationSource: "web" as const,
  id: input.id,
  projectId,
  title: `Thread ${input.id}`,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.relationshipToParent ?? null,
    rootThreadId: input.rootThreadId ?? input.id,
  },
  forkedFrom: null,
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

it.effect(
  "Classic messages view filters internal noise while preserving subagent initial opener and unified positions",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const classicId = ThreadId.make("thread:sv-classic");
      const subagentId = ThreadId.make("thread:sv-subagent");
      const run1 = RunId.make("run:sv-1");
      const subRun1 = RunId.make("run:sv-sub-1");

      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: classicId,
        occurredAt: now,
        payload: makeThreadPayload({ id: classicId }),
      });

      const applyMessageAndItem = (
        threadId: ThreadId,
        runId: RunId,
        message: OrchestrationV2ConversationMessage,
        turnItem: OrchestrationV2TurnItem,
      ) =>
        Effect.gen(function* () {
          yield* store.apply({
            id: nextEventId(),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: message,
          });
          yield* store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: turnItem,
          });
        });

      const humanMsgId = MessageId.make("msg:human-1");
      yield* applyMessageAndItem(
        classicId,
        run1,
        {
          id: humanMsgId,
          threadId: classicId,
          runId: run1,
          nodeId: null,
          role: "user",
          text: "Keep 5-minute polling.",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(classicId, run1, 10, "item:human-1"),
          type: "user_message",
          messageId: humanMsgId,
          inputIntent: "turn_start",
          text: "Keep 5-minute polling.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      );

      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: classicId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(classicId, run1, 20, "item:reason-1"),
          type: "reasoning",
          text: "Private chain of thought",
          streaming: false,
        },
      });

      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: classicId,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(classicId, run1, 30, "item:cmd-1"),
          type: "command_execution",
          input: "echo hello",
          output: "hello\n",
          exitCode: 0,
        },
      });

      const silentId = MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}wake-1`);
      yield* applyMessageAndItem(
        classicId,
        run1,
        {
          id: silentId,
          threadId: classicId,
          runId: run1,
          nodeId: null,
          role: "user",
          text: "Unread inbox wake.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(classicId, run1, 40, "item:silent-1"),
          type: "user_message",
          messageId: silentId,
          inputIntent: "turn_start",
          text: "Unread inbox wake.",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        },
      );

      const compactId = MessageId.make(`${WHILE_IDLE_COMPACTION_ID_PREFIX}1`);
      yield* applyMessageAndItem(
        classicId,
        run1,
        {
          id: compactId,
          threadId: classicId,
          runId: run1,
          nodeId: null,
          role: "user",
          text: "/compact",
          attachments: [],
          streaming: false,
          idleCompaction: "onReturn",
          createdBy: "system",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(classicId, run1, 50, "item:compact-1"),
          type: "user_message",
          messageId: compactId,
          inputIntent: "turn_start",
          text: "/compact",
          attachments: [],
          idleCompaction: "onReturn",
          createdBy: "system",
          creationSource: "server",
        },
      );

      const completionId = MessageId.make("msg:delegated-done-1");
      yield* applyMessageAndItem(
        classicId,
        run1,
        {
          id: completionId,
          threadId: classicId,
          runId: run1,
          nodeId: null,
          role: "user",
          text: "Delegated task finished.",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: run1,
            generation: 1,
            taskIds: [NodeId.make("node:child-1")],
          },
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(classicId, run1, 60, "item:completion-1"),
          type: "user_message",
          messageId: completionId,
          inputIntent: "turn_start",
          text: "Delegated task finished.",
          attachments: [],
          createdBy: "user",
          creationSource: "server",
        },
      );

      const asstMsgId = MessageId.make("msg:asst-1");
      yield* applyMessageAndItem(
        classicId,
        run1,
        {
          id: asstMsgId,
          threadId: classicId,
          runId: run1,
          nodeId: null,
          role: "assistant",
          text: "Understood, keeping 5-minute polling.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(classicId, run1, 70, "item:asst-1"),
          type: "assistant_message",
          messageId: asstMsgId,
          text: "Understood, keeping 5-minute polling.",
          streaming: false,
        },
      );

      const messagesPage = yield* store.getTimelinePage(classicId, {
        view: "messages",
        limit: 50,
      });
      assert.strictEqual(messagesPage.totalItems, 7);
      assert.deepStrictEqual(
        messagesPage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:human-1"), 0],
          [TurnItemId.make("item:asst-1"), 6],
        ],
      );

      const tracePage = yield* store.getTimelinePage(classicId, {
        view: "trace",
        limit: 50,
      });
      assert.strictEqual(tracePage.totalItems, 7);
      assert.deepStrictEqual(
        tracePage.items.map((row) => row.sourceItemId),
        [
          TurnItemId.make("item:human-1"),
          TurnItemId.make("item:cmd-1"),
          TurnItemId.make("item:silent-1"),
          TurnItemId.make("item:compact-1"),
          TurnItemId.make("item:completion-1"),
          TurnItemId.make("item:asst-1"),
        ],
      );

      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: subagentId,
        occurredAt: now,
        payload: makeThreadPayload({
          id: subagentId,
          parentThreadId: classicId,
          relationshipToParent: "subagent",
          rootThreadId: classicId,
        }),
      });

      const openerMsgId = MessageId.make(`${DELEGATED_TASK_MESSAGE_ID_PREFIX}cmd-1`);
      yield* applyMessageAndItem(
        subagentId,
        subRun1,
        {
          id: openerMsgId,
          threadId: subagentId,
          runId: subRun1,
          nodeId: null,
          role: "user",
          text: "Implement feature X.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: classicId,
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(subagentId, subRun1, 10, "item:sub-opener"),
          type: "user_message",
          messageId: openerMsgId,
          inputIntent: "turn_start",
          text: "Implement feature X.",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: classicId,
        },
      );

      const subSilentId = MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}sub-wake`);
      yield* applyMessageAndItem(
        subagentId,
        subRun1,
        {
          id: subSilentId,
          threadId: subagentId,
          runId: subRun1,
          nodeId: null,
          role: "user",
          text: "Silent wake",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: now,
          updatedAt: now,
        },
        {
          ...baseTurnItem(subagentId, subRun1, 20, "item:sub-silent"),
          type: "user_message",
          messageId: subSilentId,
          inputIntent: "turn_start",
          text: "Silent wake",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        },
      );

      const subMessages = yield* store.getTimelinePage(subagentId, {
        view: "messages",
        limit: 20,
      });
      assert.deepStrictEqual(
        subMessages.items.map((row) => row.sourceItemId),
        [TurnItemId.make("item:sub-opener")],
      );
    }).pipe(Effect.provide(makeProjectionLayer())),
);

it.effect(
  "trace view omits todo_list items while preserving activity view and unified positions",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const tid = ThreadId.make("thread:sv-todo-omitted");
      const run1 = RunId.make("run:sv-todo-1");

      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: tid,
        occurredAt: now,
        payload: makeThreadPayload({ id: tid }),
      });

      const userMsgId = MessageId.make("msg:sv-todo-user");
      yield* store.apply({
        id: nextEventId(),
        type: "message.updated",
        threadId: tid,
        runId: run1,
        occurredAt: now,
        payload: {
          id: userMsgId,
          threadId: tid,
          runId: run1,
          nodeId: null,
          role: "user",
          text: "Do the checklist",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: tid,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(tid, run1, 10, "item:todo-user"),
          type: "user_message",
          messageId: userMsgId,
          inputIntent: "turn_start",
          text: "Do the checklist",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: tid,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(tid, run1, 20, "item:todo-running"),
          status: "running",
          completedAt: null,
          type: "todo_list",
          planId: PlanId.make("plan:sv-todo-1"),
          steps: [{ id: "step-1", text: "Pending step", status: "running" }],
        },
      });
      const asstMsgId = MessageId.make("msg:sv-todo-asst");
      yield* store.apply({
        id: nextEventId(),
        type: "message.updated",
        threadId: tid,
        runId: run1,
        occurredAt: now,
        payload: {
          id: asstMsgId,
          threadId: tid,
          runId: run1,
          nodeId: null,
          role: "assistant",
          text: "Done.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: tid,
        runId: run1,
        occurredAt: now,
        payload: {
          ...baseTurnItem(tid, run1, 30, "item:todo-asst"),
          type: "assistant_message",
          messageId: asstMsgId,
          text: "Done.",
          streaming: false,
        },
      });

      const tracePage = yield* store.getTimelinePage(tid, { view: "trace", limit: 20 });
      assert.strictEqual(tracePage.totalItems, 3);
      assert.deepStrictEqual(
        tracePage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:todo-user"), 0],
          [TurnItemId.make("item:todo-asst"), 2],
        ],
      );

      const activityPage = yield* store.getTimelinePage(tid, { view: "activity", limit: 20 });
      assert.deepStrictEqual(
        activityPage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:todo-user"), 0],
          [TurnItemId.make("item:todo-running"), 1],
          [TurnItemId.make("item:todo-asst"), 2],
        ],
      );

      const quietProbe = yield* store.getTimelinePage(tid, {
        view: "trace",
        afterPosition: 2,
        limit: 1,
      });
      assert.deepStrictEqual(quietProbe.items, []);
      assert.strictEqual(quietProbe.totalItems, 3);
      assert.strictEqual(quietProbe.hasMore, false);
      assert.strictEqual(quietProbe.hasEarlier, true);

      const afterUser = yield* store.getTimelinePage(tid, {
        view: "trace",
        afterPosition: 0,
        limit: 1,
      });
      assert.deepStrictEqual(
        afterUser.items.map((row) => [row.sourceItemId, row.position]),
        [[TurnItemId.make("item:todo-asst"), 2]],
      );
      assert.strictEqual(afterUser.hasMore, false);
      assert.strictEqual(afterUser.hasEarlier, true);

      const beforeAsst = yield* store.getTimelinePage(tid, {
        view: "trace",
        beforePosition: 2,
        limit: 1,
      });
      assert.deepStrictEqual(
        beforeAsst.items.map((row) => [row.sourceItemId, row.position]),
        [[TurnItemId.make("item:todo-user"), 0]],
      );
      assert.strictEqual(beforeAsst.hasMore, true);
      assert.strictEqual(beforeAsst.hasEarlier, false);
    }).pipe(Effect.provide(makeProjectionLayer())),
);

it.effect(
  "scopes trace, messages, and activity pages to a single runId without leaking other runs",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const tid = ThreadId.make("thread:run-scope");
      const run1 = RunId.make("run:scope-1");
      const run2 = RunId.make("run:scope-2");
      const run3 = RunId.make("run:scope-3");

      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: tid,
        occurredAt: now,
        payload: makeThreadPayload({ id: tid }),
      });

      for (const [ordinal, runId, label] of [
        [1, run1, "first"],
        [2, run2, "second"],
        [3, run3, "third"],
      ] as const) {
        const uMsg = MessageId.make(`msg:${label}-u`);
        const aMsg = MessageId.make(`msg:${label}-a`);
        yield* store.apply({
          id: nextEventId(),
          type: "message.updated",
          threadId: tid,
          runId,
          occurredAt: now,
          payload: {
            id: uMsg,
            threadId: tid,
            runId,
            nodeId: null,
            role: "user",
            text: `${label} prompt`,
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId: tid,
          runId,
          occurredAt: now,
          payload: {
            ...baseTurnItem(tid, runId, ordinal * 100 + 1, `item:${label}-user`),
            type: "user_message",
            messageId: uMsg,
            inputIntent: "turn_start",
            text: `${label} prompt`,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId: tid,
          runId,
          occurredAt: now,
          payload: {
            ...baseTurnItem(tid, runId, ordinal * 100 + 2, `item:${label}-reason`),
            type: "reasoning",
            text: `${label} thought`,
            streaming: false,
          },
        });
        yield* store.apply({
          id: nextEventId(),
          type: "message.updated",
          threadId: tid,
          runId,
          occurredAt: now,
          payload: {
            id: aMsg,
            threadId: tid,
            runId,
            nodeId: null,
            role: "assistant",
            text: `${label} reply`,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId: tid,
          runId,
          occurredAt: now,
          payload: {
            ...baseTurnItem(tid, runId, ordinal * 100 + 3, `item:${label}-asst`),
            type: "assistant_message",
            messageId: aMsg,
            text: `${label} reply`,
            streaming: false,
          },
        });
      }

      const traceFirst = yield* store.getTimelinePage(tid, {
        view: "trace",
        runId: run2,
        afterPosition: -1,
        limit: 1,
      });
      assert.strictEqual(traceFirst.totalItems, 3);
      assert.strictEqual(traceFirst.hasMore, true);
      assert.strictEqual(traceFirst.hasEarlier, false);
      assert.deepStrictEqual(
        traceFirst.items.map((row) => [row.sourceItemId, row.position]),
        [[TurnItemId.make("item:second-user"), 0]],
      );

      const traceSecond = yield* store.getTimelinePage(tid, {
        view: "trace",
        runId: run2,
        afterPosition: 0,
        limit: 10,
      });
      assert.strictEqual(traceSecond.totalItems, 3);
      assert.strictEqual(traceSecond.hasMore, false);
      assert.strictEqual(traceSecond.hasEarlier, true);
      assert.deepStrictEqual(
        traceSecond.items.map((row) => [row.sourceItemId, row.position]),
        [[TurnItemId.make("item:second-asst"), 2]],
      );

      const messagesPage = yield* store.getTimelinePage(tid, {
        view: "messages",
        runId: run2,
        limit: 10,
      });
      assert.strictEqual(messagesPage.totalItems, 3);
      assert.deepStrictEqual(
        messagesPage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:second-user"), 0],
          [TurnItemId.make("item:second-asst"), 2],
        ],
      );

      const activityPage = yield* store.getTimelinePage(tid, {
        view: "activity",
        runId: run2,
        afterPosition: -1,
        limit: 10,
      });
      assert.strictEqual(activityPage.totalItems, 3);
      assert.deepStrictEqual(
        activityPage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:second-user"), 0],
          [TurnItemId.make("item:second-reason"), 1],
          [TurnItemId.make("item:second-asst"), 2],
        ],
      );

      const missingRun = yield* store.getTimelinePage(tid, {
        view: "trace",
        runId: RunId.make("run:nonexistent"),
        afterPosition: -1,
        limit: 10,
      });
      assert.strictEqual(missingRun.totalItems, 0);
      assert.deepStrictEqual(missingRun.items, []);
      assert.strictEqual(missingRun.hasMore, false);
      assert.strictEqual(missingRun.hasEarlier, false);

      const wrongRunItem = yield* store.getTimelinePage(tid, {
        view: "activity",
        runId: run2,
        itemId: TurnItemId.make("item:first-asst"),
        limit: 1,
      });
      assert.strictEqual(wrongRunItem.totalItems, 3);
      assert.deepStrictEqual(wrongRunItem.items, []);

      const matchingRunItem = yield* store.getTimelinePage(tid, {
        view: "activity",
        runId: run2,
        itemId: TurnItemId.make("item:second-asst"),
        limit: 1,
      });
      assert.strictEqual(matchingRunItem.totalItems, 3);
      assert.deepStrictEqual(
        matchingRunItem.items.map((row) => [row.sourceItemId, row.position]),
        [[TurnItemId.make("item:second-asst"), 2]],
      );

      const statements: Array<string> = [];
      const traceLookahead = yield* store
        .getTimelinePage(tid, {
          view: "trace",
          afterPosition: -1,
          limit: 1,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile()[0]);
            return Effect.succeed(statement);
          }),
        );
      assert.strictEqual(traceLookahead.hasMore, true);
      assert.lengthOf(traceLookahead.items, 1);
      assert.isFalse(
        statements.some((query) => query.includes("payload_json") && query.includes("LIMIT ?")),
      );
    }).pipe(Effect.provide(makeProjectionLayer())),
);
