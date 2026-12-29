import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { ForegroundCommands } from "./ForegroundCommands.ts";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as PlatformError from "effect/PlatformError";
import * as ServerConfig from "../../config.ts";
import { MAX_RETAINED_DELIVERED_JOBS, makeBackgroundJobIndex } from "./BackgroundJobIndex.ts";
import { BackgroundJobPendingWork } from "./BackgroundJobPendingWork.ts";
import {
  BackgroundJobNotFoundError,
  BackgroundJobService,
  layer as backgroundJobServiceOnlyLayer,
  layerWithPendingWork as backgroundJobServiceLayer,
} from "./BackgroundJobService.ts";
import {
  JOB_EXIT_FILE,
  JOB_LOG_FILE,
  JOBS_DIR_NAME,
  makeBackgroundJobStore,
} from "./BackgroundJobStore.ts";
import { withTempDir } from "./backgroundJobs.testkit.ts";
import * as BashOutput from "./BashOutput.ts";
import { makeJobScopeGuard } from "./BashScope.ts";

const caller = {
  environmentId: EnvironmentId.make("env-1"),
  sessionId: "session-1",
  runId: null,
  providerInstanceId: ProviderInstanceId.make("pi"),
  provider: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  subagent: false,
} as const;

const makeTestLayer = (stateDir: string, scope = AgentScope.defaultValue()) =>
  backgroundJobServiceLayer.pipe(
    Layer.provide(ServerConfig.layerTest(stateDir, stateDir)),
    Layer.provide(Layer.succeed(AgentScope, scope)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const watchUntil = Effect.fn("BackgroundJobService.test.watchUntil")(function* <A, E, R>(
  dir: string,
  check: Effect.Effect<A | undefined, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const immediate = yield* check;
  if (immediate !== undefined) return immediate;
  const ready = yield* Deferred.make<void>();
  const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
  const fiber = yield* fs.watch(dir, { onReady: markReady }).pipe(
    Stream.ensuring(Effect.sync(markReady)),
    Stream.mapEffect(() => check),
    Stream.filter((value): value is A => value !== undefined),
    Stream.runHead,
    Effect.forkChild,
  );
  yield* Deferred.await(ready);
  const rechecked = yield* check;
  if (rechecked !== undefined) {
    yield* Fiber.interrupt(fiber);
    return rechecked;
  }
  const watched = yield* Fiber.join(fiber);
  return Option.getOrThrow(watched);
});

const waitForFile = Effect.fn("BackgroundJobService.test.waitForFile")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* watchUntil(
    path.dirname(filePath),
    fs.exists(filePath).pipe(Effect.map((exists) => (exists ? true : undefined))),
  );
});

const waitForJobExit = Effect.fn("BackgroundJobService.test.waitForJobExit")(function* (
  service: BackgroundJobService["Service"],
  threadId: ThreadId,
  jobDir: string,
) {
  return yield* watchUntil(
    jobDir,
    service
      .list(threadId)
      .pipe(
        Effect.map((jobs) =>
          jobs.length === 1 && jobs[0]!.status !== "running" ? jobs : undefined,
        ),
      ),
  );
});

it.effect(
  "runs a detached command, captures stdout/stderr, records exit code, and sets T3CODE_THREAD_ID",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        const fs = yield* FileSystem.FileSystem;
        const threadId = ThreadId.make("thread-bg-1");

        const started = yield* service.start({
          caller,
          threadId,
          cwd: dir,
          name: "hello-check",
          command: `printf 'out:%s\\n' "$T3CODE_THREAD_ID"; printf 'err-line\\n' >&2; exit 0`,
        });

        expect(started.id).toMatch(/^job_[0-9a-f]{16}$/);
        expect(started.cwd).toBe(dir);

        const path = yield* Path.Path;
        const listed = yield* waitForJobExit(service, threadId, path.dirname(started.logPath));
        expect(listed).toHaveLength(1);
        expect(listed[0]!.status).toBe("completed");
        expect(listed[0]!.exitCode).toBe(0);
        expect(listed[0]!.name).toBe("hello-check");
        expect(listed[0]!.logPath).toBe(started.logPath);

        const log = yield* fs.readFileString(started.logPath);
        expect(log).toContain("out:thread-bg-1");
        expect(log).toContain("err-line");
      }).pipe(Effect.provide(makeTestLayer(dir))),
    ),
);

it.effect(
  "captures non-zero exit codes even when the command contains quotes and explicit exit",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        const threadId = ThreadId.make("thread-bg-exit");

        const started = yield* service.start({
          caller,
          threadId,
          cwd: dir,
          command: `echo "quoted 'value'"; exit 7`,
        });

        const path = yield* Path.Path;
        const listed = yield* waitForJobExit(service, threadId, path.dirname(started.logPath));
        expect(listed[0]!.id).toBe(started.id);
        expect(listed[0]!.status).toBe("failed");
        expect(listed[0]!.exitCode).toBe(7);

        const tail = yield* service.readLogTail(started.id);
        expect(tail).toBe("quoted 'value'");
      }).pipe(Effect.provide(makeTestLayer(dir))),
    ),
);

it.effect("stops a running job, updates pendingWork immediately, and marks it delivered", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const service = yield* BackgroundJobService;
      const threadId = ThreadId.make("thread-bg-stop");

      const started = yield* service.start({
        caller,
        threadId,
        cwd: dir,
        name: "sleeper",
        command: "sleep 30",
      });

      const pendingWork = yield* BackgroundJobPendingWork;
      expect(pendingWork.forThread(threadId)).toEqual([
        {
          taskId: `background-job:${started.id}`,
          kind: "command",
          awaited: true,
          description: "sleeper",
        },
      ]);

      const stopped = yield* service.stop({ threadId, id: started.id });
      expect(stopped.status).toBe("stopped");
      expect(pendingWork.forThread(threadId)).toEqual([]);

      // Stopping again is idempotent.
      const secondStop = yield* service.stop({ threadId, id: started.id });
      expect(secondStop.status).toBe("already_stopped");

      const listed = yield* service.list(threadId);
      expect(listed[0]!.status).toBe("stopped");
      expect(listed[0]!.delivered).toBe(true);
    }).pipe(Effect.provide(makeTestLayer(dir))),
  ),
);

