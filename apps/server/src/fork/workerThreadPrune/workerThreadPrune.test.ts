import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestShareId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  limitRecoveryCommand,
  MAX_OVERDUE_ARM_MS,
} from "../../orchestration-v2/usageLimitRecovery.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerOwnership from "../../serverOwnership.ts";
import * as ServerRuntimeState from "../../serverRuntimeState.ts";
import { isThreadInRecovery } from "./threadRecoveryCheck.ts";
import {
  planWorkerThreadPrune,
  prunePlannedThreads,
  verifyLiveSlice1Server,
  withPruneOwnershipFence,
  WorkerThreadPruneOwnershipError,
} from "./workerThreadPrune.ts";
import { getPrunedWorkerRecord } from "./sealedWorkerThreads.ts";
import {
  at,
  childLineage as childOf,
  makePruneBaseLayer,
  makePruneMessageEvent as message,
  makePruneThreadEvents as threadEvents,
  PRUNE_TEST_OLD as OLD,
  rootLineage as topLevel,
  type PruneThreadEventsOptions,
} from "./workerThreadPrune.testkit.ts";

const layer = makePruneBaseLayer();

const NOW = "2026-11-06T12:00:00.000Z";
const THREE_DAYS_AGO = "2026-11-03T12:00:00.000Z";
const RECENT = "2026-11-04T12:00:00.000Z";

const idle = { lastActivity: OLD, runStatus: "completed" } as const;
const worker = (id: string, overrides: PruneThreadEventsOptions = {}) =>
  threadEvents(id, {
    lineage: childOf("root", "subagent"),
    creationSource: "mcp",
    ...idle,
    ...overrides,
  });

const THREADS = {
  person: threadEvents("person", { lineage: topLevel("person"), creationSource: "web", ...idle }),
  bot: threadEvents("mcp:bot", { lineage: topLevel("mcp:bot"), creationSource: "mcp", ...idle }),
  idleWorker: worker("worker:idle", { lineage: childOf("mcp:bot", "subagent") }),
  idleWorkerChild: worker("worker:idle:child", { lineage: childOf("worker:idle", "subagent") }),
  providerNativeWorker: worker("worker:native", {
    lineage: childOf("person", "subagent"),
    creationSource: "provider",
  }),
  recentWorker: worker("worker:recent", {
    lineage: childOf("person", "subagent"),
    lastActivity: RECENT,
  }),
  runningWorker: worker("worker:running", {
    lineage: childOf("person", "subagent"),
    runStatus: "running",
  }),
  workerWithRecentChild: worker("worker:parent", { lineage: childOf("mcp:bot", "subagent") }),
  recentGrandchild: worker("worker:grandchild", {
    lineage: childOf("worker:parent", "subagent"),
    lastActivity: RECENT,
  }),
  forkedWorker: worker("worker:forked", { lineage: childOf("person", "subagent") }),
  personFork: threadEvents("person:fork", {
    lineage: childOf("worker:forked", "fork"),
    creationSource: "web",
    lastActivity: RECENT,
    runStatus: "completed",
  }),
};

const seed = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(NOW));
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({ events: Object.values(THREADS).flat() });
});

const readThread = (id: string) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { projection } = yield* store.getThreadSnapshot(ThreadId.make(id));
    return {
      thread: projection.thread,
      runs: projection.runs.length,
      messages: projection.messages.length,
    };
  });

