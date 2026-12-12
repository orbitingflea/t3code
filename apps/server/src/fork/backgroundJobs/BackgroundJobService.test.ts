import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { BackgroundJobPendingWork } from "./BackgroundJobPendingWork.ts";
import {
  BackgroundJobNotFoundError,
  BackgroundJobService,
  layerWithPendingWork as backgroundJobServiceLayer,
} from "./BackgroundJobService.ts";
import { JOB_LOG_FILE, JOBS_DIR_NAME, makeBackgroundJobStore } from "./BackgroundJobStore.ts";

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

const makeTestLayer = (stateDir: string) =>
  backgroundJobServiceLayer.pipe(
    Layer.provide(ServerConfig.layerTest(stateDir, stateDir)),
    Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const waitForJobExit = Effect.fn("BackgroundJobService.test.waitForJobExit")(function* (
  service: BackgroundJobService["Service"],
  threadId: ThreadId,
  jobDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const check = service
    .list(threadId)
    .pipe(
      Effect.map((jobs) => (jobs.length === 1 && jobs[0]!.status !== "running" ? jobs : undefined)),
    );
  const immediate = yield* check;
  if (immediate !== undefined) return immediate;
  const fiber = yield* fs.watch(jobDir).pipe(
    Stream.mapEffect(() => check),
    Stream.filter((jobs) => jobs !== undefined),
    Stream.runHead,
    Effect.forkChild,
  );
  const rechecked = yield* check;
  if (rechecked !== undefined) {
    yield* Fiber.interrupt(fiber);
    return rechecked;
  }
  const watched = yield* Fiber.join(fiber);
  return Option.getOrElse(watched, () => []);
});

const withTempDir = <A, E, R>(fn: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-job-test-" });
      return yield* fn(dir);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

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
      for (const [id, deliveredAt] of [
        ["job_old", daysAgo(8)],
        ["job_recent", daysAgo(1)],
      ] as const) {
        yield* fileSystem.makeDirectory(path.join(stateDir, JOBS_DIR_NAME, id), {
          recursive: true,
        });
        yield* store.writeRecord({
          id,
          threadId,
          command: "true",
          cwd: dir,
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
      }).pipe(Effect.provide(makeTestLayer(dir)));
      expect(yield* fileSystem.exists(path.join(stateDir, JOBS_DIR_NAME, "job_old"))).toBe(false);
      expect(yield* fileSystem.exists(path.join(stateDir, JOBS_DIR_NAME, "job_recent"))).toBe(true);
    }).pipe(Effect.provide(ServerConfig.layerTest(dir, dir))),
  ),
);