it.effect("isolates jobs per thread and rejects invalid job ids", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const service = yield* BackgroundJobService;
      const threadA = ThreadId.make("thread-a");
      const threadB = ThreadId.make("thread-b");

      const started = yield* service.start({
        caller,
        threadId: threadA,
        cwd: dir,
        command: "sleep 30",
      });

      expect(yield* service.list(threadB)).toEqual([]);

      const wrongThread = yield* Effect.result(service.stop({ threadId: threadB, id: started.id }));
      expect(Result.isFailure(wrongThread)).toBe(true);
      if (Result.isFailure(wrongThread)) {
        expect(wrongThread.failure).toBeInstanceOf(BackgroundJobNotFoundError);
      }

      const traversal = yield* Effect.result(service.stop({ threadId: threadA, id: "../etc" }));
      expect(Result.isFailure(traversal)).toBe(true);

      yield* service.stop({ threadId: threadA, id: started.id });
    }).pipe(Effect.provide(makeTestLayer(dir))),
  ),
);

it.effect("hydrates running jobs from disk in a fresh service instance after restart", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-bg-restart");

      const started = yield* Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        return yield* service.start({
          caller,
          threadId,
          cwd: dir,
          name: "survives-instance",
          command: "sleep 30",
        });
      }).pipe(Effect.provide(makeTestLayer(dir)));

      // A brand-new service instance has no in-memory state and must rediscover the job from disk.
      yield* Effect.gen(function* () {
        const restarted = yield* BackgroundJobService;
        const pendingWork = yield* BackgroundJobPendingWork;
        expect(pendingWork.forThread(threadId)).toEqual([
          {
            taskId: `background-job:${started.id}`,
            kind: "command",
            awaited: true,
            description: "survives-instance",
          },
        ]);
        const stopped = yield* restarted.stop({ threadId, id: started.id });
        expect(stopped.status).toBe("stopped");
      }).pipe(Effect.provide(makeTestLayer(dir)));
    }),
  ),
);

it.effect("reads bounded log tails cleanly on large logs", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = makeBackgroundJobStore({ stateDir: dir, fileSystem, path });

      const jobDir = path.join(dir, JOBS_DIR_NAME, "job_tail");
      yield* fileSystem.makeDirectory(jobDir, { recursive: true });
      const lines = Array.from({ length: 500 }, (_, i) => `line-${i.toString().padStart(4, "0")}`);
      yield* fileSystem.writeFileString(path.join(jobDir, JOB_LOG_FILE), `${lines.join("\n")}\n`);

      const tail = yield* store.readLogTail("job_tail", { maxBytes: 256, maxLines: 5 });
      expect(tail.split("\n")).toEqual([
        "line-0495",
        "line-0496",
        "line-0497",
        "line-0498",
        "line-0499",
      ]);
    }),
  ),
);

it.effect("deletes job folders delivered more than seven days ago", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
      const threadId = ThreadId.make("thread-bg-prune");
      const nowMs = yield* Clock.currentTimeMillis;
      const daysAgo = (days: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(nowMs - days * 86_400_000));
      for (const [id, deliveredAt, foregroundLog] of [
        ["job_old", daysAgo(8), false],
        ["job_fg_old", daysAgo(2), true],
        ["job_recent", daysAgo(1), false],
      ] as const) {
        yield* fileSystem.makeDirectory(path.join(stateDir, JOBS_DIR_NAME, id), {
          recursive: true,
        });
        yield* store.writeRecord({
          id,
          threadId,
          command: "true",
          cwd: dir,
          ...(foregroundLog ? { foregroundLog: true } : {}),
          startedAt: deliveredAt,
          exitCode: 0,
          finishedAt: deliveredAt,
          deliveredAt,
        });
      }

      yield* Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        const listed = yield* service.list(threadId);
        expect(listed.map((job) => job.id)).toEqual(["job_recent"]);
        expect(yield* fileSystem.exists(store.jobPaths("job_old")!.dir)).toBe(false);
        expect(yield* fileSystem.exists(store.jobPaths("job_fg_old")!.dir)).toBe(false);
        expect(yield* fileSystem.exists(store.jobPaths("job_recent")!.dir)).toBe(true);
        yield* TestClock.adjust("6 days");
        yield* service.inspectPending();
        expect(yield* fileSystem.exists(store.jobPaths("job_recent")!.dir)).toBe(false);
      }).pipe(Effect.provide(makeTestLayer(dir)));
    }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
  ),
);

const bashCaller = { ...caller, runId: RunId.make("run-bash") };

const bashTestScope = {
  ...AgentScope.defaultValue(),
  wrap: ({ command, args }: Parameters<AgentScopeShape["wrap"]>[0]) =>
    Effect.succeed({ command, args, unit: "test.scope" }),
};

it.live("returns Bash output once and retains only truncated foreground logs", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJobService;
      const fs = yield* FileSystem.FileSystem;
      const threadId = ThreadId.make("thread-bash");
      const input = { threadId, caller: bashCaller, cwd: dir };
      const result = yield* jobs.bash({
        ...input,
        command: 'a=(zero one); echo "${a[1]}"; echo error >&2; exit 7',
      });
      expect(result).toContain("one\nerror");
      expect(result).toContain("Exit code: 7");
      expect(yield* jobs.inspectPending()).toEqual([]);
      const long = yield* jobs.bash({ ...input, command: 'printf "first%10000slast" ""' });
      expect(long).toContain("first");
      expect(long).toContain("last");
      const log = long.match(/full output at ([^\]]+)/)?.[1];
      expect(log).toBeDefined();
      expect((yield* fs.readFileString(log!)).length).toBe(10009);
      expect(yield* jobs.inspectPending()).toEqual([]);
    }).pipe(Effect.provide(makeTestLayer(dir, bashTestScope))),
  ),
);

