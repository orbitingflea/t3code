import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { createAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureSealedWorkerThreadsSchema } from "../workerThreadPrune/sealedWorkerThreads.ts";
import {
  buildPostOrderThreadDag,
  buildSplitPostOrderThreadDag,
  type ThreadDagRow,
} from "../workerThreadPrune/threadPruneCore.ts";
import {
  planWorkerThreadPrune,
  pruneWorkerThreads,
} from "../workerThreadPrune/workerThreadPrune.ts";
import {
  executeTopLevelThreadPrune,
  planTopLevelThreadPrune,
  reclaimFreelistPages,
  TOP_LEVEL_CONTENT_TABLES,
  type TopLevelThreadPrunePlan,
} from "./topLevelThreadPrune.ts";
import { runPruneThreads, TopLevelThreadPruneLiveServerError } from "./pruneThreadsCommand.ts";
import * as TopLevelThreadPruneHttp from "./topLevelThreadPruneHttp.ts";

const makeMemoryLayer = (dbPath?: string) => {
  const persistence =
    dbPath === undefined ? SqlitePersistence.layerMemory : SqlitePersistence.layerFromPath(dbPath);
  const layerDb = persistence.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
  );
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
  ).pipe(Layer.provideMerge(layerDb));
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
const THREE_DAYS_AGO = "2026-11-07T12:00:00.000Z";
const FUTURE = "2026-11-20T12:00:00.000Z";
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

function buildThreadEvents(
  id: string,
  options: {
    readonly lineage?: Lineage;
    readonly creationSource?: OrchestrationV2AppThread["creationSource"];
    readonly lastActivity?: string;
    readonly runStatus?: OrchestrationV2Run["status"];
    readonly createdAt?: string;
    readonly deletedAt?: string | null;
    readonly archivedAt?: string | null;
    readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
    readonly threadOverrides?: Partial<OrchestrationV2AppThread>;
    readonly messageText?: string;
    readonly emptyContent?: boolean;
  } = {},
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(id);
  const created = at(options.createdAt ?? OLD);
  const activity = at(options.lastActivity ?? OLD);
  const runId = RunId.make(`run:${id}`);
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      type: "thread.created",
      id: EventId.make(`event:${id}:created`),
      threadId,
      occurredAt: created,
      payload: {
        createdBy: (options.lineage ?? rootLineage(id)).parentThreadId === null ? "user" : "agent",
        creationSource: options.creationSource ?? "web",
        id: threadId,
        projectId: ProjectId.make("project:prune"),
        title: `Title for ${id}`,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: options.lineage ?? rootLineage(id),
        forkedFrom: options.forkedFrom ?? null,
        createdAt: created,
        updatedAt: created,
        archivedAt: options.archivedAt == null ? null : at(options.archivedAt),
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: options.deletedAt == null ? null : at(options.deletedAt),
        ...options.threadOverrides,
      },
    },
  ];
  if (options.emptyContent === true) {
    return events;
  }
  const runStatus = options.runStatus ?? "completed";
  events.push(
    {
      type: "run.created",
      id: EventId.make(`event:${id}:run`),
      threadId,
      runId,
      occurredAt: activity,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: runStatus,
        queuePosition: null,
        requestedAt: activity,
        startedAt: activity,
        completedAt: ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          runStatus,
        )
          ? activity
          : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      type: "message.updated",
      id: EventId.make(`event:${id}:msg`),
      threadId,
      providerInstanceId: provider,
      occurredAt: activity,
      payload: {
        createdBy: "agent",
        creationSource: "provider",
        id: MessageId.make(`msg:${id}`),
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text: options.messageText ?? `Assistant content for ${id}`,
        attachments: [],
        streaming: false,
        createdAt: activity,
        updatedAt: activity,
      },
    },
    {
      type: "turn-item.updated",
      id: EventId.make(`event:${id}:item`),
      threadId,
      runId,
      providerInstanceId: provider,
      occurredAt: activity,
      payload: {
        id: TurnItemId.make(`item:${id}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "assistant_message",
        status: "completed",
        title: null,
        messageId: MessageId.make(`msg:${id}`),
        text: options.messageText ?? `Turn item body for ${id}`,
        streaming: false,
        startedAt: activity,
        completedAt: activity,
        updatedAt: activity,
      },
    },
  );
  return events;
}

const seedThreads = (
  entries: ReadonlyArray<readonly [string, Parameters<typeof buildThreadEvents>[1]?]>,
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    for (const [id, options] of entries) {
      yield* sink.write({ events: buildThreadEvents(id, options) });
    }
  });

const runOfflineExecution = (plan: TopLevelThreadPrunePlan) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    return yield* executeTopLevelThreadPrune(plan, {
      sql,
      eventSink,
      projectionStore,
      projectionMaintenance,
      idAllocator,
      threadCommands,
      mode: "offline",
    });
  });

const countContentRows = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let total = 0;
    for (const table of TOP_LEVEL_CONTENT_TABLES) {
      const [row] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
      `;
      total += row?.count ?? 0;
    }
    return total;
  });

