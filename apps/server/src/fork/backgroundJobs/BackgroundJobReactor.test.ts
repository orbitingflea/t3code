import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import {
  BackgroundJobReactor,
  layer as backgroundJobReactorLayer,
} from "./BackgroundJobReactor.ts";
import {
  BackgroundJobService,
  layer as backgroundJobServiceLayer,
} from "./BackgroundJobService.ts";
import {
  type BackgroundJobRecord,
  JOB_EXIT_FILE,
  JOB_LOG_FILE,
  makeBackgroundJobStore,
} from "./BackgroundJobStore.ts";

type DispatchedMessage = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

function makeThreadShell(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-12-12T20:00:00.000Z");
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: "Test thread",
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("pi"),
      model: "claude-opus-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdBy: "user",
    creationSource: "ui",
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    tags: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    autoSettleDisabledAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

type DispatchFailure = "transient" | "rejected";

interface FakeThreadsHarness {
  readonly dispatched: Array<DispatchedMessage>;
  readonly settled: Array<ThreadId>;
  readonly setFailDispatch: (failure: DispatchFailure | null) => void;
  readonly layer: Layer.Layer<ThreadManagementService.ThreadManagementService>;
}

function makeFakeThreads(
  shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
): FakeThreadsHarness {
  const dispatched: Array<DispatchedMessage> = [];
  const settled: Array<ThreadId> = [];
  let dispatchFailure: DispatchFailure | null = null;

  const service = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    dispatch: (command: OrchestrationV2Command) => {
      const { commandId, type: commandType } = command;
      if (dispatchFailure === "transient") {
        return Effect.fail(
          new OrchestratorDispatchError({ commandId, commandType, cause: "transient db busy" }),
        );
      }
      if (dispatchFailure === "rejected") {
        return Effect.fail(
          new OrchestratorCommandPreviouslyRejectedError({
            commandId,
            commandType,
            detail: "transient db busy",
          }),
        );
      }
      if (command.type === "message.dispatch") {
        dispatched.push(command);
      }
      return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
    },
    recoverDelegatedTask: (threadId: ThreadId) => Effect.sync(() => void settled.push(threadId)),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];

  return {
    dispatched,
    settled,
    setFailDispatch: (failure) => {
      dispatchFailure = failure;
    },
    layer: Layer.succeed(ThreadManagementService.ThreadManagementService, service),
  };
}

const makeReactorTestLayer = (
  baseDir: string,
  threadsLayer: FakeThreadsHarness["layer"],
  reads: Array<string> = [],
) => {
  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const serviceLayer = backgroundJobServiceLayer.pipe(
    Layer.updateService(FileSystem.FileSystem, (fs) => ({
      ...fs,
      readDirectory: (path, options) => {
        reads.push(path);
        return fs.readDirectory(path, options);
      },
      readFileString: (path, options) => {
        reads.push(path);
        return fs.readFileString(path, options);
      },
    })),
    Layer.provideMerge(configLayer),
    Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return backgroundJobReactorLayer.pipe(
    Layer.provideMerge(serviceLayer),
    Layer.provide(threadsLayer),
  );
};

const withTempDir = <A, E, R>(fn: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-reactor-test-" });
      return yield* fn(dir);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const seedJobOnDisk = Effect.fn("BackgroundJobReactor.test.seedJobOnDisk")(function* (input: {
  readonly record: BackgroundJobRecord;
  readonly log?: string;
  readonly exitFile?: string;
}) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
  const paths = store.jobPaths(input.record.id)!;
  yield* fileSystem.makeDirectory(paths.dir, { recursive: true });
  yield* store.writeRecord(input.record);
  if (input.log !== undefined) {
    yield* fileSystem.writeFileString(path.join(paths.dir, JOB_LOG_FILE), input.log);
  }
  if (input.exitFile !== undefined) {
    yield* fileSystem.writeFileString(path.join(paths.dir, JOB_EXIT_FILE), input.exitFile);
  }
  return paths;
});

it.effect("wakes the thread with exit code, log path, and tail once, then marks delivered", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-wake-1");
      const reads: Array<string> = [];
      const threads = makeFakeThreads(new Map([[threadId, makeThreadShell(threadId)]]));

      yield* Effect.gen(function* () {
        const paths = yield* seedJobOnDisk({
          record: {
            id: "job_0001",
            threadId,
            runId: RunId.make("run-starter"),
            command: "pnpm test",
            cwd: dir,
            name: "unit-tests",
            startedAt: "2026-12-12T20:00:00.000Z",
          },
          log: "line 1\nline 2\nall 12 passed\n",
          exitFile: "0\n",
        });

        const reactor = yield* BackgroundJobReactor;
        const service = yield* BackgroundJobService;
        yield* reactor.sweep;
        expect(reads).toContain(paths.recordPath);
        reads.length = 0;
        yield* reactor.sweep;
        expect(reads).toEqual([]);

        expect(threads.dispatched).toHaveLength(1);
        const wake = threads.dispatched[0]!;
        expect(wake.threadId).toBe(threadId);
        expect(wake.commandId).toBe("background-job:wake:job_0001");
        expect(wake.dispatchMode).toEqual({ type: "queue_after_active" });
        expect(wake.createdBy).toBe("agent");
        expect(wake.creationSource).toBe("server");
        expect(wake.notification).toEqual({
          sourceRunId: "run-starter",
          source: { kind: "command", commandCount: 1 },
          outcome: "completed",
          summary: 'Command "unit-tests" finished (exit 0)',
          detail: "pnpm test",
        });
        expect(wake.text).toContain("job_0001");
        expect(wake.text).toContain("exit 0");
        expect(wake.text).toContain(paths.logPath);
        expect(wake.text).toContain("all 12 passed");

        const jobs = yield* service.list(threadId);
        expect(jobs[0]!.delivered).toBe(true);
        expect(jobs[0]!.exitCode).toBe(0);
      }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer, reads)));

      // A restarted reactor reading the same stateDir must not re-deliver.
      yield* Effect.gen(function* () {
        const restarted = yield* BackgroundJobReactor;
        yield* restarted.sweep;
        expect(threads.dispatched).toHaveLength(1);
      }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
    }),
  ),
);