it.live("Stop interrupts the waiting command but leaves a handed-off job owned by its id", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJobService;
      const commands = yield* ForegroundCommands;
      const threadId = ThreadId.make("thread-stop");
      const input = { threadId, caller: bashCaller, cwd: dir };
      const response = yield* jobs.bash({ ...input, command: "printf done", wait: 0 });
      const [job] = yield* jobs.list(threadId);
      expect(response).toContain(job!.id);
      expect(response).toContain(
        "T3 will wake this thread when it exits. If you have no other independent work, end your turn to wait passively; do not run sleep or poll the log. Stop it with t3_background_job_stop if needed.",
      );
      const fg = yield* jobs
        .bash({ ...input, command: "touch ready; exec sleep 30" })
        .pipe(Effect.forkChild);
      yield* waitForFile(`${dir}/ready`);
      yield* commands.interrupt(threadId, bashCaller.runId);
      expect(Exit.isFailure(yield* Fiber.await(fg))).toBe(true);
      const [done] = yield* waitForJobExit(
        jobs,
        threadId,
        (yield* Path.Path).dirname(job!.logPath),
      );
      expect(done!.status).toBe("completed");
      expect(done!.delivered).toBe(false);
      expect((yield* BackgroundJobPendingWork).forThread(threadId)).toMatchObject([
        { runId: bashCaller.runId, awaited: true },
      ]);
      expect(yield* jobs.inspectPending()).toHaveLength(1);
    }).pipe(Effect.provide(makeTestLayer(dir, bashTestScope))),
  ),
);

it.live(
  "reports reaped leftover processes on foreground bash exit while keeping clean exits and limit failures unchanged",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-bash-leftover");
        const input = { threadId, caller: bashCaller, cwd: dir };
        const reapCalls: Array<string> = [];
        let nextReap = { reaped: true, hadLiveProcesses: false };
        let nextExitReason: "timeout" | "oom-kill" | undefined;
        const scope: AgentScopeShape = {
          ...bashTestScope,
          exitReason: () => Effect.sync(() => nextExitReason),
          reapScope: (unit) =>
            Effect.sync(() => {
              reapCalls.push(unit);
              return nextReap;
            }),
        };

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;

          const clean = yield* jobs.bash({ ...input, command: "printf ok" });
          expect(clean).toBe("Exit code: 0\n\nok");
          expect(reapCalls).toHaveLength(1);

          nextReap = { reaped: true, hadLiveProcesses: true };
          const leftoverZero = yield* jobs.bash({ ...input, command: "printf started" });
          expect(leftoverZero).not.toContain("Exit code: 0");
          expect(leftoverZero).toContain("detected and terminated on command exit (exit code 0)");
          expect(leftoverZero).toContain("wait: 0");
          expect(leftoverZero).toContain("\n\nstarted");
          expect(reapCalls).toHaveLength(2);

          const leftoverNonZero = yield* jobs.bash({ ...input, command: "exit 3" });
          expect(leftoverNonZero).toContain(
            "detected and terminated on command exit (exit code 3)",
          );
          expect(leftoverNonZero).toContain("wait: 0");

          nextExitReason = "timeout";
          const timedOut = yield* jobs.bash({ ...input, command: "true", timeout: 5 });
          expect(timedOut).toContain("Command killed: exceeded timeout limit (5s;");
          expect(timedOut).not.toContain("Leftover background processes");
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }),
    ),
);

it.live(
  "adds a non-persistent shell note only for successful standalone cd foreground commands",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const subDir = path.join(dir, "sub;dir");
        yield* fs.makeDirectory(subDir, { recursive: true });

        const threadId = ThreadId.make("thread-bash-cd");
        const input = { threadId, caller: bashCaller, cwd: dir };
        let nextReap = { reaped: true, hadLiveProcesses: false };
        const scope: AgentScopeShape = {
          ...bashTestScope,
          reapScope: () => Effect.sync(() => nextReap),
        };

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;

          const standalone = yield* jobs.bash({ ...input, command: `cd "${subDir}"` });
          expect(standalone).toBe(
            `Exit code: 0\n\n(no output)\n\n${BashOutput.STANDALONE_CD_NOTE}`,
          );

          const bareCd = yield* jobs.bash({ ...input, command: "cd" });
          expect(bareCd).toContain("Exit code: 0");
          expect(bareCd).toContain(BashOutput.STANDALONE_CD_NOTE);

          const withComment = yield* jobs.bash({ ...input, command: `cd "${subDir}" # move` });
          expect(withComment).toContain(BashOutput.STANDALONE_CD_NOTE);

          for (const chained of [
            `cd "${subDir}" && pwd`,
            `cd "${subDir}"; pwd`,
            `cd "${subDir}" || pwd`,
            `cd "${subDir}" | cat`,
            `cd "${subDir}"\npwd`,
            `cd "${subDir}" # comment\npwd`,
          ]) {
            const result = yield* jobs.bash({ ...input, command: chained });
            expect(result).toContain("Exit code: 0");
            expect(result).not.toContain(BashOutput.STANDALONE_CD_NOTE);
          }

          const failed = yield* jobs.bash({
            ...input,
            command: `cd "${path.join(dir, "missing")}"`,
          });
          expect(failed).toContain("Exit code: 1");
          expect(failed).not.toContain(BashOutput.STANDALONE_CD_NOTE);

          nextReap = { reaped: true, hadLiveProcesses: true };
          const withLeftover = yield* jobs.bash({ ...input, command: `cd "${subDir}"` });
          expect(withLeftover).toContain("Leftover background processes");
          expect(withLeftover).not.toContain(BashOutput.STANDALONE_CD_NOTE);
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }),
    ),
);

function killProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

