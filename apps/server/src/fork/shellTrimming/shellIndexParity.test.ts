import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isListedThreadLineage, isLiveSubagentShell } from "@t3tools/contracts/orchestrationV2";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { loadSubscriberShellSnapshot } from "../../orchestration-v2/ShellStream.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

const assertShellIndexCoversShells = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* store.getShellSnapshot();
  const shells = snapshot.threads;
  const index = yield* store.listActiveShellIndex();
  const { tracer, statements, queryTransactions } = traceSqlStatements();
  const activity = yield* store.getAgentAwarenessSnapshot().pipe(Effect.withTracer(tracer));
  const awareness = (thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"]) =>
    projectThreadAwarenessV2({
      environmentId: EnvironmentId.make("test"),
      project: { title: "Test" },
      thread,
    });
  assert.deepEqual(
    activity.threads.map(awareness),
    shells.filter((thread) => isListedThreadLineage(thread.lineage)).map(awareness),
  );
  assert.deepEqual(
    activity.threads.map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
    shells
      .filter((thread) => isListedThreadLineage(thread.lineage))
      .map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
  );
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));
  assert.isTrue(queryTransactions.every((transaction) => transaction !== null));
  assert.equal(new Set(queryTransactions).size, 1);
  for (const shell of [...shells, ...snapshot.archivedThreads]) {
    const targeted = yield* store
      .getAgentAwarenessSnapshot(shell.id)
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(targeted.threads.map(awareness), [awareness(shell)]);
    assert.deepEqual(targeted.threads[0]?.archivedAt, shell.archivedAt);
  }
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));

  const iso = (value: DateTime.Utc | null | undefined) =>
    value == null ? null : DateTime.formatIso(value);
  const trimmed = (
    row: Pick<
      ProjectionStore.ActiveShellIndexEntry,
      | "id"
      | "projectId"
      | "lineage"
      | "settledOverride"
      | "settledAt"
      | "pinnedAt"
      | "pinOrderKey"
      | "snoozedUntil"
    >,
  ) => ({
    id: row.id,
    projectId: row.projectId,
    lineage: row.lineage,
    settledOverride: row.settledOverride,
    settledAt: iso(row.settledAt),
    pinnedAt: iso(row.pinnedAt),
    pinOrderKey: row.pinOrderKey ?? null,
    snoozedUntil: iso(row.snoozedUntil),
  });
  assert.deepEqual(index.map(trimmed), shells.map(trimmed));
  shells.forEach((shell, position) => {
    if (isLiveSubagentShell(shell)) assert.isTrue(index[position]?.mayBeLive, shell.id);
  });
});