it.effect("retries after a transient dispatch failure and delivers once dispatch recovers", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-retry");
      const threads = makeFakeThreads(new Map([[threadId, makeThreadShell(threadId)]]));
      threads.setFailDispatch("transient");

      yield* Effect.gen(function* () {
        yield* seedJobOnDisk({
          record: {
            id: "job_retry",
            threadId,
            command: "make build",
            cwd: dir,
            startedAt: "2026-12-12T20:00:00.000Z",
          },
          log: "build failed\n",
          exitFile: "2\n",
        });

        const reactor = yield* BackgroundJobReactor;
        const service = yield* BackgroundJobService;

        yield* reactor.sweep;
        expect(threads.dispatched).toHaveLength(0);
        expect(threads.settled).toEqual([]);
        expect((yield* service.list(threadId))[0]!.delivered).toBe(false);

        threads.setFailDispatch(null);
        yield* reactor.sweep;
        expect(threads.dispatched).toHaveLength(1);
        expect(threads.dispatched[0]!.notification?.outcome).toBe("failed");
        expect(threads.dispatched[0]!.text).toContain("exit 2");
        expect(threads.settled).toEqual([threadId]);
        expect((yield* service.list(threadId))[0]!.delivered).toBe(true);
      }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
    }),
  ),
);

it.effect("ends a job whose wake the orchestrator rejected for good", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-rejected");
      const threads = makeFakeThreads(new Map([[threadId, makeThreadShell(threadId)]]));
      threads.setFailDispatch("rejected");

      yield* Effect.gen(function* () {
        yield* seedJobOnDisk({
          record: {
            id: "job_rejected",
            threadId,
            command: "make build",
            cwd: dir,
            startedAt: "2026-12-12T20:00:00.000Z",
          },
          exitFile: "0\n",
        });
        yield* (yield* BackgroundJobReactor).sweep;
        expect(threads.settled).toEqual([threadId]);
        expect((yield* (yield* BackgroundJobService).list(threadId))[0]!.delivered).toBe(true);
      }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
    }),
  ),
);