it.live(
  "stopForThread stops running jobs, dismisses already-exited wakes, isolates other threads, and cancels in-flight spawns",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const targetThread = ThreadId.make("thread-stop-target");
        const otherThread = ThreadId.make("thread-stop-other");
        const reapedUnits: Array<string> = [];
        const inFlightStarted = yield* Deferred.make<void>();
        const releaseInFlight = yield* Deferred.make<void>();
        let unitCounter = 0;
        const scope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args, limits }) =>
            Effect.gen(function* () {
              const unit = limits ? `t3code-stop-test-${++unitCounter}.scope` : undefined;
              if (unitCounter === 2) {
                yield* Deferred.succeed(inFlightStarted, undefined);
                yield* Deferred.await(releaseInFlight);
              }
              return {
                command,
                args,
                ...(unit === undefined ? {} : { unit }),
              };
            }),
          reapScope: (unit) =>
            Effect.sync(() => {
              reapedUnits.push(unit);
              return { reaped: true, hadLiveProcesses: true };
            }),
        };

        yield* Effect.gen(function* () {
          const jobsDir = path.join(dir, "userdata", JOBS_DIR_NAME);
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const entries = yield* fs
                .readDirectory(jobsDir)
                .pipe(Effect.orElseSucceed(() => [] as Array<string>));
              for (const id of entries) {
                const raw = yield* fs
                  .readFileString(path.join(jobsDir, id, "job.json"))
                  .pipe(Effect.orElseSucceed(() => ""));
                const match = /"pid":(\d+)/.exec(raw);
                if (match) killProcessGroup(Number.parseInt(match[1]!, 10));
              }
            }),
          );
          const jobs = yield* BackgroundJobService;
          const pendingWork = yield* BackgroundJobPendingWork;

          const exitedJob = yield* jobs.start({
            threadId: targetThread,
            cwd: dir,
            caller,
            command: "printf done",
          });
          yield* waitForFile(path.join(path.dirname(exitedJob.logPath), "exit"));

          const runningPidJob = yield* jobs.start({
            threadId: targetThread,
            cwd: dir,
            caller,
            command: "sleep 60",
          });

          yield* jobs.bash({
            threadId: targetThread,
            cwd: dir,
            caller: bashCaller,
            command: "sleep 60",
            wait: 0,
          });

          const otherJob = yield* jobs.start({
            threadId: otherThread,
            cwd: dir,
            caller,
            command: "sleep 60",
          });

          const inFlight = yield* Effect.forkChild(
            jobs.bash({
              threadId: targetThread,
              cwd: dir,
              caller: bashCaller,
              command: "sleep 60",
              wait: 1,
            }),
          );
          yield* Deferred.await(inFlightStarted);

          yield* jobs.stopForThread(targetThread);
          yield* Deferred.succeed(releaseInFlight, undefined);

          const targetJobs = yield* jobs.list(targetThread);
          const byId = new Map(targetJobs.map((job) => [job.id, job]));
          expect(byId.get(runningPidJob.id)?.status).toBe("stopped");
          expect(byId.get(runningPidJob.id)?.delivered).toBe(true);
          expect(byId.get(exitedJob.id)?.status).toBe("completed");
          expect(byId.get(exitedJob.id)?.delivered).toBe(true);
          expect(reapedUnits.length).toBeGreaterThanOrEqual(1);
          expect(pendingWork.forThread(targetThread)).toEqual([]);

          const inFlightExit = yield* Fiber.await(inFlight);
          expect(Exit.isFailure(inFlightExit)).toBe(true);
          expect(pendingWork.forThread(targetThread)).toEqual([]);

          const [otherListed] = yield* jobs.list(otherThread);
          expect(otherListed?.id).toBe(otherJob.id);
          expect(otherListed?.status).toBe("running");
          expect(otherListed?.delivered).toBe(false);
          expect(pendingWork.forThread(otherThread)).toHaveLength(1);

          yield* jobs.stop({ threadId: otherThread, id: otherJob.id });
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }),
    ),
);

it.live(
  "stopForThread preserves limitFailure on exited limited jobs and start refuses a run already interrupted by Stop",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = ThreadId.make("thread-stop-limits-and-start");
        let exitReasonCleared = false;
        const scope: AgentScopeShape = {
          ...bashTestScope,
          exitReason: (_unit, clear) =>
            Effect.sync(() => {
              if (exitReasonCleared) return undefined;
              if (clear) exitReasonCleared = true;
              return "oom-kill";
            }),
          reapScope: () => Effect.succeed({ reaped: true, hadLiveProcesses: false }),
        };

        const store = makeBackgroundJobStore({
          stateDir: path.join(dir, "userdata"),
          fileSystem: fs,
          path,
        });
        const jobId = "job_oom_dismissed";
        const paths = store.jobPaths(jobId)!;
        yield* fs.makeDirectory(paths.dir, { recursive: true });
        yield* fs.writeFileString(paths.logPath, "");
        yield* store.writeRecord({
          id: jobId,
          threadId,
          command: "heavy-build",
          cwd: dir,
          unit: "t3code-oom-test.scope",
          pid: 999_999,
          limits: {
            timeoutSeconds: 60,
            maxTimeoutSeconds: 300,
            memoryMiB: 512,
            maxMemoryMiB: 1024,
          },
          startedAt: "2020-01-01T00:00:00.000Z",
        });

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;
          const commands = yield* ForegroundCommands;

          yield* jobs.stopForThread(threadId);
          expect(exitReasonCleared).toBe(true);
          const [dismissed] = yield* jobs.list(threadId);
          expect(dismissed?.id).toBe(jobId);
          expect(dismissed?.status).toBe("failed");
          expect(dismissed?.delivered).toBe(true);

          yield* commands.interrupt(threadId, bashCaller.runId);
          const lateStartExit = yield* Effect.exit(
            jobs.start({
              threadId,
              cwd: dir,
              caller: bashCaller,
              command: "printf should-not-run",
            }),
          );
          expect(Exit.isFailure(lateStartExit)).toBe(true);
          expect((yield* jobs.list(threadId)).map((job) => job.id)).toEqual([jobId]);
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }),
    ),
);