describe("fork/workerThreadPrune", () => {
  it.effect(
    "prunes and seals only idle T3-controlled workers in post-order (never provider-native)",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const ids = Object.values(THREADS).map((events) => events[0]!.threadId);
        const before = yield* Effect.forEach(ids, readThread);

        // Bind a terminal provider session to worker:idle so we verify bindings are deleted on seal.
        const sessionId = ProviderSessionId.make("session:stopped:idle");
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            ${sessionId}, 'worker:idle', 'codex', 'stopped', 'gpt-6.1', ${OLD},
            ${JSON.stringify({ id: sessionId, threadId: "worker:idle", status: "stopped" })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id, thread_id
          ) VALUES (${sessionId}, 'worker:idle')
        `;

        const pruned = [ThreadId.make("worker:idle:child"), ThreadId.make("worker:idle")];
        const plan = yield* planWorkerThreadPrune();
        assert.deepStrictEqual(plan.threadIds, pruned);
        // 7 T3-controlled workers (worker:native is creationSource="provider" and excluded).
        assert.strictEqual(plan.workerThreadCount, 7);
        // Idle themselves, but a newer child or a person's fork still reads them.
        assert.strictEqual(plan.keptThreadCount, 2);

        const result = yield* prunePlannedThreads(plan, Effect.void).pipe(TestClock.withLive);
        assert.strictEqual(result.prunedThreadCount, 2);
        assert.strictEqual(result.rows.orchestration_v2_projection_messages, 2);

        const after = yield* Effect.forEach(ids, readThread);
        for (const [index, id] of ids.entries()) {
          const expected = pruned.includes(id)
            ? { ...before[index]!, messages: 0 }
            : before[index]!;
          assert.deepStrictEqual(after[index], expected, id);
        }

        // Pruned T3 workers are sealed in fork_pruned_worker_threads; provider-native worker is not.
        for (const id of pruned) {
          assert.isNotNull(yield* getPrunedWorkerRecord(sql, id));
        }
        assert.isNull(yield* getPrunedWorkerRecord(sql, ThreadId.make("worker:native")));

        // Terminal provider session bindings for sealed worker are deleted.
        const remainingBindings = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = 'worker:idle'
        `;
        assert.deepEqual(remainingBindings, []);

        assert.deepStrictEqual((yield* planWorkerThreadPrune()).threadIds, []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "respects configurable idleDays (>= 1) and traverses deleted tombstones in post-order",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...threadEvents("w1", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: THREE_DAYS_AGO,
              runStatus: "completed",
              createdAt: OLD,
            }),
            ...threadEvents("d-tombstone", {
              lineage: childOf("w1", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "completed",
              deletedAt: OLD,
            }),
            ...threadEvents("w2", {
              lineage: childOf("d-tombstone", "subagent"),
              creationSource: "mcp",
              lastActivity: THREE_DAYS_AGO,
              runStatus: "completed",
              createdAt: OLD,
            }),
          ],
        });

        // Default 7 days skips 3-day-old workers.
        const plan7 = yield* planWorkerThreadPrune({ idleDays: 7 });
        assert.deepStrictEqual(plan7.threadIds, []);

        // With idleDays: 2, dry-run simulates w2 sealing through tombstone d-tombstone so both w2 and w1 match live prune.
        const plan2 = yield* planWorkerThreadPrune({ idleDays: 2 });
        assert.deepStrictEqual(plan2.threadIds, [ThreadId.make("w2"), ThreadId.make("w1")]);

        const result = yield* prunePlannedThreads(
          {
            ...plan2,
            threadIds: [ThreadId.make("w1"), ThreadId.make("w2")],
          },
          Effect.void,
        ).pipe(TestClock.withLive);
        assert.strictEqual(result.prunedThreadCount, 2);
        assert.strictEqual(result.skippedThreadCount, 0);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a worker through one idle day after its interrupted provider turn ends", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("worker");
      const stopped = "2026-11-05T11:59:58.000Z";
      const completedAt = at("2026-11-05T12:00:00.000Z");
      yield* TestClock.setTime(Date.parse(NOW) - 1000);
      yield* sink.write({
        events: [
          ...THREADS.person,
          ...threadEvents(threadId, {
            lineage: childOf("person", "subagent"),
            creationSource: "mcp",
            createdAt: stopped,
            lastActivity: stopped,
            runStatus: "interrupted",
          }),
        ],
      });
      const original = yield* planWorkerThreadPrune({ idleDays: 1 });
      assert.deepStrictEqual(original.threadIds, [threadId]);

      yield* sink.write({
        events: [
          {
            type: "provider-turn.updated",
            id: EventId.make("event:interrupted"),
            threadId,
            runId: RunId.make("run:worker"),
            occurredAt: completedAt,
            payload: {
              id: ProviderTurnId.make("turn:worker"),
              providerThreadId: ProviderThreadId.make("provider:worker"),
              nodeId: NodeId.make("node:worker"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "interrupted",
              startedAt: at(stopped),
              completedAt,
            },
          },
        ],
      });
      const recent = yield* planWorkerThreadPrune({ idleDays: 1 });
      const pruning = yield* prunePlannedThreads(original, Effect.void).pipe(Effect.forkScoped);
      yield* TestClock.setTime(Date.parse(NOW));
      const result = yield* Fiber.join(pruning);
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        {
          planned: recent.threadIds,
          skipped: result.skippedThreadCount,
          seal: yield* getPrunedWorkerRecord(sql, threadId),
        },
        { planned: [], skipped: 1, seal: null },
      );

      assert.deepStrictEqual((yield* planWorkerThreadPrune({ idleDays: 1 })).threadIds, []);
      yield* TestClock.adjust(1);
      assert.deepStrictEqual((yield* planWorkerThreadPrune({ idleDays: 1 })).threadIds, [threadId]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps an idle worker that the server would resume after a restart", () =>
    Effect.gen(function* () {
      yield* seed;
      const threadId = ThreadId.make("worker:idle");
      const sink = yield* EventSink.EventSinkV2;
      // Recovery lists a thread whose command still runs.
      yield* sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("event:worker:idle:command"),
            threadId,
            occurredAt: at(OLD),
            payload: {
              id: TurnItemId.make("item:worker:idle:command"),
              type: "command_execution",
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              input: "make test",
              startedAt: at(OLD),
              completedAt: null,
              updatedAt: at(OLD),
            },
          },
        ],
      });
      const before = yield* readThread("worker:idle");

      const plan = yield* planWorkerThreadPrune();
      assert.deepStrictEqual(plan.threadIds, [ThreadId.make("worker:idle:child")]);
      assert.strictEqual(plan.keptThreadCount, 3);
      yield* prunePlannedThreads(plan, Effect.void).pipe(TestClock.withLive);
      assert.deepStrictEqual(yield* readThread("worker:idle"), before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps workers with holds (handoff, guestShare, titleRegeneration, PR watch, merge_back, active schedules)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...worker("w:handoff", {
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
            }),
            ...worker("w:guest", {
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
            }),
            ...worker("w:title-regen", {
              threadOverrides: {
                titleRegeneration: {
                  requestId: CommandId.make("cmd:title-regen"),
                  startedAt: at(OLD),
                },
              },
            }),
            ...worker("w:pr-watch", {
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
            }),
            ...worker("w:merge-back"),
            ...worker("w:sched-enabled"),
            ...worker("w:sched-running"),
            ...worker("w:sched-pending-outcome"),
            ...worker("w:sched-disabled-only"),
          ],
        });

        yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
        ) VALUES (
          'xfer-1', 'root', 'w:merge-back', NULL, 'merge_back', 'pending', ${OLD}, '{}'
        )
      `;
        const insertSchedule = (
          id: string,
          threadId: string | null,
          enabled: number,
          status: string,
          pendingOutcomeThreadId: string | null,
        ) => sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count, pending_outcome_thread_id
        ) VALUES (
          ${id}, ${id}, 'hi', ${enabled}, '{"type":"interval","intervalMinutes":60}', 'project:prune',
          ${threadId}, 'continue', '{"type":"root"}', '{"instanceId":"codex","model":"gpt-6.1"}',
          'full-access', 'default', 'user', 'web', ${OLD}, ${OLD}, NULL, NULL, ${status}, NULL, 0,
          ${pendingOutcomeThreadId}
        )
      `;
        yield* insertSchedule("sched-1", "w:sched-enabled", 1, "never", null);
        yield* insertSchedule("sched-2", "w:sched-running", 0, "running", null);
        yield* insertSchedule("sched-3", null, 0, "succeeded", "w:sched-pending-outcome");
        yield* insertSchedule("sched-4", "w:sched-disabled-only", 0, "succeeded", null);

        const plan = yield* planWorkerThreadPrune();
        assert.deepStrictEqual(plan.threadIds, [ThreadId.make("w:sched-disabled-only")]);
        assert.strictEqual(plan.keptThreadCount, 8);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "isThreadInRecovery is a superset of all 6 ProjectionStore recovery kinds plus dormant usage-limit recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = at(NOW);

        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...worker("w:queued", { runStatus: "queued" }),
            ...worker("w:restart", { runStatus: "starting" }),
            ...worker("w:steer"),
            ...worker("w:command"),
            ...worker("w:monitor"),
            ...worker("w:question"),
            ...worker("w:result"),
            ...worker("w:result-null-turn"),
            ...worker("w:queued-notice"),
            ...worker("w:deliv"),
            ...worker("w:sub-res", {
              forkedFrom: { type: "node", nodeId: NodeId.make("node:parent:1") },
            }),
            ...worker("w:limit-dormant-archived", { runStatus: "failed", archivedAt: OLD }),
            ...worker("w:limit-manual-snooze", {
              runStatus: "failed",
              threadOverrides: { snoozedUntil: at("2026-11-09T00:00:00.000Z") },
            }),
            ...worker("w:limit-optout", {
              runStatus: "failed",
              threadOverrides: {
                limitRecovery: {
                  requestId: CommandId.make("cmd:optout"),
                  runId: RunId.make("run:w:limit-optout"),
                  resetAt: "2026-11-07T00:00:00.000Z",
                  autoResume: false,
                  snooze: false,
                },
              },
            }),
            ...worker("w:limit-optout-snoozed", {
              runStatus: "failed",
              threadOverrides: {
                snoozedUntil: at("2026-11-08T00:00:00.000Z"),
                limitRecovery: {
                  requestId: CommandId.make("cmd:optout2"),
                  runId: RunId.make("run:w:limit-optout-snoozed"),
                  resetAt: "2026-11-07T00:00:00.000Z",
                  autoResume: false,
                  snooze: false,
                },
              },
            }),
          ],
        });

        // Restart continuation on w:restart
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.restartContinuationOfRunId', 'run:prev')
          WHERE run_id = 'run:w:restart'
        `;
        // Unread steer item on w:steer
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, type, status, ordinal, payload_json, updated_at
          ) VALUES (
            'item:steer', 'w:steer', 'run:w:steer', NULL, NULL, 'user_message', 'pending', 1,
            ${JSON.stringify({ inputIntent: "steer" })}, ${OLD}
          )
        `;
        for (const [id, notice] of [
          ["command", { source: { kind: "command" }, providerTurnId: "turn" }],
          ["monitor", { source: { kind: "monitor" }, providerTurnId: "turn" }],
          [
            "question",
            { source: { kind: "delegated_task" }, outcome: "updated", providerTurnId: "turn" },
          ],
          [
            "result",
            { source: { kind: "delegated_task" }, outcome: "completed", providerTurnId: "turn" },
          ],
          [
            "result-null-turn",
            { source: { kind: "delegated_task" }, outcome: "completed", providerTurnId: null },
          ],
          ["queued-notice", { source: { kind: "monitor" }, providerTurnId: null }],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, type, status, ordinal, payload_json, updated_at
            ) VALUES (
              ${`item:${id}`}, ${`w:${id}`}, ${`run:w:${id}`}, 'notification', 'pending', 1,
              ${JSON.stringify(notice)}, ${OLD}
            )
          `;
        }
        assert.isFalse(yield* isThreadInRecovery(sql, "w:queued-notice", now));
        // Delegated completion delivery on w:deliv
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.delegatedCompletion', json('{"disposition":"open","nextGeneration":1,"delivery":{"messageId":"m-1","taskIds":["t-1"]}}'))
          WHERE run_id = 'run:w:deliv'
        `;
        for (const tid of [
          "w:limit-dormant-archived",
          "w:limit-manual-snooze",
          "w:limit-optout",
          "w:limit-optout-snoozed",
        ]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, type, status, ordinal, payload_json, updated_at
            ) VALUES (
              ${`err:${tid}`}, ${tid}, ${`run:${tid}`}, NULL, NULL, 'error', 'failed', 1,
              ${JSON.stringify({
                failure: { class: "usage_limit", resetAt: "2026-11-07T00:00:00.000Z" },
              })}, ${OLD}
            )
          `;
        }

        const expectedByKind = {
          "queued-runs": [ThreadId.make("w:queued")],
          runtime: [ThreadId.make("w:queued"), ThreadId.make("w:restart")],
          "restart-continuations": [ThreadId.make("w:restart")],
          "subagent-results": [ThreadId.make("w:sub-res")],
          "delegated-completions": [ThreadId.make("w:deliv")],
          "unread-steers": [
            "w:steer",
            "w:command",
            "w:monitor",
            "w:question",
            "w:result",
            "w:result-null-turn",
          ].map((id) => ThreadId.make(id)),
        } as const;
        for (const [kind, expectedIds] of Object.entries(expectedByKind) as ReadonlyArray<
          readonly [keyof typeof expectedByKind, ReadonlyArray<ThreadId>]
        >) {
          const ids = yield* projections.getRecoveryThreadIds(kind);
          assert.deepStrictEqual([...ids].sort(), [...expectedIds].sort(), kind);
          for (const tid of ids) {
            assert.isTrue(
              yield* isThreadInRecovery(sql, tid, now),
              `Expected isThreadInRecovery(${tid}) to be true for recovery kind ${kind}`,
            );
          }
        }

        // Usage-limit recovery: archived dormant failure preserved, explicit autoResume=0 honored when unsnoozed, snoozedUntil > now preserved.
        assert.isTrue(yield* isThreadInRecovery(sql, "w:limit-dormant-archived", now));
        const snoozed = "w:limit-manual-snooze";
        assert.isTrue(yield* isThreadInRecovery(sql, snoozed, at("2026-11-08T12:00:00.000Z")));
        assert.isFalse(yield* isThreadInRecovery(sql, snoozed, at("2026-11-09T00:00:00.000Z")));
        assert.isFalse(yield* isThreadInRecovery(sql, "w:limit-optout", now));
        assert.isTrue(yield* isThreadInRecovery(sql, "w:limit-optout-snoozed", now));
      }).pipe(Effect.provide(layer)),
  );

  it.effect("holds refused usage-limit continuations until the server stops retrying", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = at(NOW);
      const threadId = ThreadId.make("w:refused");
      const events = worker(threadId, { runStatus: "failed" });
      yield* sink.write({ events });
      const initial = events.find((event) => event.type === "run.created")!;
      let source = initial.payload.id;
      for (const ordinal of [2, 3, 4, 5, 6]) {
        const runId = RunId.make(`run:refused:${ordinal}`);
        yield* sink.write({
          events: [
            {
              ...initial,
              id: EventId.make(`event:${runId}`),
              runId,
              payload: {
                ...initial.payload,
                id: runId,
                ordinal,
                usageLimitContinuationOfRunId: source,
              },
            },
            {
              type: "turn-item.updated",
              id: EventId.make(`event:error:${runId}`),
              threadId,
              occurredAt: at(OLD),
              payload: {
                id: TurnItemId.make(`error:${runId}`),
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "failed",
                title: null,
                startedAt: at(OLD),
                completedAt: at(OLD),
                updatedAt: at(OLD),
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Limit reached",
                  code: null,
                  retryable: true,
                },
              },
            },
          ],
        });
        const candidates = yield* projections.getLimitRecoveryCandidates({
          threadId,
          now,
          autoResume: true,
          snooze: false,
        });
        assert.strictEqual(candidates.length, ordinal < 5 ? 1 : 0);
        assert.strictEqual(
          yield* isThreadInRecovery(sql, threadId, at(OLD)),
          candidates.length > 0,
        );
        const candidate = candidates[0];
        if (candidate !== undefined) {
          const cutoff = Date.parse(candidate.usageLimitResetAt!) + MAX_OVERDUE_ARM_MS;
          for (const time of [cutoff, cutoff + 1, Date.parse(NOW)]) {
            assert.strictEqual(
              yield* isThreadInRecovery(sql, threadId, DateTime.makeUnsafe(time)),
              limitRecoveryCommand(candidate, true, time) !== null,
            );
          }
          const recovery = {
            runId,
            resetAt: candidate.usageLimitResetAt,
            autoResume: true,
            snooze: false,
          };
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.limitRecovery', json(${JSON.stringify(recovery)}))
            WHERE thread_id = ${threadId}
          `;
          assert.isTrue(yield* isThreadInRecovery(sql, threadId, now));
        }
        source = runId;
      }
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_remove(payload_json, '$.id')
        WHERE run_id = 'run:refused:2'
      `;
      assert.isFalse(yield* isThreadInRecovery(sql, threadId, now));
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "EXPLAIN QUERY PLAN confirms zero table scans on real single-thread indexed prune queries",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const plan = yield* planWorkerThreadPrune();
        const captured: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* prunePlannedThreads(plan, Effect.void).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [text, params] = statement.compile();
            captured.push([text, params]);
            return Effect.succeed(statement);
          }),
          TestClock.withLive,
        );

        const checks: ReadonlyArray<{
          readonly expectedIndex: string | null;
          readonly label: string;
          readonly match: (text: string) => boolean;
        }> = [
          {
            label: "thread recovery",
            expectedIndex: null,
            match: (t) => t.includes("$.inputIntent"),
          },
          {
            label: "usage limit recovery",
            expectedIndex: null,
            match: (t) => t.includes("$.usageLimitContinuationOfRunId"),
          },
          {
            label: "fork_threads_parent_idx",
            expectedIndex: "fork_threads_parent_idx",
            match: (t) =>
              t.includes("orchestration_v2_projection_threads") &&
              t.includes("$.lineage.parentThreadId") &&
              t.includes("= ?"),
          },
          {
            label: "fork_threads_fork_source_idx",
            expectedIndex: "fork_threads_fork_source_idx",
            match: (t) =>
              t.includes("orchestration_v2_projection_threads") &&
              t.includes("$.forkedFrom.threadId") &&
              t.includes("= ?"),
          },
          {
            label: "idx_fork_scheduled_tasks_thread",
            expectedIndex: "idx_fork_scheduled_tasks_thread",
            match: (t) => t.includes("scheduled_tasks") && t.includes("thread_id = ?"),
          },
          {
            label: "idx_fork_scheduled_tasks_pending_outcome",
            expectedIndex: "idx_fork_scheduled_tasks_pending_outcome",
            match: (t) =>
              t.includes("scheduled_tasks") && t.includes("pending_outcome_thread_id = ?"),
          },
          {
            label: "fork_pruned_worker_threads_pk",
            expectedIndex: null,
            match: (t) =>
              t.includes("SELECT thread_id, pruned_at") && t.includes("fork_pruned_worker_threads"),
          },
        ];

        for (const check of checks) {
          const entry = captured.find(([text]) => check.match(text));
          assert.isDefined(entry, `Expected prunePlannedThreads to execute ${check.label} query`);
          const [text, params] = entry!;
          const rows = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${text}`,
            params,
          );
          const planText = rows.map((r) => r.detail).join(" | ");
          assert.notMatch(planText, /\bSCAN\b/, `${check.label} unexpectedly scanned: ${planText}`);
          if (check.expectedIndex !== null) {
            assert.include(
              planText,
              check.expectedIndex,
              `${check.label} did not use expected index: ${planText}`,
            );
          }
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "ProjectionStore.getRecoveryThreadIds('runtime') excludes sealed workers from Arm 1 and Arm 2",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;

        yield* sink.write({
          events: [
            ...threadEvents("a-sealed-worker", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("z-live-sibling", {
              lineage: topLevel("z-live-sibling"),
              creationSource: "web",
              ...idle,
            }),
            ...threadEvents("owner-detached", {
              lineage: topLevel("owner-detached"),
              creationSource: "web",
              ...idle,
            }),
          ],
        });

        // Seal a-sealed-worker in ledger (note its thread_id sorts BEFORE z-live-sibling!).
        yield* sql`
          INSERT INTO fork_pruned_worker_threads (thread_id, pruned_at)
          VALUES ('a-sealed-worker', ${NOW})
        `;

        // Arm 1: running session shared by a-sealed-worker (alphabetically first) and z-live-sibling.
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            'sess-arm1', 'a-sealed-worker', 'codex', 'running', 'gpt-6.1', ${OLD},
            '{"id":"sess-arm1","status":"running"}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
          VALUES ('sess-arm1', 'a-sealed-worker'), ('sess-arm1', 'z-live-sibling')
        `;

        // Arm 2: running session whose only binding is the sealed worker, while sessions.thread_id is owner-detached.
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            'sess-arm2', 'owner-detached', 'codex', 'running', 'gpt-6.1', ${OLD},
            '{"id":"sess-arm2","status":"running"}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
          VALUES ('sess-arm2', 'a-sealed-worker')
        `;

        const runtimeIds = yield* projections.getRecoveryThreadIds("runtime");
        assert.include(runtimeIds, ThreadId.make("z-live-sibling"));
        assert.include(runtimeIds, ThreadId.make("owner-detached"));
        assert.notInclude(runtimeIds, ThreadId.make("a-sealed-worker"));
      }).pipe(Effect.provide(layer)),
  );

  const WAKE_UPS = {
    "it gets a new message": [message("worker:idle", 2, NOW)],
    "its planned child gets a new message": [message("worker:idle:child", 2, NOW)],
    "a fork of it is made after the plan": threadEvents("person:late-fork", {
      lineage: childOf("worker:idle", "fork"),
      creationSource: "web",
      lastActivity: NOW,
      runStatus: "completed",
      createdAt: NOW,
    }),
  };

  it.effect.each(Object.entries(WAKE_UPS))("keeps a planned worker when %s", ([, events]) =>
    Effect.gen(function* () {
      yield* seed;
      const plan = yield* planWorkerThreadPrune();
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events });
      const before = yield* readThread("worker:idle");

      const result = yield* prunePlannedThreads(plan, Effect.void).pipe(TestClock.withLive);
      assert.isAtLeast(result.skippedThreadCount, 1);
      assert.deepStrictEqual(yield* readThread("worker:idle"), before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["INCREMENTAL", true],
    ["NONE", false],
  ] as const)(
    "reports whether a running server returns freed pages (auto_vacuum %s)",
    ([mode, incrementalVacuum]) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`PRAGMA auto_vacuum = ${mode}`);
        yield* sql`VACUUM`;
        yield* seed;
        const result = yield* prunePlannedThreads(yield* planWorkerThreadPrune(), Effect.void).pipe(
          TestClock.withLive,
        );
        assert.strictEqual(result.incrementalVacuum, incrementalVacuum);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "dry-run on readonly SQLite connection succeeds with absent ledger and zero writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-ro-" });
        const dbPath = path.join(dir, "statev2.sqlite");

        // Initialize DB and drop fork_pruned_worker_threads to simulate pre-Slice-1 DB.
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE IF EXISTS fork_pruned_worker_threads`;
        }).pipe(
          Effect.provide(
            EventSink.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
                  Layer.provideMerge(
                    Layer.mergeAll(SqlitePersistence.layerFromPath(dbPath), NodeCrypto.layer),
                  ),
                ),
              ),
            ),
          ),
        );

        // Run planWorkerThreadPrune on a strictly readonly SQLite connection.
        const plan = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          return yield* planWorkerThreadPrune();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        assert.deepStrictEqual(plan.threadIds, [
          ThreadId.make("worker:idle:child"),
          ThreadId.make("worker:idle"),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ownership fence enforces --require-live-server, clears stale offline runtime state, and rejects older servers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-fence-" });
        const statePath = path.join(dir, "server-runtime.json");

        // 1. --require-live-server with no server fails loudly (never falls back to offline).
        const noServerErr = yield* verifyLiveSlice1Server(statePath).pipe(Effect.flip);
        assert.instanceOf(noServerErr, WorkerThreadPruneOwnershipError);
        assert.strictEqual(noServerErr.reason, "live_server_required");

        // 2. Offline mode acquires lock and deletes stale server-runtime.json with ownerId defined.
        const staleState = yield* ServerRuntimeState.makePersistedServerRuntimeState({
          config: { host: undefined, devUrl: undefined },
          port: 3773,
          sealedPrunedWorkers: true,
        });
        yield* ServerRuntimeState.persistServerRuntimeState({
          path: statePath,
          state: { ...staleState, ownerId: "stale-owner-id" },
        });
        yield* withPruneOwnershipFence(
          { serverRuntimeStatePath: statePath, requireLiveServer: false },
          ({ mode }) =>
            Effect.gen(function* () {
              assert.strictEqual(mode, "offline");
              // Stale runtime file was removed immediately after acquiring offline lock.
              assert.isFalse(yield* fs.exists(statePath));
              // Concurrent --require-live-server probe must fail loudly (not mistake offline lock for live server).
              const probe = yield* verifyLiveSlice1Server(statePath).pipe(Effect.flip);
              assert.instanceOf(probe, WorkerThreadPruneOwnershipError);
            }),
        );

        // 3. Running pre-Slice-1 server (holds lock, no sealedPrunedWorkers: true) is rejected loudly.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ServerOwnership.holdServerOwnershipLock(statePath);
            const oldServerState = yield* ServerRuntimeState.makePersistedServerRuntimeState({
              config: { host: undefined, devUrl: undefined },
              port: 3773,
            });
            yield* ServerRuntimeState.persistServerRuntimeState({
              path: statePath,
              state: { ...oldServerState, ownerId: "old-owner" },
            });
            const err = yield* withPruneOwnershipFence(
              { serverRuntimeStatePath: statePath, requireLiveServer: false },
              () => Effect.void,
            ).pipe(Effect.flip);
            assert.instanceOf(err, WorkerThreadPruneOwnershipError);
            assert.strictEqual(err.reason, "incompatible_live_server");

            // 4. Running Slice-1 server (holds lock + sealedPrunedWorkers: true) passes both modes!
            yield* ServerRuntimeState.persistServerRuntimeState({
              path: statePath,
              state: { ...oldServerState, ownerId: "slice1-owner", sealedPrunedWorkers: true },
            });
            const observedMode = yield* withPruneOwnershipFence(
              { serverRuntimeStatePath: statePath, requireLiveServer: true },
              ({ mode, beforeEachTransaction }) => beforeEachTransaction.pipe(Effect.as(mode)),
            );
            assert.strictEqual(observedMode, "live");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