it.effect(
  "skips waking archived threads and stopped jobs, and handles dead processes with no exit file",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const archivedThreadId = ThreadId.make("thread-archived");
        const liveThreadId = ThreadId.make("thread-live");
        const threads = makeFakeThreads(
          new Map([
            [
              archivedThreadId,
              makeThreadShell(archivedThreadId, {
                archivedAt: DateTime.makeUnsafe("2026-12-12T20:05:00.000Z"),
              }),
            ],
            [liveThreadId, makeThreadShell(liveThreadId)],
          ]),
        );

        yield* Effect.gen(function* () {
          yield* seedJobOnDisk({
            record: {
              id: "job_archived",
              threadId: archivedThreadId,
              command: "echo archived",
              cwd: dir,
              startedAt: "2026-12-12T20:00:00.000Z",
            },
            exitFile: "0\n",
          });
          yield* seedJobOnDisk({
            record: {
              id: "job_stopped",
              threadId: liveThreadId,
              command: "sleep 60",
              cwd: dir,
              startedAt: "2026-12-12T20:00:00.000Z",
              stoppedAt: "2026-12-12T20:00:05.000Z",
            },
            exitFile: "143\n",
          });
          yield* seedJobOnDisk({
            record: {
              id: "job_killed_no_exit",
              threadId: liveThreadId,
              command: "oom-job",
              cwd: dir,
              // Guaranteed non-existent PID, started at TestClock epoch 0.
              pid: 999_999_999,
              startedAt: "1970-01-01T00:00:00.000Z",
            },
            log: "partial output before SIGKILL\n",
          });

          const reactor = yield* BackgroundJobReactor;
          const service = yield* BackgroundJobService;
          // Within startup grace window, missing PID without exit file is not yet declared dead.
          yield* reactor.sweep;
          expect(threads.dispatched).toHaveLength(0);

          yield* TestClock.adjust("5 seconds");
          yield* reactor.sweep;

          expect(threads.dispatched).toHaveLength(1);
          const wake = threads.dispatched[0]!;
          expect(wake.threadId).toBe(liveThreadId);
          expect(wake.commandId).toBe("background-job:wake:job_killed_no_exit");
          expect(wake.notification?.outcome).toBe("unknown");
          expect(wake.text).toContain("exited without an exit code");

          // A wake the thread never gets must not hold a delegated task open.
          expect(threads.settled).toContain(archivedThreadId);
          const archivedJobs = yield* service.list(archivedThreadId);
          expect(archivedJobs[0]!.delivered).toBe(true);
        }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
      }),
    ),
);

it.effect(
  "skips waking stopped delegated threads while still waking stopped top-level and restart-cancelled delegated threads",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const stoppedSubagent = ThreadId.make("thread-subagent-stopped");
        const stoppedRemote = ThreadId.make("thread-remote-stopped");
        const stoppedTopLevel = ThreadId.make("thread-top-level-stopped");
        const restartCancelledSubagent = ThreadId.make("thread-subagent-restart");
        const threads = makeFakeThreads(
          new Map([
            [
              stoppedSubagent,
              makeThreadShell(stoppedSubagent, {
                lineage: {
                  rootThreadId: ThreadId.make("thread-root"),
                  parentThreadId: ThreadId.make("thread-root"),
                  relationshipToParent: "subagent",
                },
                latestRunStopRequested: true,
              }),
            ],
            [
              stoppedRemote,
              makeThreadShell(stoppedRemote, {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env-parent"),
                  threadId: ThreadId.make("thread-remote-parent"),
                  title: "Parent",
                },
                latestRunStopRequested: true,
              }),
            ],
            [
              stoppedTopLevel,
              makeThreadShell(stoppedTopLevel, {
                latestRunStopRequested: true,
              }),
            ],
            [
              restartCancelledSubagent,
              makeThreadShell(restartCancelledSubagent, {
                lineage: {
                  rootThreadId: ThreadId.make("thread-root"),
                  parentThreadId: ThreadId.make("thread-root"),
                  relationshipToParent: "subagent",
                },
                status: "cancelled",
                latestRunStopRequested: false,
              }),
            ],
          ]),
        );

        yield* Effect.gen(function* () {
          for (const [id, threadId] of [
            ["job_subagent_stopped", stoppedSubagent],
            ["job_remote_stopped", stoppedRemote],
            ["job_top_level_stopped", stoppedTopLevel],
            ["job_subagent_restart", restartCancelledSubagent],
          ] as const) {
            yield* seedJobOnDisk({
              record: {
                id,
                threadId,
                command: `echo ${id}`,
                cwd: dir,
                startedAt: "2026-12-12T20:00:00.000Z",
              },
              exitFile: "0\n",
            });
          }

          const reactor = yield* BackgroundJobReactor;
          const service = yield* BackgroundJobService;
          yield* reactor.sweep;

          expect(threads.dispatched.map((message) => message.threadId).toSorted()).toEqual(
            [restartCancelledSubagent, stoppedTopLevel].toSorted(),
          );
          expect(threads.settled).toContain(stoppedSubagent);
          expect(threads.settled).toContain(stoppedRemote);
          expect((yield* service.list(stoppedSubagent))[0]!.delivered).toBe(true);
          expect((yield* service.list(stoppedRemote))[0]!.delivered).toBe(true);
        }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
      }),
    ),
);