it.effect("does not resurrect a job marked delivered while stop is inspecting its exit", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
      const threadId = ThreadId.make("thread-stop-deliver-race");
      const record = {
        id: "job_race_1",
        threadId,
        command: "true",
        cwd: dir,
        unit: "t3code-job-race.scope",
        limits: {
          timeoutSeconds: 60,
          memoryMiB: 512,
          maxTimeoutSeconds: 86400,
          maxMemoryMiB: 4096,
        },
        startedAt: "2026-12-20T00:00:00.000Z",
      } as const;
      const paths = store.jobPaths(record.id)!;
      yield* fileSystem.makeDirectory(paths.dir, { recursive: true });
      yield* store.writeRecord(record);
      yield* fileSystem.writeFileString(path.join(paths.dir, JOB_EXIT_FILE), "0\n");

      const reapStarted = yield* Deferred.make<void>();
      const releaseReap = yield* Deferred.make<void>();
      let blockReap = false;
      const scope: AgentScopeShape = {
        ...AgentScope.defaultValue(),
        reapScope: () =>
          Effect.gen(function* () {
            if (blockReap) {
              yield* Deferred.succeed(reapStarted, undefined);
              yield* Deferred.await(releaseReap);
            }
            return { reaped: true, hadLiveProcesses: false };
          }),
      };

      yield* Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        const pendingWork = yield* BackgroundJobPendingWork;
        expect(pendingWork.forThread(threadId)).toHaveLength(1);

        blockReap = true;
        const stopping = yield* Effect.forkChild(service.stop({ threadId, id: record.id }));
        yield* Deferred.await(reapStarted);

        yield* service.markDelivered({
          record,
          exitCode: 0,
          deliveredAt: "2026-12-20T00:01:00.000Z",
        });
        expect(pendingWork.forThread(threadId)).toEqual([]);

        yield* Deferred.succeed(releaseReap, undefined);
        const stopped = yield* Fiber.join(stopping);
        expect(stopped.status).toBe("already_exited");
        expect(pendingWork.forThread(threadId)).toEqual([]);
      }).pipe(Effect.provide(makeTestLayer(dir, scope)));
    }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
  ),
);

it.effect("list does not reap exited limited scopes while still reporting limit failures", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
      const threadId = ThreadId.make("thread-list-readonly");
      const paths = store.jobPaths("job_list_ro")!;
      yield* fileSystem.makeDirectory(paths.dir, { recursive: true });
      yield* store.writeRecord({
        id: "job_list_ro",
        threadId,
        command: "heavy",
        cwd: dir,
        unit: "t3code-job-list-ro.scope",
        limits: {
          timeoutSeconds: 60,
          memoryMiB: 512,
          maxTimeoutSeconds: 86400,
          maxMemoryMiB: 4096,
        },
        startedAt: "2026-12-20T00:00:00.000Z",
      });
      yield* fileSystem.writeFileString(path.join(paths.dir, JOB_EXIT_FILE), "0\n");

      const reapCalls: Array<string> = [];
      const clearedUnits: Array<string> = [];
      const scope: AgentScopeShape = {
        ...AgentScope.defaultValue(),
        exitReason: (unit, clear) =>
          Effect.sync(() => {
            if (clear) clearedUnits.push(unit);
            return "timeout";
          }),
        reapScope: (unit) =>
          Effect.sync(() => {
            reapCalls.push(unit);
            return { reaped: true, hadLiveProcesses: false };
          }),
      };

      yield* Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        reapCalls.length = 0;
        clearedUnits.length = 0;
        const listed = yield* service.list(threadId);
        expect(listed).toHaveLength(1);
        expect(listed[0]!.status).toBe("failed");
        expect(reapCalls).toEqual([]);
        expect(clearedUnits).toEqual([]);
      }).pipe(Effect.provide(makeTestLayer(dir, scope)));
    }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
  ),
);

it.live(
  "forgets limited scopes after reap on foreground exit, stop, markDelivered, and signal-failed scopes",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = ThreadId.make("thread-scope-cleanup");
        const events: Array<string> = [];
        const scope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-job-fg.scope" }),
          exitReason: (unit, clear) =>
            Effect.sync(() => {
              events.push(`exitReason:${unit}:${clear}`);
              return undefined;
            }),
          stop: (unit) =>
            Effect.sync(() => {
              events.push(`stop:${unit}`);
            }),
          reapScope: (unit) =>
            Effect.sync(() => {
              events.push(`reap:${unit}`);
              return { reaped: true, hadLiveProcesses: true };
            }),
        };

        const store = makeBackgroundJobStore({
          stateDir: path.join(dir, "userdata"),
          fileSystem: fs,
          path,
        });
        const limits = {
          timeoutSeconds: 60,
          memoryMiB: 512,
          maxTimeoutSeconds: 86400,
          maxMemoryMiB: 4096,
        };
        for (const [id, unit, pid, jobLimits] of [
          ["job_stop_clean", "t3code-job-stop.scope", process.pid, limits],
          ["job_stop_unlimited", "t3code-job-unlimited.scope", process.pid, undefined],
          ["job_deliver_clean", "t3code-job-deliver.scope", 999_999, limits],
        ] as const) {
          const paths = store.jobPaths(id)!;
          yield* fs.makeDirectory(paths.dir, { recursive: true });
          yield* fs.writeFileString(paths.logPath, "");
          yield* store.writeRecord({
            id,
            threadId,
            command: "true",
            cwd: dir,
            unit,
            pid,
            ...(jobLimits ? { limits: jobLimits } : {}),
            startedAt: "2020-01-01T00:00:00.000Z",
          });
        }
        yield* fs.writeFileString(store.jobPaths("job_deliver_clean")!.exitPath, "0\n");

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;

          events.length = 0;
          yield* jobs.bash({ threadId, caller: bashCaller, cwd: dir, command: "printf ok" });
          expect(events.indexOf("reap:t3code-job-fg.scope")).toBeGreaterThanOrEqual(0);
          expect(events.lastIndexOf("exitReason:t3code-job-fg.scope:true")).toBeGreaterThan(
            events.indexOf("reap:t3code-job-fg.scope"),
          );

          events.length = 0;
          const stopped = yield* jobs.stop({ threadId, id: "job_stop_clean" });
          expect(stopped.status).toBe("stopped");
          expect(events).toEqual([
            "reap:t3code-job-stop.scope",
            "exitReason:t3code-job-stop.scope:true",
          ]);

          events.length = 0;
          const stoppedUnlimited = yield* jobs.stop({ threadId, id: "job_stop_unlimited" });
          expect(stoppedUnlimited.status).toBe("stopped");
          expect(events).toEqual(["stop:t3code-job-unlimited.scope"]);

          const deliveredRecord = (yield* store.readRecord("job_deliver_clean"))!;
          events.length = 0;
          yield* jobs.markDelivered({
            record: deliveredRecord,
            exitCode: 0,
            deliveredAt: "2026-12-20T00:02:00.000Z",
          });
          expect(events).toEqual(["exitReason:t3code-job-deliver.scope:true"]);
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));

        const forgotten: Array<string> = [];
        const testScope = yield* Effect.scope;
        const makeReason = (activeState: string, result: string) =>
          makeJobScopeGuard({
            systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
            layerScope: testScope,
            readScope: () =>
              Effect.succeed({
                loadState: "loaded",
                activeState,
                result,
                oomPolicy: "kill",
                oomKills: 0,
                populated: false,
                controlGroup: "",
              }),
            readCgroupFile: () => Effect.succeed(""),
            writeCgroupKill: () => Effect.succeed(false),
            sendSigkill: () => Effect.succeed(false),
            classifyScope: () => "gone",
            forget: (_systemctl, unit) => Effect.sync(() => void forgotten.push(unit)),
          }).exitReason;

        expect(yield* makeReason("failed", "signal")("t3code-job-sig.scope", true)).toBeUndefined();
        expect(forgotten).toEqual(["t3code-job-sig.scope"]);
        expect(
          yield* makeReason("inactive", "success")("t3code-job-ok.scope", true),
        ).toBeUndefined();
        expect(forgotten).toEqual(["t3code-job-sig.scope"]);
      }),
    ),
);

