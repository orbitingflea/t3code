import {
  EventId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KeepAwake from "./KeepAwake.ts";
import {
  ES_CONTINUOUS,
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  NativeBinding,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("holdWindowsSleepInhibitorNative", () => {
  const binding = (calls: Array<number>, result: (flags: number) => number) =>
    ({
      DataType: FfiRs.DataType,
      load: ({ paramsValue }: { readonly paramsValue: ReadonlyArray<number> }) => {
        calls.push(paramsValue[0]!);
        return result(paramsValue[0]!);
      },
    }) as unknown as typeof FfiRs;

  it.effect(
    "holds until interrupted, then clears it; a rejected hold falls back without clearing",
    () =>
      Effect.gen(function* () {
        const calls: Array<number> = [];
        const acquired = yield* Deferred.make<void>();
        const fiber = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(calls, () => {
              Deferred.doneUnsafe(acquired, Effect.void);
              return ES_CONTINUOUS;
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED, ES_CONTINUOUS]);

        const rejected: Array<number> = [];
        const held = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(rejected, () => 0),
          ),
        );
        expect(held).toBe(false);
        expect(rejected).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED]);
      }),
  );
});

it.effect(
  "pull request watches keep the machine awake only while checks run on a live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const insertThread = (
        id: string,
        watch: object | undefined,
        options: { source?: string; archived?: boolean; deleted?: boolean } = {},
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            ${options.archived ? at : null}, ${options.deleted ? at : null},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/web",
                  number: 7,
                  source: options.source ?? "manual",
                  ...(watch === undefined ? {} : { watch }),
                },
              ],
            })}
          )
        `;

      yield* insertThread("unwatched", undefined);
      yield* insertThread("waiting-on-review", { checksPending: false });
      yield* insertThread("archived", { checksPending: true }, { archived: true });
      yield* insertThread("deleted", { checksPending: true }, { deleted: true });
      yield* insertThread("dismissed", { checksPending: true }, { source: "stack-dismissed" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('not-json', 'project-1', 'not-json', 'codex', 'full-access', 'default',
        ${at}, ${at}, 'not json')`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      yield* insertThread("checks-unread", {});
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'checks-unread'`;

      yield* insertThread("checks-running", { checksPending: true });
      const { queries, trace } = traceSqlRouting();
      expect(yield* trace(KeepAwake.hasActiveWork)).toBe(true);
      // Idle checks visit only watch candidates, not every linked thread's payload.
      const [check] = queries;
      expect(check).toBeDefined();
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${check!.query}`,
      );
      expect(plan.map((row) => row.detail).join("\n")).toContain(
        "orchestration_v2_projection_threads_pull_request_watch_idx",
      );
      // A watched pull request runs no provider CLI, so it does not hold back provider updates.
      expect(yield* KeepAwake.hasProviderWork).toBe(false);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a provider thread with background tasks still running keeps the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertProviderThread = (id: string, pendingBackgroundTasks: ReadonlyArray<object>) =>
      sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          ${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at},
          ${JSON.stringify({ status: "idle", pendingBackgroundTasks })}
        )
      `;

    yield* insertProviderThread("finished", []);
    // A background command the agent does not wait on is usually a dev server.
    yield* insertProviderThread("dev-server", [
      { kind: "command", taskId: "task-0", command: "vp run dev" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    yield* insertProviderThread("awaited-command", [
      { kind: "command", taskId: "task-2", command: "sleep 240", awaited: true },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'awaited-command'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES ('thread-deleted-owner', 'project-1', 'deleted', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, ${at}, '{}')`;
    yield* insertProviderThread("deleted-owner", [
      { kind: "subagent", taskId: "task-3", itemId: "item-3", runId: "run-3" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // Claude publishes a running Agent as a native subagent, with an empty task roster.
    yield* insertProviderThread("native", []);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES ('thread-native', 'project-1', 'native', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES ('agent', 'thread-native', 'parent', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 'agent'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    yield* insertProviderThread("background-agent", [
      {
        kind: "subagent",
        taskId: "task-1",
        itemId: "item-1",
        runId: "run-1",
        description: "Background agent",
      },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("only preparing, starting, and running runs keep the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertRun = (id: string, ordinal: number, status: string, payload = "{}") =>
      sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, ${payload}
        )
      `;

    yield* insertRun("run-completed", 1, "completed");
    yield* insertRun("run-queued", 2, "queued", '{"queueHeld":true}');
    // A held message can sit for days, so it must not hold back provider updates.
    expect(yield* KeepAwake.hasProviderWork).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"queueHeld":false}'
      WHERE run_id = 'run-queued'`;
    expect(yield* KeepAwake.hasProviderWork).toBe(true);

    yield* insertRun("run-waiting", 3, "waiting");
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    for (const [index, status] of (["preparing", "starting", "running"] as const).entries()) {
      const id = `run-${status}`;
      yield* insertRun(id, 4 + index, status);
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${id}`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "work of a task that repeats every two hours or less does not keep the machine awake",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES ('thread-1', 'project-1', 'patrol', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, '{}')`;
      const setSchedule = (schedule: object) =>
        sql`INSERT OR REPLACE INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count
      ) VALUES ('task-1', 'Patrol', 'Check', 1, ${JSON.stringify(schedule)}, 'project-1', '{}',
        '{}', 'full-access', 'default', 'user', 'web', ${at}, ${at}, 'never', 0)`;
      const hour = 60 * 60_000;
      const schedules = [
        [{ type: "interval", everyMs: 2 * hour }, false],
        [{ type: "interval", everyMs: 2 * hour + 1 }, true],
        [{ type: "fixed_time", timeOfDay: "09:00" }, true],
      ] as const;
      const expectHeldBySchedule = Effect.gen(function* () {
        for (const [schedule, held] of schedules) {
          yield* setSchedule(schedule);
          expect(yield* KeepAwake.hasActiveWork).toBe(held);
          // A provider update would still cut a patrol off.
          expect(yield* KeepAwake.hasProviderWork).toBe(true);
        }
      });

      yield* sql`INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES ('message-1', 'thread-1', 'run-1', 'user', 0, ${at}, ${at},
      ${JSON.stringify({ scheduledTaskId: "task-1" })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('run-1', 'thread-1', 1, 'claudeAgent', 'running', ${at},
      ${JSON.stringify({ userMessageId: "message-1" })})`;
      yield* expectHeldBySchedule;

      yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
      updated_at, payload_json
    ) VALUES ('delegated', 'thread-1', 'run-1', 'parent', 'claudeAgent', 'thread-2', 'app_owned',
      'running', ${at}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('run-2', 'thread-2', 1, 'claudeAgent', 'running', ${at}, '{}')`;
      yield* expectHeldBySchedule;

      // A steering restart replaces userMessageId with the steering message while keeping the original prompt.
      const steeredAt = "2026-09-01T00:01:00.000Z";
      yield* sql`INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES ('message-steer', 'thread-1', 'run-1', 'user', 0, ${steeredAt}, ${steeredAt}, '{}')`;
      yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = ${JSON.stringify({ userMessageId: "message-steer" })}
      WHERE run_id = 'run-1'`;
      yield* expectHeldBySchedule;

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, provider, status, updated_at, payload_json
    ) VALUES ('provider-1', 'thread-1', 'claudeAgent', 'idle', ${at}, ${JSON.stringify({
      pendingBackgroundTasks: [{ kind: "background_task", taskId: "bg-1", runId: "run-1" }],
    })})`;
      yield* expectHeldBySchedule;

      yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
      payload_json
    ) VALUES ('agent', 'thread-1', 'run-1', 'parent', 'claudeAgent', 'provider_native',
      'running', ${at}, '{}')`;
      yield* expectHeldBySchedule;

      // An ordinary run steered by a patrol message still keeps the machine awake.
      yield* sql`DELETE FROM orchestration_v2_projection_subagents`;
      yield* setSchedule({ type: "interval", everyMs: 2 * hour });
      yield* sql`INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES ('message-human', 'thread-1', 'run-human', 'user', 0, ${at}, ${at}, '{}'),
      ('message-patrol-steer', 'thread-1', 'run-human', 'user', 0, ${steeredAt}, ${steeredAt},
       ${JSON.stringify({ scheduledTaskId: "task-1" })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('run-human', 'thread-1', 2, 'claudeAgent', 'running', ${at},
      ${JSON.stringify({ userMessageId: "message-patrol-steer" })})`;
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "the work stream survives a large unrelated event and follows a background agent to its end",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread-1");
      const streamFailed = yield* Deferred.make<void>();
      const signals = yield* Queue.unbounded<boolean>();
      yield* (yield* KeepAwake.activeWork(KeepAwake.hasActiveWork)).pipe(
        Stream.runForEach((busy) => Queue.offer(signals, busy)),
        Effect.provide(
          Logger.layer(
            [
              Logger.make(
                ({ logLevel }) =>
                  logLevel === "Warn" && Deferred.doneUnsafe(streamFailed, Effect.void),
              ),
            ],
            { mergeWithExisting: false },
          ),
        ),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(signals)).toBe(false);

      // Over the live buffer's byte budget on its own.
      const [streaming] = yield* store.appendAgentEvents({
        events: [
          {
            id: EventId.make("event:large-tool-output"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("tool:large"),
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
              title: "Large command",
              input: "x".repeat(9 * 1024 * 1024),
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });
      const runId = RunId.make("run-1");
      const [runCreated] = yield* store.appendAgentEvents({
        events: [
          {
            id: EventId.make("event:run-created"),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("message-1"),
              rootNodeId: NodeId.make("node-1"),
              activeAttemptId: RunAttemptId.make("attempt-1"),
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 1, 'codex', 'running', ${at}, '{}')
    `;
      yield* store.publishCommitted([streaming!, runCreated!]);

      const next = yield* Effect.raceFirst(
        Queue.take(signals),
        Deferred.await(streamFailed).pipe(Effect.as("stream failed" as const)),
      );
      expect(next).toBe(true);

      // The run ends with an agent still going: progress is not read again, its end is.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${runId}`;
      const agentId = NodeId.make("agent-1");
      const publishAgent = (id: string, status: "running" | "completed") =>
        store
          .appendAgentEvents({
            events: [
              {
                id: EventId.make(`event:${id}`),
                type: "subagent.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: agentId,
                  threadId,
                  runId,
                  parentNodeId: NodeId.make("node-1"),
                  origin: "provider_native",
                  createdBy: "agent",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "",
                  title: null,
                  model: null,
                  status,
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          })
          .pipe(Effect.flatMap(store.publishCommitted));
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${threadId}, 'project-1', 'agent', 'claudeAgent', 'full-access', 'default',
      ${at}, ${at}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES (${agentId}, ${threadId}, 'node-1', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
      yield* publishAgent("agent-started", "running");
      expect(yield* Queue.take(signals)).toBe(true);
      yield* publishAgent("agent-progress", "running");
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'
      WHERE subagent_id = ${agentId}`;
      yield* publishAgent("agent-ended", "completed");
      expect(yield* Queue.take(signals)).toBe(false);
      // A read for the progress note would have queued a second false before this.
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'running'
      WHERE subagent_id = ${agentId}`;
      yield* publishAgent("agent-resumed", "running");
      expect(yield* Queue.take(signals)).toBe(true);
    }).pipe(
      Effect.provide(
        OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);

it.effect(
  "stops retrying without repeated warnings when systemd-inhibit is denied or missing, while retrying transient exits",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const runScenario = <E>(
        spawn: (
          index: number,
        ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
        afterFirstSpawn: (context: {
          readonly sql: SqlClient.SqlClient;
          readonly store: OrchestrationEventStore.OrchestrationEventStore["Service"];
          readonly spawns: () => number;
          readonly warnings: ReadonlyArray<string>;
          readonly infos: ReadonlyArray<string>;
        }) => Effect.Effect<void, E>,
      ) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* OrchestrationEventStore.OrchestrationEventStore;
          const now = yield* DateTime.now;
          const at = DateTime.formatIso(now);
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES ('run-1', 'thread-1', 1, 'codex', 'running', ${at}, '{}')
          `;
          let spawnCount = 0;
          const firstSpawned = yield* Deferred.make<void>();
          const warnings: Array<string> = [];
          const infos: Array<string> = [];
          const spawner = ChildProcessSpawner.make(() =>
            Effect.suspend(() => {
              const index = spawnCount++;
              return Deferred.succeed(firstSpawned, undefined).pipe(Effect.andThen(spawn(index)));
            }),
          );
          const loggerLayer = Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                const text = Array.isArray(message) ? String(message[0]) : String(message);
                if (logLevel === "Warn") warnings.push(text);
                if (logLevel === "Info") infos.push(text);
              }),
            ],
            { mergeWithExisting: false },
          );
          const layerEnv = Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Environment, {}),
            FileSystem.layerNoop({
              readFileString: () => Effect.succeed("6.8.0-generic"),
            }),
            ServerSettings.layerTest({ keepAwakeWhileAgentsWork: true }),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            loggerLayer,
          );
          yield* Layer.build(KeepAwake.layer.pipe(Layer.provide(layerEnv)));
          yield* Deferred.await(firstSpawned);
          yield* afterFirstSpawn({
            sql,
            store,
            spawns: () => spawnCount,
            warnings,
            infos,
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
          ),
        );

      const makeHandle = (options: {
        readonly pid: number;
        readonly stdout?: string;
        readonly stderr?: string;
        readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
        readonly onKill?: Effect.Effect<void>;
      }) =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(options.pid),
          exitCode: options.exitCode,
          exitStatus: options.exitCode.pipe(
            Effect.map((code) => ({ _tag: "Exited" as const, code })),
          ),
          isRunning: Effect.succeed(false),
          kill: () => options.onKill ?? Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout:
            options.stdout === undefined
              ? Stream.empty
              : Stream.succeed(encoder.encode(options.stdout)),
          stderr:
            options.stderr === undefined
              ? Stream.empty
              : Stream.succeed(encoder.encode(options.stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });

      yield* runScenario(
        (index) =>
          Effect.succeed(
            makeHandle({
              pid: 100 + index,
              stderr: "Failed to inhibit: Access denied\n",
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ({ sql, store, spawns, warnings, infos }) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("20 minutes");
            expect(spawns()).toBe(1);
            expect(warnings).toEqual([]);
            expect(infos).toContain("keep-awake sleep inhibitor unavailable");

            const now = yield* DateTime.now;
            const at = DateTime.formatIso(now);
            const threadId = ThreadId.make("thread-1");
            const publishRun = (
              id: string,
              type: "run.created" | "run.updated",
              status: "running" | "completed",
            ) =>
              store
                .appendAgentEvents({
                  events: [
                    {
                      id: EventId.make(`event:${id}`),
                      type,
                      threadId,
                      occurredAt: now,
                      payload: {
                        id: RunId.make(id),
                        threadId,
                        ordinal: 2,
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("codex"),
                          model: "gpt-5",
                        },
                        providerThreadId: null,
                        userMessageId: MessageId.make("message-1"),
                        rootNodeId: NodeId.make("node-1"),
                        activeAttemptId: RunAttemptId.make("attempt-1"),
                        status,
                        requestedAt: now,
                        startedAt: now,
                        completedAt: status === "completed" ? now : null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    },
                  ],
                })
                .pipe(Effect.flatMap(store.publishCommitted));

            yield* sql`DELETE FROM orchestration_v2_projection_runs`;
            yield* publishRun("run-1", "run.updated", "completed");
            yield* TestClock.adjust("2 minutes");

            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, status, requested_at, payload_json
              ) VALUES ('run-2', 'thread-1', 2, 'codex', 'running', ${at}, '{}')
            `;
            yield* publishRun("run-2", "run.created", "running");
            yield* TestClock.adjust("1 minute");

            expect(spawns()).toBe(1);
            expect(warnings).toEqual([]);
          }),
      );

      yield* runScenario(
        () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcessSpawner",
              method: "spawn",
              pathOrDescriptor: "systemd-inhibit",
            }),
          ),
        ({ spawns, warnings, infos }) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("20 minutes");
            expect(spawns()).toBe(1);
            expect(warnings).toEqual([]);
            expect(infos).toContain("keep-awake sleep inhibitor unavailable");
          }),
      );

      const secondSpawned = yield* Deferred.make<void>();
      const keepAlive = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* runScenario(
        (index) => {
          if (index === 0) {
            return Effect.succeed(
              makeHandle({
                pid: 200,
                stdout: "\n",
                stderr: "logind restarted\n",
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              }),
            );
          }
          return Deferred.succeed(secondSpawned, undefined).pipe(
            Effect.as(
              makeHandle({
                pid: 201,
                stdout: "\n",
                exitCode: Deferred.await(keepAlive),
                onKill: Deferred.succeed(keepAlive, ChildProcessSpawner.ExitCode(0)).pipe(
                  Effect.asVoid,
                ),
              }),
            ),
          );
        },
        ({ spawns, warnings }) =>
          Effect.gen(function* () {
            yield* TestClock.adjust("5 seconds");
            yield* Deferred.await(secondSpawned);
            expect(spawns()).toBe(2);
            expect(warnings).toEqual(["keep-awake sleep inhibitor stopped"]);
          }),
      );
    }),
);
