import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Command from "effect/cli/Command";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerOwnership from "../../serverOwnership.ts";
import * as ServerRuntimeState from "../../serverRuntimeState.ts";
import {
  pruneThreadsCommand,
  runPruneThreads,
  TopLevelThreadPruneLiveServerError,
} from "../topLevelThreadPrune/pruneThreadsCommand.ts";
import {
  executeTopLevelThreadPrune,
  planTopLevelThreadPrune,
} from "../topLevelThreadPrune/topLevelThreadPrune.ts";
import * as TopLevelThreadPruneHttp from "../topLevelThreadPrune/topLevelThreadPruneHttp.ts";
import { pruneWorkerThreadsCommand } from "./pruneWorkerThreadsCommand.ts";
import { getPrunedWorkerRecord } from "./sealedWorkerThreads.ts";
import {
  isThreadVerifiedAtSequence,
  readThreadEventSequence,
  readVerifiedPruneTargetsFile,
  VerifiedPruneTargetsError,
} from "./verifiedPruneTargets.ts";
import { planWorkerThreadPrune, pruneWorkerThreads } from "./workerThreadPrune.ts";

const makeMemoryLayer = () => {
  const layerDb = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    NodeCrypto.layer,
    NodeServices.layer,
  );
  const layerStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provideMerge(layerDb),
  );
  return Layer.mergeAll(
    EventSink.layer,
    ProjectionMaintenance.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
  ).pipe(Layer.provideMerge(layerStores));
};

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = "2026-11-10T12:00:00.000Z";
const OLD = "2026-10-20T12:00:00.000Z";
const provider = ProviderInstanceId.make("codex");

type Lineage = OrchestrationV2AppThread["lineage"];

const rootLineage = (id: string): Lineage => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make(id),
});

const childLineage = (
  parent: string,
  relationship: "subagent" | "fork",
  options?: { readonly root?: string; readonly sideChat?: boolean },
): Lineage => ({
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: relationship,
  rootThreadId: ThreadId.make(options?.root ?? parent),
  ...(options?.sideChat ? { sideChat: true } : {}),
});

function buildMessageEvent(
  id: string,
  ordinal: number,
  time: string,
  text = `hello ${ordinal}`,
): OrchestrationV2DomainEvent {
  const threadId = ThreadId.make(id);
  return {
    type: "message.updated",
    id: EventId.make(`event:${id}:msg:${ordinal}`),
    threadId,
    providerInstanceId: provider,
    occurredAt: at(time),
    payload: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(`message:${id}:${ordinal}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: at(time),
      updatedAt: at(time),
    },
  };
}

function buildDetachedEvent(id: string, seqKey: string, time: string): OrchestrationV2DomainEvent {
  return {
    type: "provider-session.detached",
    id: EventId.make(`event:${id}:detached:${seqKey}`),
    threadId: ThreadId.make(id),
    providerInstanceId: provider,
    occurredAt: at(time),
    payload: {
      providerSessionId: ProviderSessionId.make(`session:${id}:${seqKey}`),
      detachedAt: at(time),
      reason: "idle_cleanup",
    },
  };
}

function buildThreadEvents(
  id: string,
  options: {
    readonly lineage?: Lineage;
    readonly createdAt?: string;
    readonly lastActivity?: string;
    readonly runStatus?: OrchestrationV2Run["status"];
    readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
    readonly threadOverrides?: Partial<OrchestrationV2AppThread>;
  } = {},
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(id);
  const created = at(options.createdAt ?? OLD);
  const activity = options.lastActivity ?? OLD;
  const runId = RunId.make(`run:${id}`);
  const lineage = options.lineage ?? rootLineage(id);
  return [
    {
      type: "thread.created",
      id: EventId.make(`event:${id}:created`),
      threadId,
      occurredAt: created,
      payload: {
        createdBy: lineage.parentThreadId === null ? "user" : "agent",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:verified-prune"),
        title: `Title for ${id}`,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage,
        forkedFrom: options.forkedFrom ?? null,
        createdAt: created,
        updatedAt: created,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
        ...options.threadOverrides,
      },
    },
    {
      type: "run.created",
      id: EventId.make(`event:${id}:run`),
      threadId,
      runId,
      occurredAt: created,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}:1`),
        rootNodeId: null,
        activeAttemptId: null,
        status: options.runStatus ?? "completed",
        queuePosition: null,
        requestedAt: created,
        startedAt: created,
        completedAt: options.runStatus === "running" ? null : created,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    buildMessageEvent(id, 1, activity),
  ];
}