it.effect(
  "stopForThread restores pending state when reapScope is unconfirmed so a later stop retries",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const store = makeBackgroundJobStore({ stateDir, fileSystem: fs, path });
        const threadId = ThreadId.make("thread-stop-unconfirmed");
        const paths = store.jobPaths("job_unconfirmed")!;
        yield* fs.makeDirectory(paths.dir, { recursive: true });
        yield* fs.writeFileString(paths.logPath, "");
        yield* store.writeRecord({
          id: "job_unconfirmed",
          threadId,
          command: "sleep 60",
          cwd: dir,
          unit: "t3code-job-unconfirmed.scope",
          pid: process.pid,
          limits: {
            timeoutSeconds: 60,
            memoryMiB: 512,
            maxTimeoutSeconds: 86400,
            maxMemoryMiB: 4096,
          },
          startedAt: "2026-12-20T00:00:00.000Z",
        });

        let reapConfirmed = false;
        const clearedUnits: Array<string> = [];
        const scope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          reapScope: () => Effect.sync(() => ({ reaped: reapConfirmed, hadLiveProcesses: true })),
          exitReason: (unit, clear) =>
            Effect.sync(() => {
              if (clear) clearedUnits.push(unit);
              return undefined;
            }),
        };

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;
          const pendingWork = yield* BackgroundJobPendingWork;
          expect(pendingWork.forThread(threadId)).toHaveLength(1);

          yield* jobs.stopForThread(threadId);
          expect(pendingWork.forThread(threadId)).toHaveLength(1);
          expect((yield* jobs.list(threadId))[0]!.status).toBe("running");
          expect((yield* jobs.list(threadId))[0]!.delivered).toBe(false);
          expect(clearedUnits).toEqual([]);

          reapConfirmed = true;
          const stopped = yield* jobs.stop({ threadId, id: "job_unconfirmed" });
          expect(stopped.status).toBe("stopped");
          expect(pendingWork.forThread(threadId)).toEqual([]);
          expect((yield* jobs.list(threadId))[0]!.status).toBe("stopped");
          expect(clearedUnits).toEqual(["t3code-job-unconfirmed.scope"]);
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
    ),
);

it.effect(
  "serves list from the in-memory index without rescanning disk or delivered job files",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const store = makeBackgroundJobStore({ stateDir, fileSystem: fs, path });
        const threadA = ThreadId.make("thread-index-a");
        const threadB = ThreadId.make("thread-index-b");
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));

        for (const [id, threadId, foregroundLog] of [
          ["job_idx_a1", threadA, false],
          ["job_idx_a2", threadA, true],
          ["job_idx_b1", threadB, false],
        ] as const) {
          const paths = store.jobPaths(id)!;
          yield* fs.makeDirectory(paths.dir, { recursive: true });
          yield* store.writeRecord({
            id,
            threadId,
            command: `echo ${id}`,
            cwd: dir,
            ...(foregroundLog ? { foregroundLog: true } : {}),
            startedAt: nowIso,
            exitCode: 0,
            finishedAt: nowIso,
            deliveredAt: nowIso,
          });
        }

        const reads: Array<string> = [];
        const countingLayer = backgroundJobServiceLayer.pipe(
          Layer.updateService(FileSystem.FileSystem, (fileSystem) => ({
            ...fileSystem,
            readDirectory: (p, options) => {
              reads.push(`dir:${p}`);
              return fileSystem.readDirectory(p, options);
            },
            readFileString: (p, options) => {
              reads.push(`file:${p}`);
              return fileSystem.readFileString(p, options);
            },
          })),
          Layer.provide(ServerConfig.layerTest(dir, dir)),
          Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;
          reads.length = 0;
          const listed = yield* jobs.list(threadA);
          expect(listed.map((job) => job.id)).toEqual(["job_idx_a1"]);
          expect(listed[0]!.status).toBe("completed");
          expect(reads).toEqual([]);
        }).pipe(Effect.provide(countingLayer));
      }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
    ),
);

