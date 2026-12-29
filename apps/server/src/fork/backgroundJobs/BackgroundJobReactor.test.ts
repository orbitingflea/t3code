import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import { makeThreadShell, withTempDir } from "./backgroundJobs.testkit.ts";

type DispatchedMessage = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

type DispatchFailure = "transient" | "rejected";

interface FakeThreadsHarness {
  readonly dispatched: Array<DispatchedMessage>;
  readonly settled: Array<ThreadId>;
  readonly recoverAttempts: Array<ThreadId>;
  readonly setFailDispatch: (failure: DispatchFailure | null) => void;
  readonly setFailRecover: (fail: boolean) => void;
  readonly layer: Layer.Layer<ThreadManagementService.ThreadManagementService>;
}

function makeFakeThreads(
  shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
): FakeThreadsHarness {
  const dispatched: Array<DispatchedMessage> = [];
  const settled: Array<ThreadId> = [];
  const recoverAttempts: Array<ThreadId> = [];
  let dispatchFailure: DispatchFailure | null = null;
  let failRecover = false;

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
    recoverDelegatedTask: (threadId: ThreadId) => {
      recoverAttempts.push(threadId);
      return failRecover
        ? Effect.fail(
            new OrchestratorDispatchError({
              commandId: CommandId.make("recover"),
              commandType: "thread.background-work.settle",
              cause: "transient recovery failure",
            }),
          )
        : Effect.sync(() => void settled.push(threadId));
    },
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];

  return {
    dispatched,
    settled,
    recoverAttempts,
    setFailDispatch: (failure) => {
      dispatchFailure = failure;
    },
    setFailRecover: (fail) => {
      failRecover = fail;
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

it.effect("skips waking a thread whose pending jobs were stopped by stopForThread", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const stoppedThread = ThreadId.make("thread-stopped-by-service");
      const activeThread = ThreadId.make("thread-still-active");
      const threads = makeFakeThreads(
        new Map([
          [stoppedThread, makeThreadShell(stoppedThread)],
          [activeThread, makeThreadShell(activeThread)],
        ]),
      );

      yield* Effect.gen(function* () {
        yield* seedJobOnDisk({
          record: {
            id: "job_stopped_before_sweep",
            threadId: stoppedThread,
            command: "echo stopped",
            cwd: dir,
            startedAt: "2026-12-12T20:00:00.000Z",
          },
          exitFile: "0\n",
        });
        yield* seedJobOnDisk({
          record: {
            id: "job_active_thread",
            threadId: activeThread,
            command: "echo active",
            cwd: dir,
            startedAt: "2026-12-12T20:00:00.000Z",
          },
          exitFile: "0\n",
        });

        const service = yield* BackgroundJobService;
        const reactor = yield* BackgroundJobReactor;
        yield* service.stopForThread(stoppedThread);
        yield* reactor.sweep;

        expect(threads.dispatched.map((message) => message.threadId)).toEqual([activeThread]);
        expect((yield* service.list(stoppedThread))[0]!.delivered).toBe(true);
      }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));
    }),
  ),
);

it.effect(
  "retries delegated task recovery on subsequent sweeps with bounded attempts and skips missing threads",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-recover-retry");
        const missingThreadId = ThreadId.make("thread-missing");
        const permanentFailThreadId = ThreadId.make("thread-permanent-fail");
        const threads = makeFakeThreads(
          new Map([
            [threadId, makeThreadShell(threadId)],
            [permanentFailThreadId, makeThreadShell(permanentFailThreadId)],
          ]),
        );
        threads.setFailRecover(true);

        yield* Effect.gen(function* () {
          yield* seedJobOnDisk({
            record: {
              id: "job_recover_retry",
              threadId,
              command: "echo done",
              cwd: dir,
              startedAt: "2026-12-12T20:00:00.000Z",
            },
            exitFile: "0\n",
          });
          yield* seedJobOnDisk({
            record: {
              id: "job_missing_thread",
              threadId: missingThreadId,
              command: "echo gone",
              cwd: dir,
              startedAt: "2026-12-12T20:00:00.000Z",
            },
            exitFile: "0\n",
          });

          const reactor = yield* BackgroundJobReactor;
          yield* reactor.sweep;
          expect(threads.dispatched).toHaveLength(1);
          expect(threads.settled).toEqual([]);
          expect(threads.recoverAttempts).toEqual([threadId]);

          threads.setFailRecover(false);
          yield* reactor.sweep;
          expect(threads.dispatched).toHaveLength(1);
          expect(threads.settled).toEqual([threadId]);
          expect(threads.recoverAttempts).toEqual([threadId, threadId]);

          yield* reactor.sweep;
          expect(threads.recoverAttempts).toEqual([threadId, threadId]);

          threads.setFailRecover(true);
          yield* seedJobOnDisk({
            record: {
              id: "job_perm_fail",
              threadId: permanentFailThreadId,
              command: "echo fail",
              cwd: dir,
              startedAt: "2026-12-12T20:00:00.000Z",
            },
            exitFile: "0\n",
          });
          yield* TestClock.adjust("1 hour");
          for (let i = 0; i < 8; i += 1) {
            yield* reactor.sweep;
          }
          expect(threads.recoverAttempts.filter((id) => id === permanentFailThreadId)).toHaveLength(
            5,
          );
        }).pipe(Effect.provide(makeReactorTestLayer(dir, threads.layer)));

        const burstThreadId = ThreadId.make("thread-recover-burst");
        const burstThreads = makeFakeThreads(
          new Map([[burstThreadId, makeThreadShell(burstThreadId)]]),
        );
        burstThreads.setFailRecover(true);
        yield* withTempDir((burstDir) =>
          Effect.gen(function* () {
            for (let i = 0; i < 5; i += 1) {
              yield* seedJobOnDisk({
                record: {
                  id: `job_burst_${i}`,
                  threadId: burstThreadId,
                  command: `echo burst ${i}`,
                  cwd: burstDir,
                  startedAt: "2026-12-12T20:00:00.000Z",
                },
                exitFile: "0\n",
              });
            }
            const burstReactor = yield* BackgroundJobReactor;
            yield* burstReactor.sweep;
            expect(burstThreads.dispatched).toHaveLength(5);
            expect(burstThreads.recoverAttempts).toEqual([burstThreadId]);
            expect(burstThreads.settled).toEqual([]);

            burstThreads.setFailRecover(false);
            yield* burstReactor.sweep;
            expect(burstThreads.recoverAttempts).toEqual([burstThreadId, burstThreadId]);
            expect(burstThreads.settled).toEqual([burstThreadId]);
          }).pipe(Effect.provide(makeReactorTestLayer(burstDir, burstThreads.layer))),
        );
      }),
    ),
);