describe("topLevelThreadPrune", () => {
  it.effect(
    "prunes idle top-level threads (including archived and empty), hides them from UI, and clears content tables",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-old", { lastActivity: OLD }],
          ["t-archived-old", { lastActivity: OLD, archivedAt: OLD }],
          ["t-empty-old", { createdAt: OLD, emptyContent: true }],
          [
            "t-literal-deleted-title",
            {
              lastActivity: OLD,
              threadOverrides: { title: ProjectionMaintenance.DELETED_THREAD_TITLE },
            },
          ],
          ["t-recent", { lastActivity: THREE_DAYS_AGO }],
          ["t-open-run", { lastActivity: OLD, runStatus: "running" }],
          [
            "t-workflow",
            { lastActivity: OLD, lineage: { ...rootLineage("t-workflow"), workflowStep: true } },
          ],
          [
            "t-remote",
            {
              lastActivity: OLD,
              threadOverrides: {
                delegatedFrom: {
                  environmentId: "env-peer" as never,
                  threadId: ThreadId.make("peer-parent"),
                  title: "Peer",
                },
              },
            },
          ],
        ]);

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...plan.threadIds].sort(), [
          "t-archived-old",
          "t-empty-old",
          "t-literal-deleted-title",
          "t-old",
        ]);
        assert.equal(plan.topLevelThreadCount, 6);
        assert.equal(plan.keptThreadCount, 0);

        const result = yield* runOfflineExecution(plan);
        assert.equal(result.prunedThreadCount, 4);
        assert.equal(result.skippedThreadCount, 0);
        assert.isAbove(result.purgedRowCount, 0);

        const sql = yield* SqlClient.SqlClient;
        const visible = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
          ORDER BY thread_id ASC
        `;
        assert.deepEqual(
          visible.map((row) => row.thread_id),
          ["t-open-run", "t-recent", "t-remote", "t-workflow"],
        );

        for (const prunedId of [
          "t-old",
          "t-archived-old",
          "t-empty-old",
          "t-literal-deleted-title",
        ]) {
          assert.equal(yield* countContentRows(prunedId), 0);
          const [row] = yield* sql<{ readonly deleted_at: string | null; readonly title: string }>`
            SELECT deleted_at, title FROM orchestration_v2_projection_threads
            WHERE thread_id = ${prunedId}
          `;
          assert.isNotNull(row?.deleted_at);
          assert.equal(row?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
        }

        // Running again is idempotent and plans zero work.
        const secondPlan = yield* planTopLevelThreadPrune();
        assert.deepEqual(secondPlan.threadIds, []);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect("honors configurable idleDays and recent provider_turns activity", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      yield* seedThreads([
        ["t-three-days", { lastActivity: THREE_DAYS_AGO }],
        ["t-provider-turn-recent", { lastActivity: OLD }],
      ]);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
          started_at, completed_at, payload_json
        ) VALUES (
          ${ProviderTurnId.make("pturn:recent")},
          ${"t-provider-turn-recent"},
          ${ProviderThreadId.make("pthread:recent")},
          ${NodeId.make("node:t-provider-turn-recent")},
          ${null},
          ${1},
          ${"completed"},
          ${THREE_DAYS_AGO},
          ${THREE_DAYS_AGO},
          ${"{}"}
        )
      `;

      const defaultPlan = yield* planTopLevelThreadPrune({ idleDays: 7 });
      assert.deepEqual(defaultPlan.threadIds, []);

      const twoDayPlan = yield* planTopLevelThreadPrune({ idleDays: 2 });
      assert.deepEqual([...twoDayPlan.threadIds].sort(), [
        "t-provider-turn-recent",
        "t-three-days",
      ]);
    }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "preserves all safety holds: pins, future snoozes, PR watches, guest shares, handoffs, title regen, schedules, merge-back, settle scripts, workflow steps, and recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-eligible", { lastActivity: OLD }],
          ["t-pinned", { lastActivity: OLD, threadOverrides: { pinnedAt: at(OLD) } }],
          [
            "t-snoozed-future",
            { lastActivity: OLD, threadOverrides: { snoozedUntil: at(FUTURE) } },
          ],
          [
            "t-snoozed-past",
            { lastActivity: OLD, threadOverrides: { snoozedUntil: at(THREE_DAYS_AGO) } },
          ],
          [
            "t-pr-watch",
            {
              lastActivity: OLD,
              threadOverrides: {
                pullRequests: [
                  {
                    host: "github.com",
                    repository: "owner/repo",
                    number: 42,
                    url: "https://github.com/owner/repo/pull/42",
                    source: "agent",
                    linkedAt: OLD,
                    snapshot: null,
                    stack: null,
                    watch: {
                      startedAt: OLD,
                      until: "merged",
                      headSha: null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      remarksThrough: OLD,
                      remarkIds: [],
                      conflicting: false,
                      wakes: 0,
                      checksPending: true,
                    },
                  },
                ],
              },
            },
          ],
          [
            "t-guest-share",
            {
              lastActivity: OLD,
              threadOverrides: {
                guestShare: {
                  id: GuestShareId.make("share-1"),
                  host: "example.t3.codes",
                  createdAt: OLD,
                  expiresAt: NOW,
                  guestName: null,
                  messages: [],
                },
              },
            },
          ],
          [
            "t-handoff",
            {
              lastActivity: OLD,
              threadOverrides: {
                handoff: {
                  state: "pending",
                  handoffId: "h-1",
                  environmentId: "env-2" as never,
                  label: "Box",
                  projectId: ProjectId.make("p-2"),
                  acceptedAt: OLD,
                },
              },
            },
          ],
          [
            "t-title-regen",
            {
              lastActivity: OLD,
              threadOverrides: {
                titleRegeneration: {
                  requestId: CommandId.make("cmd:title"),
                  startedAt: at(OLD),
                },
              },
            },
          ],
          ["t-sched-paused", { lastActivity: OLD }],
          ["t-sched-outcome", { lastActivity: OLD }],
          ["t-recovery-req", { lastActivity: OLD }],
          ["t-recovery-session", { lastActivity: OLD }],
          ["t-merge-target", { lastActivity: OLD }],
          ["t-merge-source", { lastActivity: OLD }],
          ["t-settle-script", { lastActivity: OLD }],
          ["t-workflow-step-ref", { lastActivity: OLD }],
        ]);

        const sql = yield* SqlClient.SqlClient;
        // Paused scheduled task bound to t-sched-paused
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, last_run_error, run_count, pending_outcome_thread_id
          ) VALUES (
            'task-paused', 'Paused task', 'hi', 0, '{"type":"interval","intervalMinutes":60}',
            'project:prune', 't-sched-paused', 'bound', '{"type":"project_root"}',
            '{"instanceId":"codex","model":"gpt-6.1"}', 'full-access', 'default',
            'user', 'web', ${OLD}, ${OLD}, NULL, NULL, 'idle', NULL, 0, NULL
          )
        `;
        // Pending outcome on t-sched-outcome
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, last_run_error, run_count, pending_outcome_thread_id
          ) VALUES (
            'task-outcome', 'Outcome task', 'hi', 0, '{"type":"interval","intervalMinutes":60}',
            'project:prune', NULL, 'bound', '{"type":"project_root"}',
            '{"instanceId":"codex","model":"gpt-6.1"}', 'full-access', 'default',
            'user', 'web', ${OLD}, ${OLD}, NULL, NULL, 'idle', NULL, 0, 't-sched-outcome'
          )
        `;
        // Pending runtime request on t-recovery-req
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
          ) VALUES (
            ${RuntimeRequestId.make("req-1")}, 't-recovery-req', 'node:t-recovery-req',
            'user_input', 'pending', ${OLD}, '{}'
          )
        `;
        // Non-terminal bound provider session on t-recovery-session
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            ${ProviderSessionId.make("sess-live")}, NULL, 'codex', 'running', 'gpt-6.1',
            ${OLD}, '{"id":"sess-live","status":"running"}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id, thread_id
          ) VALUES (
            ${ProviderSessionId.make("sess-live")}, 't-recovery-session'
          )
        `;
        // Pending merge_back transfer from t-merge-source -> t-merge-target
        yield* sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
          ) VALUES (
            'xfer-1', 't-merge-source', 't-merge-target', NULL, 'merge_back', 'pending', ${OLD}, '{}'
          )
        `;
        // Pending settle script on t-settle-script
        yield* sql`
          INSERT INTO pending_settle_scripts (thread_id, settled_at)
          VALUES ('t-settle-script', ${OLD})
        `;
        // Active workflow step referencing t-workflow-step-ref
        yield* sql`
          INSERT INTO workflow_steps (
            run_id, name, kind, status, attempts, thread_id, started_at, ended_at
          ) VALUES (
            'wf-run-1', 'step-1', 'agent', 'running', 1, 't-workflow-step-ref', ${OLD}, NULL
          )
        `;

        const defaultPlan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...defaultPlan.threadIds].sort(), ["t-eligible", "t-snoozed-past"]);
        assert.equal(defaultPlan.keptThreadCount, 14);

        const withPinnedPlan = yield* planTopLevelThreadPrune({ includePinned: true });
        assert.deepEqual([...withPinnedPlan.threadIds].sort(), [
          "t-eligible",
          "t-pinned",
          "t-snoozed-past",
        ]);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "cascades idle/sealed subagents and side chats, keeps threads with active children or live forks, and prunes idle fork chains in post-order",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          // 1. Parent with idle subagent (also carrying forkedFrom.type='node'), already-sealed worker, and idle side chat -> all pruned
          ["t-parent-ok", { lastActivity: OLD }],
          [
            "w-idle",
            {
              lastActivity: OLD,
              lineage: childLineage("t-parent-ok", "subagent"),
              forkedFrom: {
                type: "node",
                nodeId: NodeId.make("node:t-parent-ok"),
              },
            },
          ],
          [
            "w-sealed",
            {
              lastActivity: OLD,
              lineage: childLineage("t-parent-ok", "subagent"),
            },
          ],
          [
            "s-idle",
            {
              lastActivity: OLD,
              lineage: childLineage("t-parent-ok", "fork", { sideChat: true }),
            },
          ],

          // 2. Parent with a recent child subagent -> parent kept
          ["t-parent-active-child", { lastActivity: OLD }],
          [
            "w-recent",
            {
              lastActivity: THREE_DAYS_AGO,
              lineage: childLineage("t-parent-active-child", "subagent"),
            },
          ],

          // 3. Idle root -> idle human fork -> BOTH pruned in post-order (fork before root)
          ["t-fork-root-idle", { lastActivity: OLD }],
          [
            "t-fork-leaf-idle",
            {
              lastActivity: OLD,
              lineage: childLineage("t-fork-root-idle", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-fork-root-idle"),
                runId: RunId.make("run:t-fork-root-idle"),
              },
            },
          ],

          // 4. Idle root -> recent live fork -> root kept
          ["t-fork-root-kept", { lastActivity: OLD }],
          [
            "t-fork-leaf-recent",
            {
              lastActivity: THREE_DAYS_AGO,
              lineage: childLineage("t-fork-root-kept", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-fork-root-kept"),
                runId: RunId.make("run:t-fork-root-kept"),
              },
            },
          ],

          // 5. Deleted middle fork linking live recent grandchild fork -> root kept
          ["t-middle-root", { lastActivity: OLD }],
          [
            "t-middle-deleted",
            {
              lastActivity: OLD,
              deletedAt: OLD,
              lineage: childLineage("t-middle-root", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-middle-root"),
                runId: RunId.make("run:t-middle-root"),
              },
            },
          ],
          [
            "t-middle-live-grandchild",
            {
              lastActivity: THREE_DAYS_AGO,
              lineage: childLineage("t-middle-deleted", "fork", { root: "t-middle-root" }),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-middle-deleted"),
                runId: RunId.make("run:t-middle-deleted"),
              },
            },
          ],

          // 6. Parent -> subagent -> live fork of subagent -> parent kept
          ["t-subagent-fork-root", { lastActivity: OLD }],
          [
            "w-forked",
            {
              lastActivity: OLD,
              lineage: childLineage("t-subagent-fork-root", "subagent"),
            },
          ],
          [
            "t-fork-of-worker",
            {
              lastActivity: THREE_DAYS_AGO,
              lineage: childLineage("w-forked", "fork", { root: "t-subagent-fork-root" }),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("w-forked"),
                runId: RunId.make("run:w-forked"),
              },
            },
          ],

          // 7. Parent -> subagent with undelivered subagent_result (forkedFrom.type='node', no transfer) -> parent kept
          ["t-parent-undelivered-subagent", { lastActivity: OLD }],
          [
            "w-undelivered",
            {
              lastActivity: OLD,
              lineage: childLineage("t-parent-undelivered-subagent", "subagent"),
              forkedFrom: {
                type: "node",
                nodeId: NodeId.make("node:t-parent-undelivered-subagent"),
              },
            },
          ],
        ]);

        // Mark w-idle's subagent_result as delivered so recovery does not hold it.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
          ) VALUES (
            'xfer:w-idle:result', 'w-idle', 't-parent-ok', NULL, 'subagent_result', 'consumed', ${OLD}, '{}'
          )
        `;

        // Seal w-sealed via existing workerThreadPrune before running top-level prune!
        const workerPlan = yield* planWorkerThreadPrune();
        const sealedOnlyPlan = {
          ...workerPlan,
          threadIds: [ThreadId.make("w-sealed")],
        };
        yield* pruneWorkerThreads(sealedOnlyPlan).pipe(TestClock.withLive);

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual(
          [...plan.threadIds],
          ["t-fork-leaf-idle", "t-fork-root-idle", "t-parent-ok"],
        );
        assert.equal(plan.cascadedChildCount, 3);

        const result = yield* runOfflineExecution(plan);
        assert.equal(result.prunedThreadCount, 3);
        assert.equal(result.cascadedChildCount, 3);
        assert.equal(result.skippedThreadCount, 0);

        for (const deletedId of [
          "t-parent-ok",
          "w-idle",
          "w-sealed",
          "s-idle",
          "t-fork-leaf-idle",
          "t-fork-root-idle",
        ]) {
          const [row] = yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${deletedId}
          `;
          assert.isNotNull(row?.deleted_at, `expected ${deletedId} to be deleted`);
          assert.equal(
            yield* countContentRows(deletedId),
            0,
            `expected ${deletedId} content purged`,
          );
        }
        for (const keptId of [
          "t-parent-active-child",
          "t-fork-root-kept",
          "t-middle-root",
          "t-subagent-fork-root",
          "t-parent-undelivered-subagent",
        ]) {
          const [row] = yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ${keptId}
          `;
          assert.isNull(row?.deleted_at, `expected ${keptId} to stay live`);
        }
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "skips threads that become active or held between planning and commit without writing receipts or events, and cleans stopped session bindings",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-raced", { lastActivity: OLD }],
          ["t-clean", { lastActivity: OLD }],
        ]);

        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              type: "provider-session.updated",
              id: EventId.make("event:t-clean:sess-stopped"),
              threadId: ThreadId.make("t-clean"),
              occurredAt: at(OLD),
              payload: {
                id: ProviderSessionId.make("sess-stopped"),
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: provider,
                cwd: "/tmp",
                status: "stopped",
                model: "gpt-6.1",
                capabilities: CodexProviderCapabilities,
                createdAt: at(OLD),
                updatedAt: at(OLD),
                lastError: null,
                extensionStatuses: [],
              },
            },
          ],
        });
        yield* sql`
          INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id, thread_id
          ) VALUES (
            ${ProviderSessionId.make("sess-stopped")}, 't-clean'
          )
        `;

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...plan.threadIds].sort(), ["t-clean", "t-raced"]);

        // Simulate a concurrent user message arriving on t-raced after planning.
        yield* sink.write({
          events: [
            {
              type: "message.updated",
              id: EventId.make("event:t-raced:late-msg"),
              threadId: ThreadId.make("t-raced"),
              providerInstanceId: provider,
              occurredAt: at(NOW),
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: MessageId.make("msg:t-raced:late"),
                threadId: ThreadId.make("t-raced"),
                runId: null,
                nodeId: null,
                role: "user",
                text: "Wait, keep this thread!",
                attachments: [],
                streaming: false,
                createdAt: at(NOW),
                updatedAt: at(NOW),
              },
            },
          ],
        });

        const result = yield* runOfflineExecution(plan);
        assert.equal(result.prunedThreadCount, 1);
        assert.equal(result.skippedThreadCount, 1);

        const [racedRow] = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = 't-raced'
        `;
        assert.isNull(racedRow?.deleted_at);
        const racedReceipts = yield* sql`
          SELECT 1 FROM orchestration_command_receipts
          WHERE aggregate_id = 't-raced' AND command_type = 'thread.delete'
        `;
        assert.equal(racedReceipts.length, 0);

        const [cleanRow] = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = 't-clean'
        `;
        assert.isNotNull(cleanRow?.deleted_at);
        const remainingBindings = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = 't-clean'
        `;
        assert.equal(remainingBindings.length, 0);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "rolls back session binding and legacy thread cleanup atomically if commit fails, and skips reclaim when deadline already elapsed",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([["t-atomic", { lastActivity: OLD }]]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id, thread_id
          ) VALUES (${ProviderSessionId.make("sess-atomic")}, 't-atomic')
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, created_at, updated_at
          ) VALUES (
            't-atomic', 'project:prune', 'Atomic', '{"instanceId":"codex","model":"gpt-6.1"}',
            'full-access', 'default', ${OLD}, ${OLD}
          )
        `;
        yield* sql`
          CREATE TRIGGER fail_prune_commit BEFORE INSERT ON orchestration_command_receipts
          WHEN NEW.aggregate_id = 't-atomic'
          BEGIN
            SELECT RAISE(ABORT, 'simulated commit failure');
          END
        `;

        const plan = yield* planTopLevelThreadPrune();
        yield* Effect.flip(runOfflineExecution(plan));

        const bindings = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = 't-atomic'
        `;
        assert.equal(bindings.length, 1);
        const [legacy] = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM projection_threads WHERE thread_id = 't-atomic'
        `;
        assert.isNull(legacy?.deleted_at);

        yield* sql`DROP TRIGGER fail_prune_commit`;

        const dupCommandId = `fork:prune-top-level:${DateTime.toEpochMillis(plan.now)}:0:t-atomic`;
        yield* sql`
          INSERT INTO orchestration_command_receipts (
            command_id, aggregate_kind, aggregate_id, command_type,
            accepted_at, result_sequence, status, error
          ) VALUES (
            ${dupCommandId}, 'thread', 't-atomic', 'thread.delete',
            ${OLD}, 0, 'rejected', 'pre-existing receipt'
          )
        `;
        const dupResult = yield* runOfflineExecution(plan);
        assert.equal(dupResult.prunedThreadCount, 0);
        assert.equal(dupResult.skippedThreadCount, 1);
        const bindingsAfterDup = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = 't-atomic'
        `;
        assert.equal(bindingsAfterDup.length, 1);
        const [legacyAfterDup] = yield* sql<{ readonly deleted_at: string | null }>`
          SELECT deleted_at FROM projection_threads WHERE thread_id = 't-atomic'
        `;
        assert.isNull(legacyAfterDup?.deleted_at);

        yield* sql`CREATE TABLE pad (data BLOB)`;
        yield* sql`INSERT INTO pad VALUES (zeroblob(64 * 1024))`;
        yield* sql`DROP TABLE pad`;
        const expired = yield* reclaimFreelistPages(sql, {
          deadlineNanos: yield* Clock.monotonicTimeNanos,
        });
        assert.equal(expired.reclaimedPages, 0);
        assert.isFalse(expired.checkpointed);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "calls purgeDeletedThread once for a deleted run-fork chain instead of quadratically per ancestor",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-chain-0", { lastActivity: OLD }],
          [
            "t-chain-1",
            {
              lastActivity: OLD,
              lineage: childLineage("t-chain-0", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-chain-0"),
                runId: RunId.make("run:t-chain-0"),
              },
            },
          ],
          [
            "t-chain-2",
            {
              lastActivity: OLD,
              lineage: childLineage("t-chain-1", "fork", { root: "t-chain-0" }),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-chain-1"),
                runId: RunId.make("run:t-chain-1"),
              },
            },
          ],
          [
            "t-chain-3",
            {
              lastActivity: OLD,
              lineage: childLineage("t-chain-2", "fork", { root: "t-chain-0" }),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-chain-2"),
                runId: RunId.make("run:t-chain-2"),
              },
            },
          ],
        ]);

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...plan.threadIds], ["t-chain-3", "t-chain-2", "t-chain-1", "t-chain-0"]);

        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const purgeCalls: Array<ThreadId> = [];
        const result = yield* executeTopLevelThreadPrune(plan, {
          sql,
          eventSink,
          projectionStore,
          projectionMaintenance: {
            ...projectionMaintenance,
            purgeDeletedThread: (id) => {
              purgeCalls.push(id);
              return projectionMaintenance.purgeDeletedThread(id);
            },
          },
          idAllocator,
          mode: "offline",
        });

        assert.equal(result.prunedThreadCount, 4);
        assert.deepEqual(purgeCalls, [ThreadId.make("t-chain-3")]);
        for (const id of ["t-chain-0", "t-chain-1", "t-chain-2", "t-chain-3"]) {
          assert.equal(yield* countContentRows(id), 0);
        }
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "reclaims database disk space on a file-backed incremental auto_vacuum WAL database and keeps dry-run strictly read-only",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-top-level-prune-" });
          const dbPath = path.join(tempDir, "statev2.sqlite");

          const fileLayer = makeMemoryLayer(dbPath);

          // Seed 12 bulky idle top-level threads (~1.5 MiB of payload data).
          const bulkyText = "A".repeat(64 * 1024);
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* seedThreads(
              Array.from({ length: 12 }, (_, idx) => [
                `t-bulky-${idx}`,
                { lastActivity: OLD, messageText: bulkyText },
              ]),
            );
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
          }).pipe(Effect.provide(fileLayer));

          const sizeBefore = Number((yield* fs.stat(dbPath)).size);
          assert.isAbove(sizeBefore, 500 * 1024);

          // Dry run on readonly connection leaves the DB untouched.
          const dryPlan = yield* planTopLevelThreadPrune().pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
          );
          assert.equal(dryPlan.threadIds.length, 12);

          // Execute offline prune + space reclamation.
          const result = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            return yield* executeTopLevelThreadPrune(dryPlan, {
              sql,
              eventSink,
              projectionStore,
              projectionMaintenance,
              idAllocator,
              mode: "offline",
              dbPath,
            });
          }).pipe(Effect.provide(fileLayer), TestClock.withLive);

          assert.equal(result.prunedThreadCount, 12);
          assert.isTrue(result.reclaim.incrementalVacuum);
          assert.isAbove(result.reclaim.reclaimedPages, 0);
          assert.equal(result.reclaim.remainingFreelistPages, 0);
          assert.isTrue(result.reclaim.checkpointed);
          assert.isNotNull(result.fileBytesBefore);
          assert.isNotNull(result.fileBytesAfter);
          assert.isBelow(result.fileBytesAfter!, result.fileBytesBefore!);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports incrementalVacuum=false cleanly when auto_vacuum is NONE", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-no-av-" });
        const dbPath = path.join(tempDir, "none.sqlite");
        const result = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`CREATE TABLE scratch (body TEXT NOT NULL)`;
          yield* sql`INSERT INTO scratch VALUES (${"x".repeat(32 * 1024)})`;
          yield* sql`DELETE FROM scratch`;
          return yield* reclaimFreelistPages(sql, { checkpoint: false });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.isFalse(result.incrementalVacuum);
        assert.equal(result.reclaimedPages, 0);
        assert.isAbove(result.remainingFreelistPages, 0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "CLI runner fails loudly on --require-live-server when stopped and prunes offline when allowed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const now = yield* DateTime.now;
          const oldIso = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(15)));
          const fileLayer = makeMemoryLayer(config.dbPath);
          yield* seedThreads([["t-cli-old", { createdAt: oldIso, lastActivity: oldIso }]]).pipe(
            Effect.provide(fileLayer),
          );

          // --require-live-server aborts loudly when no server holds the state directory lock.
          const liveErr = yield* runPruneThreads({
            config,
            dryRun: false,
            idleDays: 7,
            includePinned: false,
            requireLiveServer: true,
            json: true,
          }).pipe(Effect.flip);
          assert.instanceOf(liveErr, TopLevelThreadPruneLiveServerError);
          assert.equal(liveErr.reason, "live_server_required");

          // Dry run keeps the thread live.
          yield* runPruneThreads({
            config,
            dryRun: true,
            idleDays: 7,
            includePinned: false,
            requireLiveServer: false,
            json: true,
          });
          const liveBefore = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = 't-cli-old'
          `;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
          );
          assert.isNull(liveBefore[0]?.deleted_at);

          // Offline run removes and purges the thread.
          yield* runPruneThreads({
            config,
            dryRun: false,
            idleDays: 7,
            includePinned: false,
            requireLiveServer: false,
            json: true,
          });
          const liveAfter = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly deleted_at: string | null; readonly title: string }>`
            SELECT deleted_at, title FROM orchestration_v2_projection_threads WHERE thread_id = 't-cli-old'
          `;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
          );
          assert.isNotNull(liveAfter[0]?.deleted_at);
          assert.equal(liveAfter[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
        }).pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-prune-cli-cfg-" })),
        ),
      ).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        TestClock.withLive,
      ),
  );

  it.effect("uses indexed SEARCH plans for descendant queries after schema setup and ANALYZE", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureSealedWorkerThreadsSchema(sql);
      yield* sql`ANALYZE`;

      const parentPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id, deleted_at
        FROM orchestration_v2_projection_threads
        WHERE json_valid(payload_json)
          AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(payload_json, '$.lineage.parentThreadId') = ${"t-root"}
      `;
      assert.isTrue(
        parentPlan.some(
          (row) => row.detail.includes("SEARCH") && row.detail.includes("fork_threads_parent_idx"),
        ),
        `Expected SEARCH via fork_threads_parent_idx, got: ${JSON.stringify(parentPlan)}`,
      );

      const forkPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id, deleted_at
        FROM orchestration_v2_projection_threads
        WHERE json_valid(payload_json)
          AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
          AND json_extract(payload_json, '$.forkedFrom.threadId') = ${"t-root"}
      `;
      assert.isTrue(
        forkPlan.some(
          (row) =>
            row.detail.includes("SEARCH") && row.detail.includes("fork_threads_fork_source_idx"),
        ),
        `Expected SEARCH via fork_threads_fork_source_idx, got: ${JSON.stringify(forkPlan)}`,
      );
    }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "HTTP endpoint enforces scopes, supports dry-run, and broadcasts deletion with bounded reclaim",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const now = yield* DateTime.now;
          const oldIso = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(20)));
          const recentIso = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(2)));

          const baseLayer = makeMemoryLayer();
          const authLayer = EnvironmentAuth.layerRuntime.pipe(
            Layer.provide(
              Layer.mergeAll(ServerConfig.layer(config), NodeCrypto.layer, NodeServices.layer),
            ),
          );
          // Put baseLayer after authLayer so the in-memory SqlClient is not shadowed by authLayer's DB.
          const appLayer = Layer.mergeAll(authLayer, baseLayer, ServerConfig.layer(config));

          yield* Effect.gen(function* () {
            yield* seedThreads([
              ["t-http-old", { createdAt: oldIso, lastActivity: oldIso }],
              ["t-http-recent", { createdAt: recentIso, lastActivity: recentIso }],
            ]);

            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const readOnlySession = yield* auth.issueSession({
              scopes: [AuthOrchestrationReadScope],
              subject: "test-ro",
              label: "ro",
            });
            const adminSession = yield* auth.issueSession({
              scopes: [AuthEnvironmentMaintainScope, AuthOrchestrationOperateScope],
              subject: "test-admin",
              label: "admin",
            });

            const { handler, dispose } = HttpRouter.toWebHandler(
              TopLevelThreadPruneHttp.makeLayer({ waitForCleanupEffects: false }).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient),
                    Layer.succeed(EffectOutbox.EffectOutboxV2, yield* EffectOutbox.EffectOutboxV2),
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

            // 1. Missing auth -> 401
            const unauthRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH}`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ dryRun: true }),
                }),
              ),
            );
            assert.equal(
              unauthRes.status,
              401,
              `unauth body: ${yield* Effect.promise(() => unauthRes.text())}`,
            );

            // 2. Insufficient scope -> 403
            const forbiddenRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${readOnlySession.token}`,
                  },
                  body: JSON.stringify({ dryRun: true }),
                }),
              ),
            );
            assert.equal(forbiddenRes.status, 403);

            // 3. Dry run -> 200 with 1 candidate, thread stays live
            const dryRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${adminSession.token}`,
                  },
                  body: JSON.stringify({ dryRun: true, idleDays: 7 }),
                }),
              ),
            );
            assert.equal(dryRes.status, 200);
            const dryBody = (yield* Effect.promise(() =>
              dryRes.json(),
            )) as TopLevelThreadPruneHttp.PruneTopLevelThreadsHttpResponse;
            assert.equal(dryBody.mode, "dry-run");
            assert.equal(dryBody.plan.candidateThreadCount, 1);

            // 4. Real prune via HTTP -> 200, emits thread.deleted on EventSink, and enqueues purge effect
            const sql = yield* SqlClient.SqlClient;
            yield* sql`CREATE TABLE padding (data BLOB)`;
            yield* sql`INSERT INTO padding VALUES (zeroblob(3 * 1024 * 1024))`;
            yield* sql`DROP TABLE padding`;
            const clock = yield* TestClock.make();
            yield* clock.setTime(DateTime.toEpochMillis(now));
            const requestContext = Context.make(Clock.Clock, {
              ...clock,
              sleep: () => clock.adjust(Duration.minutes(2)),
            });
            const sink = yield* EventSink.EventSinkV2;
            const seqBefore = yield* sink.latestSequence();
            const pruneRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost${TopLevelThreadPruneHttp.PRUNE_THREADS_HTTP_PATH}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${adminSession.token}`,
                  },
                  body: JSON.stringify({ dryRun: false, idleDays: 7 }),
                }),
                requestContext,
              ),
            );
            assert.equal(pruneRes.status, 200);
            const pruneBody = (yield* Effect.promise(() =>
              pruneRes.json(),
            )) as TopLevelThreadPruneHttp.PruneTopLevelThreadsHttpResponse;
            assert.equal(pruneBody.mode, "pruned");
            assert.isDefined(pruneBody.result);
            assert.equal(pruneBody.result.prunedThreadCount, 1);
            assert.isAbove(yield* countContentRows("t-http-recent"), 0);
            const { reclaim } = pruneBody.result;
            const [free] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
            assert.equal(reclaim.remainingFreelistPages, free?.freelist_count);
            const elapsedMs = (yield* clock.currentTimeMillis) - DateTime.toEpochMillis(now);
            assert.isBelow(elapsedMs, Duration.toMillis(Duration.minutes(5)));
            assert.isAbove(reclaim.remainingFreelistPages, 0);
            assert.isAbove(reclaim.reclaimedPages, 0);

            const emitted = yield* sink
              .stream({
                afterSequence: seqBefore,
                throughSequence: yield* sink.latestSequence(),
              })
              .pipe(
                Stream.runCollect,
                Effect.map((chunk) => Array.from(chunk)),
              );
            assert.isTrue(
              emitted.some(
                (item) =>
                  item.event.type === "thread.deleted" &&
                  item.event.threadId === ThreadId.make("t-http-old"),
              ),
            );
            const purgeEffects = yield* sql`
              SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = 't-http-old' AND effect_type = 'thread-content.purge'
            `;
            assert.equal(purgeEffects.length, 1);
          }).pipe(Effect.provide(appLayer));
        }).pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-prune-http-cfg-" })),
        ),
      ).pipe(Effect.provide(NodeServices.layer), TestClock.withLive),
  );

  it.effect(
    "offline cleanup removes purged thread attachments after purge while preserving unpurged attachments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const attachmentsDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-prune-attachments-",
          });

          yield* seedThreads([
            ["t-attach-purged", { lastActivity: OLD }],
            ["t-attach-blocked", { lastActivity: OLD }],
          ]);

          const purgedId = createAttachmentId("t-attach-purged", ".txt")!;
          const blockedId = createAttachmentId("t-attach-blocked", ".txt")!;
          const purgedPath = path.join(attachmentsDir, `${purgedId}.txt`);
          const purgedSidecar = `${purgedPath}.txt`;
          const blockedPath = path.join(attachmentsDir, `${blockedId}.txt`);
          yield* fs.writeFileString(purgedPath, "purged-file");
          yield* fs.writeFileString(purgedSidecar, "purged-sidecar");
          yield* fs.writeFileString(blockedPath, "blocked-file");

          const sql = yield* SqlClient.SqlClient;
          for (const [threadId, attachmentId] of [
            ["t-attach-purged", purgedId],
            ["t-attach-blocked", blockedId],
          ] as const) {
            yield* sql`
              UPDATE orchestration_v2_projection_messages
              SET payload_json = json_set(
                payload_json,
                '$.attachments',
                json(${JSON.stringify([
                  {
                    type: "file",
                    id: attachmentId,
                    name: "notes.txt",
                    mimeType: "text/plain",
                    sizeBytes: 11,
                  },
                ])})
              )
              WHERE thread_id = ${threadId}
            `;
          }

          const plan = yield* planTopLevelThreadPrune();
          assert.deepEqual([...plan.threadIds].sort(), ["t-attach-blocked", "t-attach-purged"]);

          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

          const result = yield* executeTopLevelThreadPrune(plan, {
            sql,
            eventSink,
            projectionStore,
            projectionMaintenance: {
              ...projectionMaintenance,
              purgeDeletedThread: (id) =>
                id === ThreadId.make("t-attach-blocked")
                  ? Effect.succeed(0)
                  : projectionMaintenance.purgeDeletedThread(id),
            },
            idAllocator,
            threadCommands,
            mode: "offline",
            attachmentsDir,
          });

          assert.equal(result.prunedThreadCount, 2);
          assert.isFalse(yield* fs.exists(purgedPath));
          assert.isFalse(yield* fs.exists(purgedSidecar));
          assert.isTrue(yield* fs.exists(blockedPath));
        }),
      ).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "offline cleanup removes attachments released from a partially shown deleted fork source",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const attachmentsDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-prune-partial-fork-attach-",
          });

          const srcId = ThreadId.make("t-src-shared");
          const run1 = RunId.make("run:t-src-shared");
          const run2 = RunId.make("run:t-src-shared:2");
          const earlyAtt = createAttachmentId("t-src-shared", ".txt")!;
          const lateAtt = createAttachmentId("t-src-shared", ".txt")!;
          const earlyPath = path.join(attachmentsDir, `${earlyAtt}.txt`);
          const latePath = path.join(attachmentsDir, `${lateAtt}.txt`);
          yield* fs.writeFileString(earlyPath, "early-run-file");
          yield* fs.writeFileString(latePath, "late-run-file");

          yield* seedThreads([
            ["t-src-shared", { lastActivity: OLD, deletedAt: OLD }],
            [
              "t-fork-early",
              {
                lastActivity: THREE_DAYS_AGO,
                lineage: childLineage("t-src-shared", "fork"),
                forkedFrom: { type: "run", threadId: srcId, runId: run1 },
              },
            ],
            [
              "t-fork-late",
              {
                lastActivity: OLD,
                lineage: childLineage("t-src-shared", "fork"),
                forkedFrom: { type: "run", threadId: srcId, runId: run2 },
              },
            ],
          ]);

          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({
            events: [
              {
                type: "run.created",
                id: EventId.make("event:t-src-shared:run2"),
                threadId: srcId,
                runId: run2,
                occurredAt: at(OLD),
                payload: {
                  id: run2,
                  threadId: srcId,
                  ordinal: 2,
                  providerInstanceId: provider,
                  modelSelection: { instanceId: provider, model: "gpt-6.1" },
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:t-src-shared:2"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "completed",
                  queuePosition: null,
                  requestedAt: at(OLD),
                  startedAt: at(OLD),
                  completedAt: at(OLD),
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                type: "message.updated",
                id: EventId.make("event:t-src-shared:msg2"),
                threadId: srcId,
                providerInstanceId: provider,
                occurredAt: at(OLD),
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: MessageId.make("msg:t-src-shared:2"),
                  threadId: srcId,
                  runId: run2,
                  nodeId: null,
                  role: "user",
                  text: "Run 2 message",
                  attachments: [
                    {
                      type: "file",
                      id: lateAtt,
                      name: "late.txt",
                      mimeType: "text/plain",
                      sizeBytes: 13,
                    },
                  ],
                  streaming: false,
                  createdAt: at(OLD),
                  updatedAt: at(OLD),
                },
              },
            ],
          });

          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO orchestration_v2_projection_context_transfers (
              context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
            ) VALUES
              ('xfer:fork-early', ${srcId}, 't-fork-early', NULL, 'fork', 'consumed', ${THREE_DAYS_AGO}, '{}'),
              ('xfer:fork-late', ${srcId}, 't-fork-late', NULL, 'fork', 'consumed', ${OLD}, '{}')
          `;
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET run_id = ${run1},
                payload_json = json_set(
                  payload_json,
                  '$.runId', ${run1},
                  '$.attachments',
                  json(${JSON.stringify([
                    {
                      type: "file",
                      id: earlyAtt,
                      name: "early.txt",
                      mimeType: "text/plain",
                      sizeBytes: 14,
                    },
                  ])})
                )
            WHERE thread_id = ${srcId} AND message_id = 'msg:t-src-shared'
          `;

          const plan = yield* planTopLevelThreadPrune();
          assert.deepEqual([...plan.threadIds], ["t-fork-late"]);

          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

          const result = yield* executeTopLevelThreadPrune(plan, {
            sql,
            eventSink,
            projectionStore,
            projectionMaintenance,
            idAllocator,
            threadCommands,
            mode: "offline",
            attachmentsDir,
          });

          assert.equal(result.prunedThreadCount, 1);
          assert.isTrue(yield* fs.exists(earlyPath));
          assert.isFalse(yield* fs.exists(latePath));
        }),
      ).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "retries a run-fork ancestor when purgeDeletedThread skipped it while cleanup was still running",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-anc-0", { lastActivity: OLD }],
          [
            "t-anc-1",
            {
              lastActivity: OLD,
              lineage: childLineage("t-anc-0", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-anc-0"),
                runId: RunId.make("run:t-anc-0"),
              },
            },
          ],
        ]);

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...plan.threadIds], ["t-anc-1", "t-anc-0"]);

        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const purgeCalls: Array<ThreadId> = [];

        const result = yield* executeTopLevelThreadPrune(plan, {
          sql,
          eventSink,
          projectionStore,
          projectionMaintenance: {
            ...projectionMaintenance,
            purgeDeletedThread: (id) =>
              Effect.gen(function* () {
                purgeCalls.push(id);
                if (id === ThreadId.make("t-anc-1")) {
                  yield* sql`
                    INSERT INTO orchestration_v2_effect_outbox (
                      effect_id, command_id, thread_id, effect_type, payload_json,
                      status, attempt_count, available_at, created_at, updated_at
                    ) VALUES (
                      'eff:anc0:cleanup', 'cmd:anc0', 't-anc-0', 'terminal.cleanup', '{}',
                      'running', 1, ${NOW}, ${NOW}, ${NOW}
                    )
                  `.pipe(Effect.orDie);
                  const count = yield* projectionMaintenance.purgeDeletedThread(id);
                  yield* sql`
                    UPDATE orchestration_v2_effect_outbox
                    SET status = 'succeeded', updated_at = ${NOW}
                    WHERE effect_id = 'eff:anc0:cleanup'
                  `.pipe(Effect.orDie);
                  return count;
                }
                return yield* projectionMaintenance.purgeDeletedThread(id);
              }),
          },
          idAllocator,
          mode: "offline",
        });

        assert.equal(result.prunedThreadCount, 2);
        assert.deepEqual(purgeCalls, [ThreadId.make("t-anc-1"), ThreadId.make("t-anc-0")]);
        assert.equal(yield* countContentRows("t-anc-1"), 0);
        assert.equal(yield* countContentRows("t-anc-0"), 0);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "skips WAL checkpointing once deadline expires after reclaiming pages or during retry backoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-ckpt-deadline-" });
          const dbPath = path.join(dir, "statev2.sqlite");

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
            yield* sql`VACUUM`;
            yield* sql`CREATE TABLE pad (data BLOB)`;
            yield* sql`INSERT INTO pad VALUES (zeroblob(3 * 1024 * 1024))`;
            yield* sql`DROP TABLE pad`;

            const clock = yield* TestClock.make();
            const startNanos = yield* clock.currentTimeNanos;
            const customClock = {
              ...clock,
              sleep: () => clock.adjust(Duration.seconds(10)),
            };
            let checkpointStatements = 0;
            const result = yield* reclaimFreelistPages(sql, {
              deadlineNanos: startNanos + Duration.toNanosUnsafe(Duration.seconds(5)),
              pauseBetweenBatches: Duration.millis(25),
            }).pipe(
              Effect.provideService(Clock.Clock, customClock),
              Effect.provideService(Statement.CurrentTransformer, (statement) => {
                const [text] = statement.compile();
                if (text.includes("wal_checkpoint")) checkpointStatements += 1;
                return Effect.succeed(statement);
              }),
            );
            assert.isAbove(result.reclaimedPages, 0);
            assert.isFalse(result.checkpointed);
            assert.equal(checkpointStatements, 0);
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drains online cleanup effects via EffectOutbox.awaitSettled without polling", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      yield* seedThreads([["t-drain-event", { lastActivity: OLD }]]);
      const plan = yield* planTopLevelThreadPrune();
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;

      const awaitedIds: Array<string> = [];
      let inFlightAwaits = 0;
      let maxInFlightAwaits = 0;
      const awaitingStarted = yield* Deferred.make<void>();
      const trackedOutbox: EffectOutbox.EffectOutboxV2Shape = {
        ...outbox,
        awaitSettled: (effectId) => {
          awaitedIds.push(effectId);
          return Effect.acquireUseRelease(
            Effect.sync(() => {
              inFlightAwaits += 1;
              maxInFlightAwaits = Math.max(maxInFlightAwaits, inFlightAwaits);
            }),
            () =>
              Deferred.succeed(awaitingStarted, undefined).pipe(
                Effect.andThen(outbox.awaitSettled(effectId)),
              ),
            () =>
              Effect.sync(() => {
                inFlightAwaits -= 1;
              }),
          );
        },
      };

      const pruning = yield* executeTopLevelThreadPrune(plan, {
        sql,
        effectOutbox: trackedOutbox,
        eventSink,
        projectionStore,
        projectionMaintenance,
        idAllocator,
        mode: "online",
        reclaimDeadlineNanos:
          (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(Duration.seconds(30)),
        waitForCleanupEffects: true,
      }).pipe(Effect.forkScoped);

      yield* Deferred.await(awaitingStarted);
      assert.isAbove(awaitedIds.length, 0);
      assert.equal(maxInFlightAwaits, 1);
      const cancelled = yield* outbox.cancelUnsettled({
        threadId: ThreadId.make("t-drain-event"),
        effectTypes: [
          "scheduled-tasks.cleanup",
          "terminal.cleanup",
          "preview.cleanup",
          "attachment.cleanup",
        ],
        reason: "test settled",
      });
      yield* outbox.signalCancellations(cancelled);

      const result = yield* Fiber.join(pruning);
      assert.equal(result.prunedThreadCount, 1);
      assert.equal(maxInFlightAwaits, 1);
      assert.equal(yield* countContentRows("t-drain-event"), 0);
    }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "offline cleanup preserves attachments of previously-deleted run-fork ancestors held unpurged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const attachmentsDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-prune-held-ancestor-attach-",
          });

          const srcId = ThreadId.make("t-src-held");
          const heldAtt = createAttachmentId("t-src-held", ".txt")!;
          const heldPath = path.join(attachmentsDir, `${heldAtt}.txt`);
          yield* fs.writeFileString(heldPath, "held-ancestor-file");

          yield* seedThreads([
            ["t-src-held", { lastActivity: OLD, deletedAt: OLD }],
            [
              "t-fork-only",
              {
                lastActivity: OLD,
                lineage: childLineage("t-src-held", "fork"),
                forkedFrom: {
                  type: "run",
                  threadId: srcId,
                  runId: RunId.make("run:t-src-held"),
                },
              },
            ],
          ]);

          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO orchestration_v2_projection_context_transfers (
              context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
            ) VALUES (
              'xfer:fork-only', ${srcId}, 't-fork-only', NULL, 'fork', 'consumed', ${OLD}, '{}'
            )
          `;
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET run_id = ${RunId.make("run:t-src-held")},
                payload_json = json_set(
                  payload_json,
                  '$.runId', ${RunId.make("run:t-src-held")},
                  '$.attachments',
                  json(${JSON.stringify([
                    {
                      type: "file",
                      id: heldAtt,
                      name: "held.txt",
                      mimeType: "text/plain",
                      sizeBytes: 18,
                    },
                  ])})
                )
            WHERE thread_id = ${srcId} AND message_id = 'msg:t-src-held'
          `;
          yield* sql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id, command_id, thread_id, effect_type, payload_json,
              status, attempt_count, available_at, created_at, updated_at
            ) VALUES (
              'eff:src-held:cleanup', 'cmd:src-held', ${srcId}, 'terminal.cleanup',
              '{"type":"terminal.cleanup"}', 'pending', 0, ${OLD}, ${OLD}, ${OLD}
            )
          `;

          const plan = yield* planTopLevelThreadPrune();
          assert.deepEqual([...plan.threadIds], ["t-fork-only"]);

          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

          const result = yield* executeTopLevelThreadPrune(plan, {
            sql,
            eventSink,
            projectionStore,
            projectionMaintenance,
            idAllocator,
            threadCommands,
            mode: "offline",
            attachmentsDir,
          });

          assert.equal(result.prunedThreadCount, 1);
          assert.isTrue(yield* fs.exists(heldPath));

          // Deferred cleanup is queued behind the existing hold on t-src-held, so the hold runs
          // first, database maintenance cannot purge t-src-held before attachment cleanup settles,
          // and once the hold clears, attachment cleanup and content purge follow in order.
          const firstClaim = Option.getOrThrow(
            yield* outbox.claimNext({
              lane: "housekeeping",
              workerId: "w-1",
            }),
          );
          assert.equal(firstClaim.id, "eff:src-held:cleanup");
          assert.equal(firstClaim.request.type, "terminal.cleanup");
          yield* outbox.succeed({ effectId: firstClaim.id, workerId: "w-1" });

          // Maintenance sweep still waits while deferred attachment.cleanup is pending.
          yield* projectionMaintenance.pruneEventStore();
          assert.isAbove(yield* countContentRows(srcId), 0);

          const secondClaim = Option.getOrThrow(
            yield* outbox.claimNext({
              lane: "housekeeping",
              workerId: "w-1",
            }),
          );
          assert.equal(secondClaim.threadId, srcId);
          assert.deepEqual(secondClaim.request, {
            type: "attachment.cleanup",
            attachmentIds: [heldAtt],
          });
          yield* outbox.succeed({ effectId: secondClaim.id, workerId: "w-1" });

          // Once attachment.cleanup settles, maintenance sweeps and purges the ancestor rows.
          yield* projectionMaintenance.pruneEventStore();
          assert.equal(yield* countContentRows(srcId), 0);
        }),
      ).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "holds idle forks whose deleted run-fork ancestor has a pending merge-back or active subagent",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-live-target", { lastActivity: THREE_DAYS_AGO }],
          ["t-anc-merge", { lastActivity: OLD, deletedAt: OLD }],
          ["t-anc-damaged-fork", { lastActivity: OLD, deletedAt: OLD }],
          [
            "t-fork-anc-merge",
            {
              lastActivity: OLD,
              lineage: childLineage("t-anc-merge", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-anc-merge"),
                runId: RunId.make("run:t-anc-merge"),
              },
            },
          ],
          ["t-live-parent", { lastActivity: THREE_DAYS_AGO }],
          ["t-anc-subagent", { lastActivity: OLD, deletedAt: OLD }],
          [
            "t-fork-anc-subagent",
            {
              lastActivity: OLD,
              lineage: childLineage("t-anc-subagent", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-anc-subagent"),
                runId: RunId.make("run:t-anc-subagent"),
              },
            },
          ],
        ]);

        const sql = yield* SqlClient.SqlClient;
        // Pending merge-back reaches t-anc-merge through a fork row with damaged JSON.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = '{damaged'
          WHERE thread_id = 't-anc-damaged-fork'
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
          ) VALUES
            ('xfer:anc-damaged-fork', 't-anc-merge', 't-anc-damaged-fork', NULL, 'fork', 'consumed', ${OLD}, '{}'),
            ('xfer:anc-merge', 't-anc-damaged-fork', 't-live-target', NULL, 'merge_back', 'pending', ${OLD}, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
            status, updated_at, payload_json
          ) VALUES (
            'sub:anc-subagent', 't-live-parent', 'run:t-live-parent', 'node:t-live-parent',
            'codex', 't-anc-subagent', 'app_owned', 'running', ${OLD}, '{}'
          )
        `;

        const heldPlan = yield* planTopLevelThreadPrune();
        assert.deepEqual(heldPlan.threadIds, []);
        assert.equal(heldPlan.keptThreadCount, 2);

        // Executing a stale plan is also rejected atomically inside the transaction.
        const staleResult = yield* runOfflineExecution({
          ...heldPlan,
          threadIds: [ThreadId.make("t-fork-anc-merge"), ThreadId.make("t-fork-anc-subagent")],
        });
        assert.equal(staleResult.prunedThreadCount, 0);
        assert.equal(staleResult.skippedThreadCount, 2);

        // Once both holds clear, both forks become eligible.
        yield* sql`
          UPDATE orchestration_v2_projection_context_transfers
          SET status = 'consumed'
          WHERE context_transfer_id = 'xfer:anc-merge'
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET status = 'completed'
          WHERE subagent_id = 'sub:anc-subagent'
        `;
        const releasedPlan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...releasedPlan.threadIds].sort(), [
          "t-fork-anc-merge",
          "t-fork-anc-subagent",
        ]);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "checks each ancestor once on a stuck run-fork chain instead of re-checking quadratically",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        yield* seedThreads([
          ["t-stuck-0", { lastActivity: OLD }],
          [
            "t-stuck-1",
            {
              lastActivity: OLD,
              lineage: childLineage("t-stuck-0", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-stuck-0"),
                runId: RunId.make("run:t-stuck-0"),
              },
            },
          ],
          [
            "t-stuck-2",
            {
              lastActivity: OLD,
              lineage: childLineage("t-stuck-1", "fork"),
              forkedFrom: {
                type: "run",
                threadId: ThreadId.make("t-stuck-1"),
                runId: RunId.make("run:t-stuck-1"),
              },
            },
          ],
        ]);

        const plan = yield* planTopLevelThreadPrune();
        assert.deepEqual([...plan.threadIds], ["t-stuck-2", "t-stuck-1", "t-stuck-0"]);

        const sql = yield* SqlClient.SqlClient;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const purgeCalls: Array<ThreadId> = [];
        let unpurgedCheckQueries = 0;

        const result = yield* executeTopLevelThreadPrune(plan, {
          sql,
          eventSink,
          projectionStore,
          projectionMaintenance: {
            ...projectionMaintenance,
            purgeDeletedThread: (id) =>
              Effect.gen(function* () {
                purgeCalls.push(id);
                if (id === ThreadId.make("t-stuck-2")) {
                  for (const stuckId of ["t-stuck-0", "t-stuck-1", "t-stuck-2"]) {
                    yield* sql`
                      INSERT INTO orchestration_v2_effect_outbox (
                        effect_id, command_id, thread_id, effect_type, payload_json,
                        status, attempt_count, available_at, created_at, updated_at
                      ) VALUES (
                        ${`eff:${stuckId}:stuck`}, ${`cmd:${stuckId}`}, ${stuckId}, 'terminal.cleanup', '{}',
                        'running', 1, ${NOW}, ${NOW}, ${NOW}
                      )
                    `.pipe(Effect.orDie);
                  }
                }
                return yield* projectionMaintenance.purgeDeletedThread(id);
              }),
          },
          idAllocator,
          mode: "offline",
        }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [text] = statement.compile();
            if (text.includes("effect.effect_type <> 'thread-title.generate'")) {
              unpurgedCheckQueries += 1;
            }
            return Effect.succeed(statement);
          }),
        );

        assert.equal(result.prunedThreadCount, 3);
        assert.deepEqual(purgeCalls, [
          ThreadId.make("t-stuck-2"),
          ThreadId.make("t-stuck-1"),
          ThreadId.make("t-stuck-0"),
        ]);
        assert.equal(unpurgedCheckQueries, 1);
      }).pipe(Effect.provide(makeMemoryLayer())),
  );

  it.effect(
    "buildPostOrderThreadDag and buildSplitPostOrderThreadDag produce identical post-order",
    () =>
      Effect.sync(() => {
        const makeRow = (id: string, parent: string | null, fork: string | null): ThreadDagRow => ({
          thread_id: id,
          deleted_at: null,
          parent_thread_id: parent,
          relationship_to_parent: parent === null ? null : fork === null ? "subagent" : "fork",
          creation_source: "web",
          fork_source_thread_id: fork,
          side_chat: null,
          workflow_step: null,
          has_delegated_from: 0,
        });
        const unsorted: ReadonlyArray<ThreadDagRow> = [
          makeRow("c-fork", "a-root", "b-mid"),
          makeRow("a-root", null, null),
          makeRow("d-same", "a-root", "a-root"),
          makeRow("b-mid", "a-root", null),
          makeRow("e-leaf", "c-fork", "d-same"),
        ];
        const combined = buildPostOrderThreadDag(unsorted);
        const split = buildSplitPostOrderThreadDag(unsorted);
        assert.deepEqual(split.postOrder, combined.postOrder);
        assert.deepEqual(combined.childrenOf.get("a-root"), ["b-mid", "c-fork", "d-same"]);
        assert.deepEqual(split.parentChildrenOf.get("a-root"), ["b-mid", "c-fork", "d-same"]);
        assert.deepEqual(split.forkChildrenOf.get("a-root"), ["d-same"]);
        assert.deepEqual(split.forkChildrenOf.get("b-mid"), ["c-fork"]);
      }),
  );
});