it.effect(
  "keeps exited limited jobs pending on unconfirmed reap and avoids premature stoppedAt writes on running jobs",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const store = makeBackgroundJobStore({ stateDir, fileSystem: fs, path });
        const threadId = ThreadId.make("thread-reap-unconfirmed-all");
        const limits = {
          timeoutSeconds: 60,
          memoryMiB: 512,
          maxTimeoutSeconds: 86400,
          maxMemoryMiB: 4096,
        };

        for (const [id, unit, pid, hasExit] of [
          ["job_running_unconfirmed", "t3code-job-run-unc.scope", process.pid, false],
          ["job_exited_unconfirmed", "t3code-job-exit-unc.scope", 999_999, true],
        ] as const) {
          const paths = store.jobPaths(id)!;
          yield* fs.makeDirectory(paths.dir, { recursive: true });
          yield* fs.writeFileString(paths.logPath, "");
          yield* store.writeRecord({
            id,
            threadId,
            command: "sleep 60",
            cwd: dir,
            unit,
            pid,
            limits,
            startedAt: "2026-12-20T00:00:00.000Z",
          });
          if (hasExit) yield* fs.writeFileString(paths.exitPath, "0\n");
        }

        let reapConfirmed = false;
        const clearedUnits: Array<string> = [];
        const scope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          reapScope: () => Effect.sync(() => ({ reaped: reapConfirmed, hadLiveProcesses: true })),
          exitReason: (unit, clear) =>
            Effect.sync(() => {
              if (clear) clearedUnits.push(unit);
              return undefined;
            }),
        };

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;
          const pendingWork = yield* BackgroundJobPendingWork;

          // Running job with unconfirmed reap must not write stoppedAt to disk.
          const stopRunning = yield* Effect.result(
            jobs.stop({ threadId, id: "job_running_unconfirmed" }),
          );
          expect(Result.isFailure(stopRunning)).toBe(true);
          expect((yield* store.readRecord("job_running_unconfirmed"))?.stoppedAt).toBeUndefined();

          // Exited job with unconfirmed reap must stay pending on both stop() and stopForThread().
          const stopExited = yield* Effect.result(
            jobs.stop({ threadId, id: "job_exited_unconfirmed" }),
          );
          expect(Result.isFailure(stopExited)).toBe(true);
          yield* jobs.stopForThread(threadId);
          expect(pendingWork.forThread(threadId)).toHaveLength(2);
          expect((yield* store.readRecord("job_exited_unconfirmed"))?.deliveredAt).toBeUndefined();
          expect(clearedUnits).toEqual([]);

          // Once reap confirms, stopForThread settles both and forgets both units.
          reapConfirmed = true;
          yield* jobs.stopForThread(threadId);
          expect(pendingWork.forThread(threadId)).toEqual([]);
          expect(clearedUnits.toSorted()).toEqual([
            "t3code-job-exit-unc.scope",
            "t3code-job-run-unc.scope",
          ]);
        }).pipe(Effect.provide(makeTestLayer(dir, scope)));
      }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
    ),
);

it.effect(
  "caps retained delivered job directories, expires foreground logs after 24h, and prunes stale orphan dirs",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const store = makeBackgroundJobStore({ stateDir, fileSystem: fs, path });
        const threadId = ThreadId.make("thread-bg-cap");
        const baseMs = 10 * 86_400_000;
        yield* TestClock.setTime(baseMs);

        const idx = makeBackgroundJobIndex({ maxRetainedDelivered: 2 });
        const isoAt = (offsetMs: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(baseMs + offsetMs));
        idx.upsert({
          id: "job_pending",
          threadId,
          command: "sleep 10",
          cwd: dir,
          startedAt: isoAt(-3_600_000),
        });
        idx.upsert({
          id: "job_fg_old",
          threadId,
          command: "cat big",
          cwd: dir,
          foregroundLog: true,
          startedAt: isoAt(-600_000),
          finishedAt: isoAt(-600_000),
          deliveredAt: isoAt(-600_000),
        });
        idx.upsert({
          id: "job_fg_mid",
          threadId,
          command: "cat big2",
          cwd: dir,
          foregroundLog: true,
          startedAt: isoAt(-300_000),
          finishedAt: isoAt(-300_000),
          deliveredAt: isoAt(-300_000),
        });
        idx.upsert({
          id: "job_bg_recent",
          threadId,
          command: "echo bg",
          cwd: dir,
          startedAt: isoAt(-3_600_000),
          finishedAt: isoAt(-3_600_000),
          deliveredAt: isoAt(-3_600_000),
        });
        const overflow = idx.upsert({
          id: "job_fg_new",
          threadId,
          command: "cat big3",
          cwd: dir,
          foregroundLog: true,
          startedAt: isoAt(-60_000),
          finishedAt: isoAt(-60_000),
          deliveredAt: isoAt(-60_000),
        });
        expect(overflow.overflowed).toBe(true);
        // Foreground log overflow evicts oldest foreground logs without dropping background jobs.
        expect(idx.collectExpired(baseMs)).toEqual(["job_fg_old"]);

        const fgExpiredIso = isoAt(-25 * 3_600_000);
        const bgKeptIso = isoAt(-25 * 3_600_000);
        const orphanDir = store.jobPaths("job_orphan")!.dir;
        yield* fs.makeDirectory(orphanDir, { recursive: true });

        const totalSeeded = MAX_RETAINED_DELIVERED_JOBS + 5;
        yield* Effect.forEach(
          [
            {
              id: "job_fg_expired",
              foregroundLog: true,
              deliveredAt: fgExpiredIso,
            },
            {
              id: "job_bg_25h",
              foregroundLog: false,
              deliveredAt: bgKeptIso,
            },
            ...Array.from({ length: totalSeeded }, (_, i) => ({
              id: `job_cap_${String(i).padStart(4, "0")}`,
              foregroundLog: true,
              deliveredAt: isoAt(-(totalSeeded - i) * 1_000),
            })),
          ],
          (entry) =>
            Effect.gen(function* () {
              const paths = store.jobPaths(entry.id)!;
              yield* fs.makeDirectory(paths.dir, { recursive: true });
              yield* store.writeRecord({
                id: entry.id,
                threadId,
                command: "true",
                cwd: dir,
                ...(entry.foregroundLog ? { foregroundLog: true } : {}),
                startedAt: entry.deliveredAt,
                exitCode: 0,
                finishedAt: entry.deliveredAt,
                deliveredAt: entry.deliveredAt,
              });
            }),
          { concurrency: 32, discard: true },
        );

        yield* Effect.gen(function* () {
          const service = yield* BackgroundJobService;
          expect(yield* fs.exists(store.jobPaths("job_fg_expired")!.dir)).toBe(false);
          expect(yield* fs.exists(store.jobPaths("job_bg_25h")!.dir)).toBe(true);
          expect(yield* fs.exists(store.jobPaths("job_cap_0000")!.dir)).toBe(false);
          expect(yield* fs.exists(store.jobPaths("job_cap_0004")!.dir)).toBe(false);
          expect(yield* fs.exists(store.jobPaths("job_cap_0005")!.dir)).toBe(true);
          expect(yield* fs.exists(orphanDir)).toBe(true);

          const remaining = yield* store.listIds();
          expect(remaining.length).toBe(MAX_RETAINED_DELIVERED_JOBS + 2);

          yield* TestClock.adjust("1 hour");
          yield* service.inspectPending();
          expect(yield* fs.exists(orphanDir)).toBe(false);
        }).pipe(Effect.provide(makeTestLayer(dir)));
      }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
    ),
);

