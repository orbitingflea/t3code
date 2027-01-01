import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { DELEGATED_TASK_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/sessionViews";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/threadSendOptions";
import { WHILE_IDLE_COMPACTION_ID_PREFIX } from "@t3tools/contracts/fork/idleCompactionLevels";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  makeSessionViewAppThread as makeThreadPayload,
  makeSessionViewBaseTurnItem as baseTurnItem,
  SESSION_VIEW_TEST_NOW as now,
} from "./sessionView.testkit.ts";

const makeProjectionLayer = () =>
  ProjectionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  );

let eventCounter = 0;
const nextEventId = () => EventId.make(`event:sv:${++eventCounter}`);

const applyMessagePair = (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly ordinal: number;
    readonly itemId: string;
    readonly messageId: MessageId;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdBy?: OrchestrationV2ConversationMessage["createdBy"];
    readonly creationSource?: OrchestrationV2ConversationMessage["creationSource"];
    readonly senderThreadId?: ThreadId;
    readonly linkedSender?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly idleCompaction?: OrchestrationV2ConversationMessage["idleCompaction"];
    readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
    readonly occurredAt?: DateTime.Utc;
  },
) => {
  const createdBy = input.createdBy ?? (input.role === "assistant" ? "agent" : "user");
  const creationSource = input.creationSource ?? (input.role === "assistant" ? "provider" : "web");
  const at = input.occurredAt ?? now;
  const message: OrchestrationV2ConversationMessage = {
    id: input.messageId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    role: input.role,
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy,
    creationSource,
    ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
    ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "assistant"
      ? {
          ...baseTurnItem(input.threadId, input.runId, input.ordinal, input.itemId),
          type: "assistant_message",
          messageId: input.messageId,
          text: input.text,
          streaming: false,
        }
      : {
          ...baseTurnItem(input.threadId, input.runId, input.ordinal, input.itemId),
          type: "user_message",
          messageId: input.messageId,
          inputIntent: "turn_start",
          text: input.text,
          attachments: [],
          createdBy,
          creationSource,
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
        };
  return Effect.gen(function* () {
    yield* store.apply({
      id: nextEventId(),
      type: "message.updated",
      threadId: input.threadId,
      runId: input.runId,
      occurredAt: at,
      payload: message,
    });
    yield* store.apply({
      id: nextEventId(),
      type: "turn-item.updated",
      threadId: input.threadId,
      runId: input.runId,
      occurredAt: at,
      payload: turnItem,
    });
  });
};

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

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 10,
        itemId: "item:human-1",
        messageId: MessageId.make("msg:human-1"),
        role: "user",
        text: "Keep 5-minute polling.",
      });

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

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 40,
        itemId: "item:silent-1",
        messageId: MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}wake-1`),
        role: "user",
        text: "Unread inbox wake.",
        createdBy: "agent",
        creationSource: "mcp",
      });

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 50,
        itemId: "item:compact-1",
        messageId: MessageId.make(`${WHILE_IDLE_COMPACTION_ID_PREFIX}1`),
        role: "user",
        text: "/compact",
        idleCompaction: "onReturn",
        createdBy: "system",
        creationSource: "server",
      });

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 60,
        itemId: "item:completion-1",
        messageId: MessageId.make("msg:delegated-done-1"),
        role: "user",
        text: "Delegated task finished.",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: run1,
          generation: 1,
          taskIds: [NodeId.make("node:child-1")],
        },
      });

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 65,
        itemId: "item:linked-1",
        messageId: MessageId.make("msg:linked-1"),
        role: "user",
        text: "Linked peer message.",
        linkedSender: {
          environmentId: EnvironmentId.make("env:peer-1"),
          threadId: ThreadId.make("thread:peer-1"),
          title: "Peer thread",
        },
      });

      yield* applyMessagePair(store, {
        threadId: classicId,
        runId: run1,
        ordinal: 70,
        itemId: "item:asst-1",
        messageId: MessageId.make("msg:asst-1"),
        role: "assistant",
        text: "Understood, keeping 5-minute polling.",
      });

      const messagesPage = yield* store.getTimelinePage(classicId, {
        view: "session_messages",
        limit: 50,
      });
      assert.strictEqual(messagesPage.totalItems, 8);
      assert.deepStrictEqual(
        messagesPage.items.map((row) => [row.sourceItemId, row.position]),
        [
          [TurnItemId.make("item:human-1"), 0],
          [TurnItemId.make("item:asst-1"), 7],
        ],
      );

      const tracePage = yield* store.getTimelinePage(classicId, {
        view: "trace",
        limit: 50,
      });
      assert.strictEqual(tracePage.totalItems, 8);
      assert.deepStrictEqual(
        tracePage.items.map((row) => row.sourceItemId),
        [
          TurnItemId.make("item:human-1"),
          TurnItemId.make("item:cmd-1"),
          TurnItemId.make("item:silent-1"),
          TurnItemId.make("item:compact-1"),
          TurnItemId.make("item:completion-1"),
          TurnItemId.make("item:linked-1"),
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

      yield* applyMessagePair(store, {
        threadId: subagentId,
        runId: subRun1,
        ordinal: 5,
        itemId: "item:sub-scheduled",
        messageId: MessageId.make("msg:sub-scheduled"),
        role: "user",
        text: "Scheduled cron trigger.",
        createdBy: "agent",
        creationSource: "server",
        scheduledTaskId: ScheduledTaskId.make("task:sub-1"),
      });

      yield* applyMessagePair(store, {
        threadId: subagentId,
        runId: subRun1,
        ordinal: 10,
        itemId: "item:sub-opener",
        messageId: MessageId.make(`${DELEGATED_TASK_MESSAGE_ID_PREFIX}cmd-1`),
        role: "user",
        text: "Implement feature X.",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: classicId,
      });

      yield* applyMessagePair(store, {
        threadId: subagentId,
        runId: subRun1,
        ordinal: 20,
        itemId: "item:sub-silent",
        messageId: MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}sub-wake`),
        role: "user",
        text: "Silent wake",
        createdBy: "agent",
        creationSource: "mcp",
      });

      const subMessages = yield* store.getTimelinePage(subagentId, {
        view: "session_messages",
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

      yield* applyMessagePair(store, {
        threadId: tid,
        runId: run1,
        ordinal: 10,
        itemId: "item:todo-user",
        messageId: MessageId.make("msg:sv-todo-user"),
        role: "user",
        text: "Do the checklist",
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
      yield* applyMessagePair(store, {
        threadId: tid,
        runId: run1,
        ordinal: 30,
        itemId: "item:todo-asst",
        messageId: MessageId.make("msg:sv-todo-asst"),
        role: "assistant",
        text: "Done.",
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
        yield* applyMessagePair(store, {
          threadId: tid,
          runId,
          ordinal: ordinal * 100 + 1,
          itemId: `item:${label}-user`,
          messageId: MessageId.make(`msg:${label}-u`),
          role: "user",
          text: `${label} prompt`,
          occurredAt: now,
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
        yield* applyMessagePair(store, {
          threadId: tid,
          runId,
          ordinal: ordinal * 100 + 3,
          itemId: `item:${label}-asst`,
          messageId: MessageId.make(`msg:${label}-a`),
          role: "assistant",
          text: `${label} reply`,
          occurredAt: now,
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
        view: "session_messages",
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

it.effect("session messages show what the user heard of spoken replies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const tid = ThreadId.make("thread:sv-spoken");
    const run = RunId.make("run:sv-spoken");
    yield* store.apply({
      id: nextEventId(),
      type: "thread.created",
      threadId: tid,
      occurredAt: now,
      payload: makeThreadPayload({ id: tid }),
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${run}, ${tid}, 1, 'codex', 'completed', '2026-08-04T12:00:00.000Z', '{}')
    `;
    yield* applyMessagePair(store, {
      threadId: tid,
      runId: run,
      ordinal: 1,
      itemId: "item:question",
      messageId: MessageId.make("msg:question"),
      role: "user",
      text: "Is it done?",
    });
    const text = "It is done. The tests passed.";
    const spoken = (status: "completed" | "interrupted", heardCount: number) => ({
      spokenMessage: {
        status,
        text,
        heardCount,
        totalSentences: 2,
        cutoffCharIndex: [0, "It is done.".length, text.length][heardCount],
      },
      message: "Spoken.",
    });
    const speech = (
      ordinal: number,
      id: string,
      fields: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>>,
    ) =>
      store.apply({
        id: nextEventId(),
        type: "turn-item.updated",
        threadId: tid,
        runId: run,
        occurredAt: now,
        payload: {
          ...baseTurnItem(tid, run, ordinal, id),
          type: "dynamic_tool",
          toolName: "t3-code.voice_speak",
          input: { text },
          ...fields,
        },
      });
    // The fast agent's speech is a reply to the message it answers.
    yield* speech(2, "item:fast", {
      parentItemId: TurnItemId.make("item:question"),
      toolName: "mcp__t3-code__voice_speak",
      output: spoken("completed", 2),
    });
    yield* speech(3, "item:bash", { toolName: "bash", output: "ok" });
    yield* speech(4, "item:cut", { output: JSON.stringify(spoken("interrupted", 1)) });
    yield* speech(5, "item:unheard", { output: JSON.stringify(spoken("interrupted", 0)) });
    yield* speech(6, "item:rejected", { status: "failed", output: "The user is speaking." });
    yield* speech(7, "item:speaking", { status: "running", completedAt: null });

    const read = (options: Partial<ProjectionStore.ProjectionTimelinePageOptions>, id = tid) =>
      store.getTimelinePage(id, { view: "session_messages", limit: 10, ...options });
    const shown = (page: ProjectionStore.ProjectionTimelinePage) =>
      page.items.map(({ position, item }) => [
        position,
        item.type,
        item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
      ]);
    const question = [0, "user_message", "Is it done?"];
    const fast = [1, "assistant_message", text];
    const cut = [3, "assistant_message", "It is done."];

    assert.deepStrictEqual(shown(yield* read({})), [question, fast, cut]);
    assert.deepStrictEqual(shown(yield* read({ runId: run })), [question, fast, cut]);
    const latest = yield* read({ beforePosition: Number.POSITIVE_INFINITY, limit: 1 });
    assert.deepStrictEqual(shown(latest), [cut]);
    assert.isTrue(latest.hasEarlier);
    const second = yield* read({ afterPosition: 0, limit: 1 });
    assert.deepStrictEqual(shown(second), [fast]);
    assert.isTrue(second.hasMore);
    // A long item is read on by its ID, which must continue the same text.
    assert.deepStrictEqual(shown(yield* read({ itemId: TurnItemId.make("item:cut") })), [cut]);

    const trace = yield* store.getTimelinePage(tid, { view: "trace", limit: 10 });
    assert.deepStrictEqual(
      trace.items.slice(1).map((row) => row.item.type),
      Array.from({ length: 6 }, () => "dynamic_tool"),
    );

    const forkId = ThreadId.make("thread:sv-spoken-fork");
    yield* store.apply({
      id: nextEventId(),
      type: "thread.created",
      threadId: forkId,
      occurredAt: now,
      payload: {
        ...makeThreadPayload({ id: forkId, parentThreadId: tid, relationshipToParent: "fork" }),
        forkedFrom: { type: "run", threadId: tid, runId: run },
      },
    });
    assert.deepStrictEqual(shown(yield* read({}, forkId)), [question, fast, cut]);
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layerDigest),
      ),
    ),
  ),
);