it.effect(
  "listActiveShellIndex marks threads with owed local delegate completions as mayBeLive using the covering index",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-10T12:00:00.000Z");
      const projectId = ProjectId.make("project:owed-delivery-index");
      const rootId = ThreadId.make("thread:owed-delivery:root");
      yield* store.apply({
        id: EventId.make("event:owed-delivery:root"),
        type: "thread.created",
        threadId: rootId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: rootId,
          projectId,
          title: "Root",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: rootId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      for (const deliveryState of ["claimed", "pending"] as const) {
        const threadId = ThreadId.make(`thread:owed-delivery:${deliveryState}`);
        const runId = RunId.make(`run:owed-delivery:${deliveryState}`);
        const rootNodeId = NodeId.make(`node:owed-delivery:root:${deliveryState}`);
        const taskId = NodeId.make(`node:owed-delivery:task:${deliveryState}`);
        yield* store.apply({
          id: EventId.make(`event:owed-delivery:thread:${deliveryState}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: threadId,
            projectId,
            title: `Subagent ${deliveryState}`,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: rootId,
              relationshipToParent: "subagent",
              rootThreadId: rootId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make(`event:owed-delivery:run:${deliveryState}`),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:owed-delivery:user:${deliveryState}`),
            rootNodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: {
                generation: 1,
                messageId: MessageId.make(`message:owed-delivery:wake:${deliveryState}`),
                taskIds: [taskId],
              },
            },
          },
        });
        yield* store.apply({
          id: EventId.make(`event:owed-delivery:task:${deliveryState}`),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId,
            runId,
            parentNodeId: rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Finish work",
            title: "Child work",
            model: null,
            completionDelivery: { state: deliveryState, observedByRunId: null },
            status: "completed",
            result: "done",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make(`event:owed-delivery:item:${deliveryState}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:owed-delivery:${deliveryState}`),
            threadId,
            runId,
            nodeId: taskId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "subagent",
            status: "completed",
            title: "Child work",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            subagentId: taskId,
            origin: "app_owned",
            driver,
            providerInstanceId,
            childThreadId: null,
            prompt: "Finish work",
            result: "done",
          },
        });
      }

      const { statements, tracer } = traceSqlStatements();
      const index = yield* store.listActiveShellIndex().pipe(Effect.withTracer(tracer));
      for (const deliveryState of ["claimed", "pending"] as const) {
        const threadId = ThreadId.make(`thread:owed-delivery:${deliveryState}`);
        const shell = yield* store.getThreadShell(threadId);
        assert.isNotNull(shell);
        assert.isTrue(isLiveSubagentShell(shell!));
        const entry = index.find((candidate) => candidate.id === threadId);
        assert.isTrue(entry?.mayBeLive, `expected mayBeLive for ${deliveryState} owed delivery`);
      }
      yield* assertShellIndexCoversShells();

      const indexQuery = statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_threads t"),
      );
      assert.isDefined(indexQuery);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${indexQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(
        plan,
        "COVERING INDEX orchestration_v2_projection_subagents_owed_delivery_idx",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "listActiveShellIndex and listOlderSettledThreads keep settled workflowStep threads consistent",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:workflow-step-consistency");
      const atDay = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, day));
      const createSettled = (name: string, day: number, workflowStep = false) => {
        const threadId = ThreadId.make(`thread:wf:${name}`);
        return store.apply({
          id: EventId.make(`event:wf:${name}`),
          type: "thread.created",
          threadId,
          occurredAt: atDay(day),
          payload: {
            createdBy: workflowStep ? "agent" : "user",
            creationSource: workflowStep ? "server" : "web",
            id: threadId,
            projectId,
            title: name,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
              ...(workflowStep ? { workflowStep: true } : {}),
            },
            forkedFrom: null,
            createdAt: atDay(day),
            updatedAt: atDay(day),
            archivedAt: null,
            settledOverride: "settled",
            settledAt: atDay(day),
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      };

      for (let day = 2; day <= 27; day += 1) {
        yield* createSettled(`listed-${day}`, day);
      }
      yield* createSettled("step-old", 1, true);

      const index = yield* store.listActiveShellIndex();
      const wfEntry = index.find((entry) => entry.id === ThreadId.make("thread:wf:step-old"));
      assert.equal(wfEntry?.lineage.workflowStep, true);
      yield* assertShellIndexCoversShells();

      const { snapshot } = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: store.listActiveShellIndex(),
        readThreads: (threadIds) =>
          store.readShellSnapshot({
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: Effect.succeed([]),
        latestSequence: Effect.succeed(1),
        options: {
          omitIdleSubagents: true,
          omitOlderSettled: true,
        },
      });
      assert.isDefined(snapshot.olderSettled);
      assert.deepEqual(snapshot.olderSettled!.counts, [{ projectId, count: 1 }]);
      const pagedCounts = yield* store.listOlderSettledThreads({
        before: { settledAt: snapshot.olderSettled!.before },
        limit: 0,
      });
      assert.deepEqual(pagedCounts.counts, snapshot.olderSettled!.counts);
      const pagedRows = yield* store.listOlderSettledThreads({
        before: { settledAt: snapshot.olderSettled!.before },
        limit: 10,
      });
      assert.deepEqual(pagedRows.threadIds, [ThreadId.make("thread:wf:listed-2")]);
    }).pipe(Effect.provide(layerTest)),
);