it.effect("retries disk-scan pruning when initial removal of an expired job directory fails", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const store = makeBackgroundJobStore({ stateDir, fileSystem: fs, path });
      const threadId = ThreadId.make("thread-bg-remove-retry");
      const baseMs = 10 * 86_400_000;
      yield* TestClock.setTime(baseMs);

      const oldIso = DateTime.formatIso(DateTime.makeUnsafe(baseMs - 8 * 86_400_000));
      const paths = store.jobPaths("job_remove_retry")!;
      yield* fs.makeDirectory(paths.dir, { recursive: true });
      yield* store.writeRecord({
        id: "job_remove_retry",
        threadId,
        command: "true",
        cwd: dir,
        startedAt: oldIso,
        exitCode: 0,
        finishedAt: oldIso,
        deliveredAt: oldIso,
      });

      let removeAttempts = 0;
      let failReadDir = false;
      const flakyLayer = backgroundJobServiceLayer.pipe(
        Layer.updateService(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          readDirectory: (target, options) => {
            if (failReadDir) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "readDirectory",
                  pathOrDescriptor: target,
                }),
              );
            }
            return fileSystem.readDirectory(target, options);
          },
          remove: (target, options) => {
            if (target === paths.dir && removeAttempts === 0) {
              removeAttempts += 1;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                }),
              );
            }
            if (target === paths.dir) removeAttempts += 1;
            return fileSystem.remove(target, options);
          },
        })),
        Layer.provide(ServerConfig.layerTest(dir, dir)),
        Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const service = yield* BackgroundJobService;
        expect(removeAttempts).toBe(1);
        expect(yield* fs.exists(paths.dir)).toBe(true);

        yield* TestClock.adjust("1 hour");
        yield* service.inspectPending();
        expect(removeAttempts).toBe(2);
        expect(yield* fs.exists(paths.dir)).toBe(false);

        failReadDir = true;
        yield* TestClock.adjust("1 hour");
        yield* service.inspectPending();
        expect(yield* service.nextSweepDelayMs(false)).toBe(60 * 60 * 1000);
      }).pipe(Effect.provide(flakyLayer));
    }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
  ),
);

it.live("concurrent disk scan during spawn does not mark a newly published job missing", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-bg-spawn-race");
      const logCreated = yield* Deferred.make<void>();
      const releasePublish = yield* Deferred.make<void>();
      let triggered = false;
      let dirScans = 0;

      const idx = makeBackgroundJobIndex();
      idx.markUnreadable("job_unreadable_publish");
      expect(idx.isKnown("job_unreadable_publish")).toBe(true);
      expect(idx.hasRecord("job_unreadable_publish")).toBe(false);
      idx.upsert({
        id: "job_unreadable_publish",
        threadId,
        command: "sleep 30",
        cwd: dir,
        startedAt: "2026-12-20T00:00:00.000Z",
      });
      expect(idx.hasRecord("job_unreadable_publish")).toBe(true);
      expect(idx.pendingWork.forThread(threadId)).toHaveLength(1);

      const racingLayer = backgroundJobServiceOnlyLayer.pipe(
        Layer.updateService(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          readDirectory: (target, options) => {
            dirScans += 1;
            return fileSystem.readDirectory(target, options);
          },
          writeFileString: (target, data, options) => {
            if (!triggered && target.endsWith(`/${JOB_LOG_FILE}`)) {
              triggered = true;
              return fileSystem.writeFileString(target, data, options).pipe(
                Effect.tap(() => Deferred.succeed(logCreated, undefined)),
                Effect.tap(() => Deferred.await(releasePublish)),
              );
            }
            return fileSystem.writeFileString(target, data, options);
          },
          readFileString: (target, options) => {
            if (target.endsWith("/job.json")) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: target,
                }),
              );
            }
            return fileSystem.readFileString(target, options);
          },
        })),
        Layer.provide(ServerConfig.layerTest(dir, dir)),
        Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const jobs = yield* BackgroundJobService;

        const starting = yield* Effect.forkChild(
          jobs.start({
            caller,
            threadId,
            cwd: dir,
            name: "raced-job",
            command: "sleep 30",
          }),
        );
        yield* Deferred.await(logCreated);
        yield* jobs.inspectPending();
        expect(dirScans).toBeGreaterThanOrEqual(1);
        yield* Deferred.succeed(releasePublish, undefined);

        const started = yield* Fiber.join(starting);
        expect(yield* jobs.isPending(started.id)).toBe(true);
        expect((yield* jobs.list(threadId)).map((job) => job.id)).toEqual([started.id]);
        yield* jobs.stop({ threadId, id: started.id });
      }).pipe(Effect.provide(racingLayer));
    }),
  ),
);