it.effect("avoids 2s polling when idle and prunes expired jobs without rereading job.json", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-idle-reactor");
      const reads: Array<string> = [];
      const threads = makeFakeThreads(new Map([[threadId, makeThreadShell(threadId)]]));
      const baseMs = 8 * 86_400_000;
      yield* TestClock.setTime(baseMs);

      const deliveredIso = DateTime.formatIso(
        DateTime.makeUnsafe(baseMs - 7 * 86_400_000 + 30 * 60 * 1000),
      );
      let inspectCount = 0;
      let sweepDone = Deferred.makeUnsafe<void>();
      const waitSweep = () =>
        Deferred.await(sweepDone).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              sweepDone = Deferred.makeUnsafe<void>();
            }),
          ),
        );
      const configLayer = ServerConfig.layerTest(dir, dir);
      const serviceLayer = backgroundJobServiceLayer.pipe(
        Layer.updateService(FileSystem.FileSystem, (fs) => ({
          ...fs,
          readDirectory: (p, options) => {
            reads.push(p);
            return fs.readDirectory(p, options);
          },
          readFileString: (p, options) => {
            reads.push(p);
            return fs.readFileString(p, options);
          },
        })),
        Layer.provideMerge(configLayer),
        Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instrumentedLayer = backgroundJobReactorLayer.pipe(
        Layer.updateService(BackgroundJobService, (svc) => ({
          ...svc,
          inspectPending: () =>
            Effect.sync(() => {
              inspectCount += 1;
            }).pipe(Effect.andThen(svc.inspectPending())),
          nextSweepDelayMs: (hasRetryableWork) =>
            svc
              .nextSweepDelayMs(hasRetryableWork)
              .pipe(Effect.tap(() => Effect.sync(() => Deferred.doneUnsafe(sweepDone, Exit.void)))),
        })),
        Layer.provideMerge(serviceLayer),
        Layer.provide(threads.layer),
      );

      yield* Effect.gen(function* () {
        const paths = yield* seedJobOnDisk({
          record: {
            id: "job_idle_expiring",
            threadId,
            command: "echo done",
            cwd: dir,
            startedAt: deliveredIso,
            exitCode: 0,
            finishedAt: deliveredIso,
            deliveredAt: deliveredIso,
          },
        });
        const fs = yield* FileSystem.FileSystem;
        const reactor = yield* BackgroundJobReactor;
        yield* reactor.start();
        yield* waitSweep();
        yield* TestClock.adjust("50 minutes");
        expect(inspectCount).toBe(1);
        expect(yield* fs.exists(paths.dir)).toBe(true);

        reads.length = 0;
        yield* TestClock.adjust("15 minutes");
        yield* waitSweep();
        expect(inspectCount).toBe(2);
        expect(reads.filter((entry) => entry.endsWith("job.json"))).toEqual([]);
        expect(yield* fs.exists(paths.dir)).toBe(false);

        yield* seedJobOnDisk({
          record: {
            id: "job_restored_while_idle",
            threadId,
            command: "echo restored",
            cwd: dir,
            startedAt: deliveredIso,
          },
          exitFile: "0\n",
        });
        yield* TestClock.adjust("1 hour");
        yield* waitSweep();
        expect(inspectCount).toBe(3);
        expect(threads.dispatched.map((message) => message.commandId)).toEqual([
          "background-job:wake:job_restored_while_idle",
        ]);
      }).pipe(Effect.provide(instrumentedLayer));
    }),
  ),
);