const seedEvents = Effect.fnUntraced(function* (
  threadId: string,
  commandKey: string,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sink = yield* EventSink.EventSinkV2;
  const tid = ThreadId.make(threadId);
  yield* sink.commitCommand({
    commandId: CommandId.make(`cmd:${commandKey}`),
    threadId: tid,
    commandType: "thread.create",
    acceptedAt: at(OLD),
    targetThreadIds: [tid],
    events,
    effects: [],
  });
});

const readDeletedAt = Effect.fnUntraced(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly deleted_at: string | null }>`
    SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  `;
  return rows[0]?.deleted_at ?? null;
});

const countMessages = Effect.fnUntraced(function* (threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
  `;
  return rows[0]?.count ?? 0;
});

describe("verifiedPruneTargets", () => {
  it.effect("reads valid JSON target files and rejects invalid inputs loudly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verified-targets-" });

        const validFile = path.join(dir, "valid.json");
        yield* fs.writeFileString(validFile, JSON.stringify({ "thread-a": 42, "thread-b": 0 }));
        const valid = yield* readVerifiedPruneTargetsFile(validFile);
        assert.equal(valid.size, 2);
        assert.equal(valid.get("thread-a"), 42);
        assert.equal(valid.get("thread-b"), 0);

        const emptyFile = path.join(dir, "empty.json");
        yield* fs.writeFileString(emptyFile, "{}");
        const empty = yield* readVerifiedPruneTargetsFile(emptyFile);
        assert.equal(empty.size, 0);

        const missingError = yield* Effect.flip(
          readVerifiedPruneTargetsFile(path.join(dir, "missing.json")),
        );
        assert.instanceOf(missingError, VerifiedPruneTargetsError);

        const invalidPayloads = [
          "not-json",
          "[]",
          "null",
          '{"t1": -1}',
          '{"t1": 1.5}',
          '{"t1": "10"}',
          '{"t1": true}',
          '{"": 1}',
          '{"  ": 1}',
        ];
        for (const [index, payload] of invalidPayloads.entries()) {
          const badFile = path.join(dir, `bad-${index}.json`);
          yield* fs.writeFileString(badFile, payload);
          const error = yield* Effect.flip(readVerifiedPruneTargetsFile(badFile));
          assert.instanceOf(error, VerifiedPruneTargetsError);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks exact stream head sequence with covering index lookup and catches pruned intermediate events",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedEvents("t-seq", "seed-seq", buildThreadEvents("t-seq"));

        const seqBefore = yield* readThreadEventSequence(sql, "t-seq");
        assert.isAbove(seqBefore, 0);
        assert.equal(yield* readThreadEventSequence(sql, "t-nonexistent"), 0);

        assert.isTrue(
          yield* isThreadVerifiedAtSequence(sql, "t-seq", new Map([["t-seq", seqBefore]])),
        );
        assert.isFalse(
          yield* isThreadVerifiedAtSequence(sql, "t-seq", new Map([["t-seq", seqBefore + 1]])),
        );
        assert.isFalse(yield* isThreadVerifiedAtSequence(sql, "t-seq", new Map()));
        assert.isTrue(yield* isThreadVerifiedAtSequence(sql, "t-seq", undefined));

        yield* seedEvents("t-seq", "msg-2", [buildMessageEvent("t-seq", 2, OLD)]);
        const msg2Seq = yield* readThreadEventSequence(sql, "t-seq");
        yield* seedEvents("t-seq", "detach-seq", [buildDetachedEvent("t-seq", "1", OLD)]);
        const detachedSeq = yield* readThreadEventSequence(sql, "t-seq");
        assert.isAbove(detachedSeq, msg2Seq);

        yield* sql`DELETE FROM orchestration_events WHERE sequence = ${msg2Seq}`;
        assert.equal(yield* readThreadEventSequence(sql, "t-seq"), detachedSeq);
        assert.isFalse(
          yield* isThreadVerifiedAtSequence(sql, "t-seq", new Map([["t-seq", seqBefore]])),
        );
        assert.isTrue(
          yield* isThreadVerifiedAtSequence(sql, "t-seq", new Map([["t-seq", detachedSeq]])),
        );

        yield* sql`ANALYZE`;
        const queryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT sequence
          FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${"t-seq"}
          ORDER BY stream_version DESC
          LIMIT 1
        `;
        assert.isTrue(
          queryPlan.some(
            (row) =>
              row.detail.includes("SEARCH") &&
              row.detail.includes("COVERING INDEX idx_orch_events_stream_version"),
          ),
          `Expected covering SEARCH via idx_orch_events_stream_version, got: ${JSON.stringify(queryPlan)}`,
        );
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "restricts worker thread pruning to allowlist and rechecks sequence in transaction",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(NOW)));
        const sql = yield* SqlClient.SqlClient;

        yield* seedEvents("t-parent", "seed-parent", buildThreadEvents("t-parent"));
        yield* seedEvents(
          "w-verified",
          "seed-w-verified",
          buildThreadEvents("w-verified", { lineage: childLineage("t-parent", "subagent") }),
        );
        yield* seedEvents(
          "w-unlisted",
          "seed-w-unlisted",
          buildThreadEvents("w-unlisted", { lineage: childLineage("t-parent", "subagent") }),
        );
        yield* seedEvents(
          "w-raced",
          "seed-w-raced",
          buildThreadEvents("w-raced", { lineage: childLineage("t-parent", "subagent") }),
        );
        yield* seedEvents(
          "w-parent-of-unlisted",
          "seed-w-p",
          buildThreadEvents("w-parent-of-unlisted", {
            lineage: childLineage("t-parent", "subagent"),
          }),
        );
        yield* seedEvents(
          "w-child-unlisted",
          "seed-w-c",
          buildThreadEvents("w-child-unlisted", {
            lineage: childLineage("w-parent-of-unlisted", "subagent", { root: "t-parent" }),
          }),
        );

        const seqVerified = yield* readThreadEventSequence(sql, "w-verified");
        const seqRaced = yield* readThreadEventSequence(sql, "w-raced");
        const seqParent = yield* readThreadEventSequence(sql, "w-parent-of-unlisted");

        const emptyPlan = yield* planWorkerThreadPrune({ idleDays: 1, verifiedTargets: new Map() });
        assert.deepEqual(emptyPlan.threadIds, []);
        assert.equal(emptyPlan.keptThreadCount, 0);

        const verifiedTargets = new Map([
          ["w-verified", seqVerified],
          ["w-raced", seqRaced],
          ["w-parent-of-unlisted", seqParent],
        ]);
        const plan = yield* planWorkerThreadPrune({ idleDays: 1, verifiedTargets });
        assert.deepEqual([...plan.threadIds].sort(), [
          ThreadId.make("w-raced"),
          ThreadId.make("w-verified"),
        ]);
        assert.equal(plan.keptThreadCount, 1);

        yield* seedEvents("w-raced", "race-w-raced", [buildMessageEvent("w-raced", 2, OLD)]);

        const result = yield* pruneWorkerThreads(plan).pipe(TestClock.withLive);
        assert.equal(result.prunedThreadCount, 1);
        assert.equal(result.skippedThreadCount, 1);

        assert.isNotNull(yield* getPrunedWorkerRecord(sql, "w-verified"));
        assert.equal(yield* countMessages("w-verified"), 0);
        assert.isNull(yield* getPrunedWorkerRecord(sql, "w-raced"));
        assert.equal(yield* countMessages("w-raced"), 2);
        assert.isNull(yield* getPrunedWorkerRecord(sql, "w-unlisted"));
        assert.equal(yield* countMessages("w-unlisted"), 1);
        assert.isNull(yield* getPrunedWorkerRecord(sql, "w-parent-of-unlisted"));
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "restricts top-level pruning including cascaded children and catches post-plan races",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(NOW)));
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        yield* seedEvents("t-ok", "seed-t-ok", buildThreadEvents("t-ok"));
        yield* seedEvents(
          "t-ok-child",
          "seed-t-ok-child",
          buildThreadEvents("t-ok-child", { lineage: childLineage("t-ok", "subagent") }),
        );
        yield* seedEvents(
          "t-snooze-expired",
          "seed-t-snooze",
          buildThreadEvents("t-snooze-expired", {
            threadOverrides: { snoozedUntil: at("2026-11-10T11:59:00.000Z") },
          }),
        );
        yield* seedEvents(
          "t-unverified-child",
          "seed-t-uc",
          buildThreadEvents("t-unverified-child"),
        );
        yield* seedEvents(
          "t-uc-sub",
          "seed-t-uc-sub",
          buildThreadEvents("t-uc-sub", {
            lineage: childLineage("t-unverified-child", "subagent"),
          }),
        );
        yield* seedEvents("t-race-root", "seed-t-rr", buildThreadEvents("t-race-root"));
        yield* seedEvents("t-race-new-child", "seed-t-rnc", buildThreadEvents("t-race-new-child"));
        yield* seedEvents(
          "t-race-child-parent",
          "seed-t-rcp",
          buildThreadEvents("t-race-child-parent"),
        );
        yield* seedEvents(
          "t-race-child",
          "seed-t-rc",
          buildThreadEvents("t-race-child", {
            lineage: childLineage("t-race-child-parent", "subagent"),
          }),
        );
        yield* seedEvents("t-fork-parent", "seed-t-fp", buildThreadEvents("t-fork-parent"));
        yield* seedEvents(
          "t-fork-unlisted",
          "seed-t-fu",
          buildThreadEvents("t-fork-unlisted", {
            lineage: childLineage("t-fork-parent", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-fork-parent"),
              runId: RunId.make("run:t-fork-parent"),
            },
          }),
        );
        yield* seedEvents(
          "t-deleted-src-unverified",
          "seed-t-dsu",
          buildThreadEvents("t-deleted-src-unverified", {
            threadOverrides: { deletedAt: at(OLD) },
          }),
        );
        yield* seedEvents(
          "t-fork-of-unverified-src",
          "seed-t-fous",
          buildThreadEvents("t-fork-of-unverified-src", {
            lineage: childLineage("t-deleted-src-unverified", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-deleted-src-unverified"),
              runId: RunId.make("run:t-deleted-src-unverified"),
            },
          }),
        );
        yield* seedEvents(
          "t-deleted-src-verified",
          "seed-t-dsv",
          buildThreadEvents("t-deleted-src-verified", {
            threadOverrides: { deletedAt: at(OLD) },
          }),
        );
        yield* seedEvents(
          "t-fork-of-verified-src",
          "seed-t-fovs",
          buildThreadEvents("t-fork-of-verified-src", {
            lineage: childLineage("t-deleted-src-verified", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-deleted-src-verified"),
              runId: RunId.make("run:t-deleted-src-verified"),
            },
          }),
        );

        const seq = (id: string) => readThreadEventSequence(sql, id);
        const verifiedTargets = new Map([
          ["t-ok", yield* seq("t-ok")],
          ["t-ok-child", yield* seq("t-ok-child")],
          ["t-unverified-child", yield* seq("t-unverified-child")],
          ["t-race-root", yield* seq("t-race-root")],
          ["t-race-new-child", yield* seq("t-race-new-child")],
          ["t-race-child-parent", yield* seq("t-race-child-parent")],
          ["t-race-child", yield* seq("t-race-child")],
          ["t-fork-parent", yield* seq("t-fork-parent")],
          ["t-fork-of-unverified-src", yield* seq("t-fork-of-unverified-src")],
          ["t-deleted-src-verified", yield* seq("t-deleted-src-verified")],
          ["t-fork-of-verified-src", yield* seq("t-fork-of-verified-src")],
        ]);

        const emptyPlan = yield* planTopLevelThreadPrune({
          idleDays: 7,
          verifiedTargets: new Map(),
        });
        assert.deepEqual(emptyPlan.threadIds, []);
        assert.equal(emptyPlan.keptThreadCount, 0);

        const plan = yield* planTopLevelThreadPrune({ idleDays: 7, verifiedTargets });
        assert.deepEqual([...plan.threadIds].sort(), [
          ThreadId.make("t-fork-of-verified-src"),
          ThreadId.make("t-ok"),
          ThreadId.make("t-race-child-parent"),
          ThreadId.make("t-race-new-child"),
          ThreadId.make("t-race-root"),
        ]);
        assert.equal(plan.keptThreadCount, 1);

        yield* seedEvents("t-race-root", "race-root-msg", [
          buildMessageEvent("t-race-root", 2, OLD),
        ]);
        yield* seedEvents("t-race-child", "race-child-msg", [
          buildMessageEvent("t-race-child", 2, OLD),
        ]);
        yield* seedEvents(
          "t-race-new-child-sub",
          "race-new-child-sub",
          buildThreadEvents("t-race-new-child-sub", {
            lineage: childLineage("t-race-new-child", "subagent"),
          }),
        );

        const result = yield* executeTopLevelThreadPrune(plan, {
          sql,
          eventSink,
          projectionStore,
          projectionMaintenance,
          idAllocator,
          mode: "offline",
        });

        assert.equal(result.prunedThreadCount, 2);
        assert.equal(result.cascadedChildCount, 1);
        assert.equal(result.skippedThreadCount, 3);

        assert.isNotNull(yield* readDeletedAt("t-ok"));
        assert.isNotNull(yield* readDeletedAt("t-ok-child"));
        assert.isNotNull(yield* readDeletedAt("t-fork-of-verified-src"));
        assert.equal(yield* countMessages("t-deleted-src-verified"), 0);
        assert.isNull(yield* readDeletedAt("t-fork-of-unverified-src"));
        assert.equal(yield* countMessages("t-deleted-src-unverified"), 1);
        assert.isNull(yield* readDeletedAt("t-snooze-expired"));
        assert.isNull(yield* readDeletedAt("t-unverified-child"));
        assert.isNull(yield* readDeletedAt("t-uc-sub"));
        assert.isNull(yield* readDeletedAt("t-race-root"));
        assert.isNull(yield* readDeletedAt("t-race-new-child"));
        assert.isNull(yield* readDeletedAt("t-race-new-child-sub"));
        assert.isNull(yield* readDeletedAt("t-race-child-parent"));
        assert.isNull(yield* readDeletedAt("t-race-child"));
        assert.isNull(yield* readDeletedAt("t-fork-parent"));
        assert.isNull(yield* readDeletedAt("t-fork-unlisted"));
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "allows pruning a verified run-fork when another live fork still keeps an unverified deleted ancestor shown",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(at(NOW)));
        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;

        // Shared deleted source (unverified) with two verified live forks:
        // pruning the first fork leaves the source shown by the second, while pruning the second
        // would unlock the unverified source and must be skipped.
        yield* seedEvents(
          "t-shared-del-src",
          "seed-t-shared-del-src",
          buildThreadEvents("t-shared-del-src", {
            threadOverrides: { deletedAt: at(OLD) },
          }),
        );
        yield* seedEvents(
          "t-shared-fork-a",
          "seed-t-shared-fork-a",
          buildThreadEvents("t-shared-fork-a", {
            lineage: childLineage("t-shared-del-src", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-shared-del-src"),
              runId: RunId.make("run:t-shared-del-src"),
            },
          }),
        );
        yield* seedEvents(
          "t-shared-fork-b",
          "seed-t-shared-fork-b",
          buildThreadEvents("t-shared-fork-b", {
            lineage: childLineage("t-shared-del-src", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-shared-del-src"),
              runId: RunId.make("run:t-shared-del-src"),
            },
          }),
        );

        // Chain: t-chain-root (deleted, unverified, still shown by live t-chain-live-sib)
        //     <- t-chain-mid (deleted, verified, shown only by t-chain-leaf)
        //     <- t-chain-leaf (live, verified).
        // Pruning t-chain-leaf unlocks t-chain-mid (verified) while leaving t-chain-root untouched.
        yield* seedEvents(
          "t-chain-root",
          "seed-t-chain-root",
          buildThreadEvents("t-chain-root", {
            threadOverrides: { deletedAt: at(OLD) },
          }),
        );
        yield* seedEvents(
          "t-chain-live-sib",
          "seed-t-chain-live-sib",
          buildThreadEvents("t-chain-live-sib", {
            lineage: childLineage("t-chain-root", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-chain-root"),
              runId: RunId.make("run:t-chain-root"),
            },
          }),
        );
        yield* seedEvents(
          "t-chain-mid",
          "seed-t-chain-mid",
          buildThreadEvents("t-chain-mid", {
            lineage: childLineage("t-chain-root", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-chain-root"),
              runId: RunId.make("run:t-chain-root"),
            },
            threadOverrides: { deletedAt: at(OLD) },
          }),
        );
        yield* seedEvents(
          "t-chain-leaf",
          "seed-t-chain-leaf",
          buildThreadEvents("t-chain-leaf", {
            lineage: childLineage("t-chain-mid", "fork"),
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make("t-chain-mid"),
              runId: RunId.make("run:t-chain-mid"),
            },
          }),
        );

        const seq = (id: string) => readThreadEventSequence(sql, id);
        const verifiedTargets = new Map([
          ["t-shared-fork-a", yield* seq("t-shared-fork-a")],
          ["t-shared-fork-b", yield* seq("t-shared-fork-b")],
          ["t-chain-mid", yield* seq("t-chain-mid")],
          ["t-chain-leaf", yield* seq("t-chain-leaf")],
        ]);

        const plan = yield* planTopLevelThreadPrune({ idleDays: 7, verifiedTargets });
        assert.deepEqual([...plan.threadIds].sort(), [
          ThreadId.make("t-chain-leaf"),
          ThreadId.make("t-shared-fork-a"),
        ]);

        const result = yield* executeTopLevelThreadPrune(plan, {
          sql,
          eventSink,
          projectionStore,
          projectionMaintenance,
          idAllocator,
          mode: "offline",
        });
        assert.equal(result.prunedThreadCount, 2);
        assert.equal(result.skippedThreadCount, 0);

        assert.isNotNull(yield* readDeletedAt("t-shared-fork-a"));
        assert.isNull(yield* readDeletedAt("t-shared-fork-b"));
        assert.equal(yield* countMessages("t-shared-del-src"), 1);

        assert.isNotNull(yield* readDeletedAt("t-chain-leaf"));
        assert.equal(yield* countMessages("t-chain-mid"), 0);
        assert.equal(yield* countMessages("t-chain-root"), 1);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "HTTP /verified endpoint requires verifiedTargets and enforces allowlist, and CLI fails closed against old servers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const now = yield* DateTime.now;
          const oldIso = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(20)));

          const baseLayer = makeMemoryLayer();
          const authLayer = EnvironmentAuth.layerRuntime.pipe(
            Layer.provide(
              Layer.mergeAll(ServerConfig.layer(config), NodeCrypto.layer, NodeServices.layer),
            ),
          );
          const appLayer = Layer.mergeAll(authLayer, baseLayer, ServerConfig.layer(config));

          yield* Effect.gen(function* () {
            yield* seedEvents(
              "t-http-allow",
              "seed-http-allow",
              buildThreadEvents("t-http-allow", { createdAt: oldIso, lastActivity: oldIso }),
            );
            yield* seedEvents(
              "t-http-skip",
              "seed-http-skip",
              buildThreadEvents("t-http-skip", { createdAt: oldIso, lastActivity: oldIso }),
            );
            const sql = yield* SqlClient.SqlClient;
            const allowSeq = yield* readThreadEventSequence(sql, "t-http-allow");

            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const adminSession = yield* auth.issueSession({
              scopes: [AuthEnvironmentMaintainScope, AuthOrchestrationOperateScope],
              subject: "test-admin",
              label: "admin",
            });

            const { handler, dispose } = HttpRouter.toWebHandler(
              TopLevelThreadPruneHttp.makeLayer({ waitForCleanupEffects: false }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(SqlClient.SqlClient, sql),
                    Layer.succeed(EventSink.EventSinkV2, yield* EventSink.EventSinkV2),
                    Layer.succeed(
                      ProjectionStore.ProjectionStoreV2,
                      yield* ProjectionStore.ProjectionStoreV2,
                    ),
                    Layer.succeed(
                      ProjectionMaintenance.ProjectionMaintenanceV2,
                      yield* ProjectionMaintenance.ProjectionMaintenanceV2,
                    ),
                    Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
                    Layer.succeed(
                      ThreadCommandExecutor.ThreadCommandExecutor,
                      yield* ThreadCommandExecutor.ThreadCommandExecutor,
                    ),
                    Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
                    ServerConfig.layer(config),
                    NodeServices.layer,
                  ),
                ),
              ),
            );
            yield* Effect.addFinalizer(() => Effect.promise(dispose));

            const missingTargetsRes = yield* Effect.promise(() =>
              handler(
                new Request(
                  `http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_VERIFIED_HTTP_PATH}`,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${adminSession.token}`,
                    },
                    body: JSON.stringify({ dryRun: true, idleDays: 7 }),
                  },
                ),
              ),
            );
            assert.equal(missingTargetsRes.status, 400);

            const arrayTargetsRes = yield* Effect.promise(() =>
              handler(
                new Request(
                  `http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_VERIFIED_HTTP_PATH}`,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${adminSession.token}`,
                    },
                    body: JSON.stringify({ dryRun: true, idleDays: 7, verifiedTargets: [] }),
                  },
                ),
              ),
            );
            assert.equal(arrayTargetsRes.status, 400);

            const baseDryRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${adminSession.token}`,
                  },
                  body: JSON.stringify({
                    dryRun: true,
                    idleDays: 7,
                    verifiedTargets: { "t-http-allow": allowSeq },
                  }),
                }),
              ),
            );
            assert.equal(baseDryRes.status, 200);
            const baseDryBody = (yield* Effect.promise(() =>
              baseDryRes.json(),
            )) as TopLevelThreadPruneHttp.PruneTopLevelThreadsHttpResponse;
            assert.equal(baseDryBody.plan.candidateThreadCount, 1);

            const pruneRes = yield* Effect.promise(() =>
              handler(
                new Request(
                  `http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_VERIFIED_HTTP_PATH}`,
                  {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${adminSession.token}`,
                    },
                    body: JSON.stringify({
                      dryRun: false,
                      idleDays: 7,
                      verifiedTargets: { "t-http-allow": allowSeq },
                    }),
                  },
                ),
              ),
            );
            assert.equal(pruneRes.status, 200);
            const pruneBody = (yield* Effect.promise(() =>
              pruneRes.json(),
            )) as TopLevelThreadPruneHttp.PruneTopLevelThreadsHttpResponse;
            assert.equal(pruneBody.plan.candidateThreadCount, 1);
            assert.equal(pruneBody.result?.prunedThreadCount, 1);
            assert.isNotNull(yield* readDeletedAt("t-http-allow"));
            assert.isNull(yield* readDeletedAt("t-http-skip"));
          }).pipe(Effect.provide(appLayer));

          const hitPaths: Array<string> = [];
          const oldRoutes = HttpRouter.add(
            "POST",
            TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH,
            Effect.gen(function* () {
              const req = yield* HttpServerRequest.HttpServerRequest;
              hitPaths.push(req.url);
              return HttpServerResponse.jsonUnsafe({});
            }),
          );
          yield* Layer.build(
            HttpRouter.serve(oldRoutes, { disableLogger: true, disableListenLog: true }),
          );
          const server = yield* HttpServer.HttpServer;
          const address = server.address as NetAddress.InetAddress;
          const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
          const port = address.port;
          const origin = `http://${host}:${port}`;

          yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath);
          yield* ServerRuntimeState.persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state: {
              version: 1,
              pid: process.pid,
              port,
              ownerId: "old-server",
              origin,
              startedAt: DateTime.formatIso(now),
              serverVersion: "0.0.0-test",
              sealedPrunedWorkers: true,
            },
          });

          const oldServerError = yield* Effect.flip(
            runPruneThreads({
              config,
              dryRun: false,
              idleDays: 7,
              includePinned: false,
              requireLiveServer: true,
              json: true,
              verifiedTargets: new Map([["t-any", 1]]),
            }),
          );
          assert.instanceOf(oldServerError, TopLevelThreadPruneLiveServerError);
          assert.equal(oldServerError.reason, "unsupported_live_server");
          assert.include(
            oldServerError.detail,
            TopLevelThreadPruneHttp.PRUNE_THREADS_VERIFIED_HTTP_PATH,
          );
          assert.deepEqual(hitPaths, []);
        }).pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verified-http-" })),
        ),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            NetService.layer,
            NodeHttpServer.layerTest,
          ),
        ),
        TestClock.withLive,
      ),
  );

  it.effect(
    "CLI commands accept --verified-targets-file for both top-level and worker pruning",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = yield* DateTime.now;
          const oldIso = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(20)));

          const migratedSqlite = SqlitePersistence.layerFromPath(config.dbPath).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
          );
          const seedLayer = Layer.mergeAll(EventSink.layer, ProjectionMaintenance.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
                Layer.provideMerge(migratedSqlite),
              ),
            ),
          );

          const seqs = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* seedEvents(
              "t-cli-allow",
              "seed-cli-allow",
              buildThreadEvents("t-cli-allow", { createdAt: oldIso, lastActivity: oldIso }),
            );
            yield* seedEvents(
              "t-cli-skip",
              "seed-cli-skip",
              buildThreadEvents("t-cli-skip", { createdAt: oldIso, lastActivity: oldIso }),
            );
            yield* seedEvents(
              "w-cli-allow",
              "seed-w-cli-allow",
              buildThreadEvents("w-cli-allow", {
                lineage: childLineage("t-cli-skip", "subagent"),
                createdAt: oldIso,
                lastActivity: oldIso,
              }),
            );
            yield* seedEvents(
              "w-cli-skip",
              "seed-w-cli-skip",
              buildThreadEvents("w-cli-skip", {
                lineage: childLineage("t-cli-skip", "subagent"),
                createdAt: oldIso,
                lastActivity: oldIso,
              }),
            );
            return {
              topAllow: yield* readThreadEventSequence(sql, "t-cli-allow"),
              workerAllow: yield* readThreadEventSequence(sql, "w-cli-allow"),
            };
          }).pipe(Effect.provide(seedLayer));

          const workerTargetsFile = path.join(config.baseDir, "worker-targets.json");
          const topTargetsFile = path.join(config.baseDir, "top-targets.json");
          const badTargetsFile = path.join(config.baseDir, "bad-targets.json");
          yield* fs.writeFileString(
            workerTargetsFile,
            JSON.stringify({ "w-cli-allow": seqs.workerAllow }),
          );
          yield* fs.writeFileString(
            topTargetsFile,
            JSON.stringify({ "t-cli-allow": seqs.topAllow }),
          );
          yield* fs.writeFileString(badTargetsFile, "[]");

          const badWorkerErr = yield* Effect.flip(
            Command.runWith(pruneWorkerThreadsCommand, { version: "0.0.0" })([
              "--base-dir",
              config.baseDir,
              "--idle-days",
              "1",
              "--verified-targets-file",
              badTargetsFile,
            ]),
          );
          assert.instanceOf(badWorkerErr, VerifiedPruneTargetsError);

          const badTopErr = yield* Effect.flip(
            Command.runWith(pruneThreadsCommand, { version: "0.0.0" })([
              "--base-dir",
              config.baseDir,
              "--idle-days",
              "7",
              "--verified-targets-file",
              badTargetsFile,
            ]),
          );
          assert.instanceOf(badTopErr, VerifiedPruneTargetsError);

          yield* Command.runWith(pruneWorkerThreadsCommand, { version: "0.0.0" })([
            "--base-dir",
            config.baseDir,
            "--idle-days",
            "1",
            "--verified-targets-file",
            workerTargetsFile,
          ]);

          yield* Command.runWith(pruneThreadsCommand, { version: "0.0.0" })([
            "--base-dir",
            config.baseDir,
            "--idle-days",
            "7",
            "--json",
            "--verified-targets-file",
            topTargetsFile,
          ]);

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.isNotNull(yield* readDeletedAt("t-cli-allow"));
            assert.isNull(yield* readDeletedAt("t-cli-skip"));
            assert.isNotNull(yield* getPrunedWorkerRecord(sql, "w-cli-allow"));
            assert.equal(yield* countMessages("w-cli-allow"), 0);
            assert.isNull(yield* getPrunedWorkerRecord(sql, "w-cli-skip"));
            assert.equal(yield* countMessages("w-cli-skip"), 1);
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
          );
        }).pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verified-cli-" })),
        ),
      ).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
        TestClock.withLive,
      ),
  );
});
