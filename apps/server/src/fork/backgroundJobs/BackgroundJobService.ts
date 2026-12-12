import type { OrchestrationV2PendingBackgroundTask, ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as PortScanner from "../../preview/PortScanner.ts";
import {
  BackgroundJobPendingWork,
  type BackgroundJobPendingWorkShape,
  toPendingBackgroundTask,
} from "./BackgroundJobPendingWork.ts";
import {
  type BackgroundJobRecord,
  isValidBackgroundJobId,
  makeBackgroundJobStore,
} from "./BackgroundJobStore.ts";
import {
  type CommandCheckCallerContext,
  type CommandCheckDeniedError,
  type CommandCheckHookError,
  makeCommandCheck,
} from "./CommandCheckHook.ts";

// Grace window after start before declaring a job dead when neither pid nor exit file is present.
const STARTUP_GRACE_MS = 2_000;
const LIST_MAX_JOBS = 100;
// Delivered jobs keep their folder (and log) this long, then the sweep deletes it.
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const EXCLUDED_ENV_KEYS = new Set([
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "WATCH_REPORT_DEPENDENCIES",
]);

// Run the command in a subshell so `exit N` or `exec` inside the command still lets the wrapper
// record the exit status atomically. Redirect stdout/stderr directly to out.log so descendants
// that keep stdio open cannot block wrapper exit on a pipe.
const POSIX_WRAPPER_SCRIPT = [
  'exec >>"$3" 2>&1',
  '"$4" -c "$1"',
  "code=$?",
  'printf "%s\\n" "$code" > "$2.tmp" && mv -f "$2.tmp" "$2"',
].join("\n");

export class BackgroundJobStartError extends Schema.TaggedError<BackgroundJobStartError>()(
  "BackgroundJobStartError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class BackgroundJobNotFoundError extends Schema.TaggedError<BackgroundJobNotFoundError>()(
  "BackgroundJobNotFoundError",
  {
    id: Schema.String,
    message: Schema.String,
  },
) {}

export type BackgroundJobStatus = "running" | "completed" | "failed" | "stopped" | "unknown";

export interface StartedBackgroundJob {
  readonly id: string;
  readonly logPath: string;
  readonly cwd: string;
  readonly startedAt: string;
  readonly survivesRestart: boolean;
}

export interface ListedBackgroundJob {
  readonly id: string;
  readonly name?: string | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly status: BackgroundJobStatus;
  readonly startedAt: string;
  readonly finishedAt?: string | undefined;
  readonly exitCode?: number | null | undefined;
  readonly logPath: string;
  readonly delivered: boolean;
}

export interface StoppedBackgroundJob {
  readonly id: string;
  readonly status: "stopped" | "already_stopped" | "already_exited";
  readonly exitCode?: number | null | undefined;
  readonly logPath: string;
}

export interface InspectedBackgroundJob {
  readonly record: BackgroundJobRecord;
  readonly logPath: string;
  readonly state:
    | { readonly kind: "running" }
    | { readonly kind: "stopped" }
    | { readonly kind: "exited"; readonly exitCode: number | null };
}

export interface BackgroundJobServiceShape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly command: string;
    readonly cwd: string;
    readonly name?: string | undefined;
    readonly caller: CommandCheckCallerContext;
  }) => Effect.Effect<
    StartedBackgroundJob,
    BackgroundJobStartError | CommandCheckDeniedError | CommandCheckHookError
  >;
  readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<ListedBackgroundJob>>;
  readonly stop: (input: {
    readonly threadId: ThreadId;
    readonly id: string;
  }) => Effect.Effect<StoppedBackgroundJob, BackgroundJobNotFoundError>;
  readonly inspectAll: () => Effect.Effect<ReadonlyArray<InspectedBackgroundJob>>;
  readonly markDelivered: (input: {
    readonly record: BackgroundJobRecord;
    readonly exitCode: number | null;
    readonly deliveredAt: string;
  }) => Effect.Effect<void>;
  readonly readLogTail: (
    id: string,
    options?: { readonly maxBytes?: number; readonly maxLines?: number },
  ) => Effect.Effect<string>;
}

export class BackgroundJobService extends Context.Service<
  BackgroundJobService,
  BackgroundJobServiceShape
>()("t3/fork/backgroundJobs/BackgroundJobService") {}

function buildJobEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  threadId: ThreadId,
): Record<string, string> {
  const cleaned = stripAppImageRuntimeEnv(baseEnv);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("T3CODE_") || upper.startsWith("VITE_") || EXCLUDED_ENV_KEYS.has(upper)) {
      continue;
    }
    env[key] = value;
  }
  env[PortScanner.AGENT_THREAD_ENV] = threadId;
  return env;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function terminateDetachedPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
    return;
  } catch {
    // The process group may already be gone; signal the pid itself.
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already exited.
  }
}

function statusFromInspection(inspected: InspectedBackgroundJob): BackgroundJobStatus {
  switch (inspected.state.kind) {
    case "running":
      return "running";
    case "stopped":
      return "stopped";
    case "exited":
      if (inspected.state.exitCode === 0) return "completed";
      if (inspected.state.exitCode === null) return "unknown";
      return "failed";
  }
}

const makeWithPendingWork = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const random = yield* SecureRandom.SecureRandom;
  const checkCommand = yield* makeCommandCheck;

  const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
  const writeRecord = (record: BackgroundJobRecord) =>
    store
      .writeRecord(record)
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
      );

  // Read-through snapshot of running jobs per thread for synchronous ProjectionStore reads.
  // Disk (`stateDir/jobs/<id>/`) remains the sole source of truth.
  let activeTasksByThread = new Map<
    ThreadId,
    ReadonlyArray<OrchestrationV2PendingBackgroundTask>
  >();
  let activeThreads = new Set<ThreadId>();

  const replaceActiveSnapshot = (inspected: ReadonlyArray<InspectedBackgroundJob>) => {
    const nextMap = new Map<ThreadId, Array<OrchestrationV2PendingBackgroundTask>>();
    const nextThreads = new Set<ThreadId>();
    for (const item of inspected) {
      if (item.state.kind !== "running") continue;
      nextThreads.add(item.record.threadId);
      const list = nextMap.get(item.record.threadId) ?? [];
      list.push(toPendingBackgroundTask(item.record));
      nextMap.set(item.record.threadId, list);
    }
    activeTasksByThread = nextMap;
    activeThreads = nextThreads;
  };

  const addActiveRecord = (record: BackgroundJobRecord) => {
    const task = toPendingBackgroundTask(record);
    const existing = activeTasksByThread.get(record.threadId) ?? [];
    if (existing.some((candidate) => candidate.taskId === task.taskId)) return;
    const nextMap = new Map(activeTasksByThread);
    nextMap.set(record.threadId, [...existing, task]);
    const nextThreads = new Set(activeThreads);
    nextThreads.add(record.threadId);
    activeTasksByThread = nextMap;
    activeThreads = nextThreads;
  };

  const removeActiveRecord = (record: Pick<BackgroundJobRecord, "id" | "threadId">) => {
    const existing = activeTasksByThread.get(record.threadId);
    if (existing === undefined) return;
    const targetId = toPendingBackgroundTask({ ...record, command: "" }).taskId;
    const remaining = existing.filter((candidate) => candidate.taskId !== targetId);
    const nextMap = new Map(activeTasksByThread);
    const nextThreads = new Set(activeThreads);
    if (remaining.length === 0) {
      nextMap.delete(record.threadId);
      nextThreads.delete(record.threadId);
    } else {
      nextMap.set(record.threadId, remaining);
    }
    activeTasksByThread = nextMap;
    activeThreads = nextThreads;
  };

  const resolvePosixShell = Effect.fn("BackgroundJobService.resolvePosixShell")(function* (
    env: Record<string, string>,
  ) {
    const hasBinSh = yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false));
    if (hasBinSh) return "/bin/sh";
    const resolved = yield* resolveCommandPath("sh", { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );
    return resolved ?? "/bin/sh";
  });

  // Called on the periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs.
  const inspectRecord = Effect.fnUntraced(function* (
    record: BackgroundJobRecord,
    nowMs: number,
  ): Effect.fn.Return<InspectedBackgroundJob> {
    const paths = store.jobPaths(record.id)!;
    if (record.stoppedAt !== undefined) {
      return { record, logPath: paths.logPath, state: { kind: "stopped" } };
    }
    const exitFileCode = yield* store.readExitCode(record.id);
    if (Option.isSome(exitFileCode)) {
      return {
        record,
        logPath: paths.logPath,
        state: { kind: "exited", exitCode: exitFileCode.value },
      };
    }
    if (record.exitCode !== undefined) {
      return {
        record,
        logPath: paths.logPath,
        state: { kind: "exited", exitCode: record.exitCode },
      };
    }
    if (record.deliveredAt !== undefined) {
      return { record, logPath: paths.logPath, state: { kind: "exited", exitCode: null } };
    }
    if (record.pid !== undefined && !isPidAlive(record.pid)) {
      // Re-read exit file once to avoid racing the wrapper writing `exit` just before exiting.
      const rechecked = yield* store.readExitCode(record.id);
      if (Option.isSome(rechecked)) {
        return {
          record,
          logPath: paths.logPath,
          state: { kind: "exited", exitCode: rechecked.value },
        };
      }
      const startedAtMs = Date.parse(record.startedAt);
      if (Number.isNaN(startedAtMs) || nowMs - startedAtMs >= STARTUP_GRACE_MS) {
        return { record, logPath: paths.logPath, state: { kind: "exited", exitCode: null } };
      }
    }
    return { record, logPath: paths.logPath, state: { kind: "running" } };
  });

  // Called on the periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs.
  const inspectAll: BackgroundJobServiceShape["inspectAll"] = Effect.fnUntraced(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const records: Array<BackgroundJobRecord> = [];
    for (const record of yield* store.listRecords()) {
      const deliveredMs =
        record.deliveredAt === undefined ? Number.NaN : Date.parse(record.deliveredAt);
      if (nowMs - deliveredMs >= DELIVERED_RETENTION_MS) {
        yield* fileSystem
          .remove(store.jobPaths(record.id)!.dir, { recursive: true })
          .pipe(Effect.ignore({ log: true }));
      } else {
        records.push(record);
      }
    }
    const inspected = yield* Effect.forEach(records, (record) => inspectRecord(record, nowMs));
    replaceActiveSnapshot(inspected);
    return inspected;
  });

  const start: BackgroundJobServiceShape["start"] = Effect.fn("BackgroundJobService.start")(
    function* (input) {
      if (platform === "win32") {
        return yield* new BackgroundJobStartError({
          message: "Server background jobs need a POSIX host.",
        });
      }
      const cwdInfo = yield* fileSystem.stat(input.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new BackgroundJobStartError({
              message: `Working directory does not exist: ${input.cwd}`,
              cause,
            }),
        ),
      );
      if (cwdInfo.type !== "Directory") {
        return yield* new BackgroundJobStartError({
          message: `Working directory is not a folder: ${input.cwd}`,
        });
      }
      const actualCwd = yield* checkCommand(input);

      const id = `job_${(yield* random.uuidV4()).replaceAll("-", "").slice(0, 16)}`;
      const paths = store.jobPaths(id)!;

      yield* fileSystem.makeDirectory(paths.dir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new BackgroundJobStartError({
              message: `Could not create background job folder: ${paths.dir}`,
              cause,
            }),
        ),
      );
      yield* fileSystem.writeFileString(paths.logPath, "").pipe(
        Effect.mapError(
          (cause) =>
            new BackgroundJobStartError({
              message: `Could not create background job log: ${paths.logPath}`,
              cause,
            }),
        ),
      );

      const env = buildJobEnvironment(hostEnvironment, input.threadId);
      const shell = yield* resolvePosixShell(env);
      const wrapper = {
        command: shell,
        args: [
          "-c",
          POSIX_WRAPPER_SCRIPT,
          "t3-job",
          input.command,
          paths.exitPath,
          paths.logPath,
          shell,
        ],
      };

      // Omit threadId so the job gets its own `--collect` scope in `app-t3code-agents.slice`
      // without touching the thread's agent scope tracking. On non-systemd hosts, `wrap`
      // falls back to a plain detached child (does not survive server restart).
      const launch = yield* agentScope.wrap({
        command: wrapper.command,
        args: wrapper.args,
        name: "job",
        env,
        survivesRestart: true,
      });

      const spawnResult = yield* spawner
        .spawn(
          ChildProcess.make(launch.command, launch.args, {
            cwd: actualCwd,
            env,
            extendEnv: false,
            detached: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.tap((handle) => handle.unref),
          Effect.map((handle) => ({ pid: Number(handle.pid) })),
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new BackgroundJobStartError({
                message: `Could not start background job command.`,
                cause,
              }),
          ),
          Effect.catchDefect((cause) =>
            Effect.fail(
              new BackgroundJobStartError({
                message: `Could not start background job command.`,
                cause,
              }),
            ),
          ),
          Effect.onError(() =>
            fileSystem.remove(paths.dir, { recursive: true }).pipe(Effect.ignore),
          ),
        );

      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const trimmedName = input.name?.trim();
      const record: BackgroundJobRecord = {
        id,
        threadId: input.threadId,
        command: input.command,
        cwd: actualCwd,
        ...(trimmedName && trimmedName.length > 0 ? { name: trimmedName } : {}),
        ...(launch.unit === undefined ? {} : { unit: launch.unit }),
        pid: spawnResult.pid,
        startedAt,
      };
      yield* writeRecord(record).pipe(
        Effect.mapError(
          (cause) =>
            new BackgroundJobStartError({
              message: `Could not save background job metadata.`,
              cause,
            }),
        ),
      );
      addActiveRecord(record);

      return {
        id,
        logPath: paths.logPath,
        cwd: actualCwd,
        startedAt,
        survivesRestart: launch.unit !== undefined,
      } satisfies StartedBackgroundJob;
    },
  );

  const list: BackgroundJobServiceShape["list"] = Effect.fn("BackgroundJobService.list")(
    function* (threadId) {
      const inspected = yield* inspectAll();
      return inspected
        .filter((item) => item.record.threadId === threadId)
        .toSorted((left, right) => right.record.startedAt.localeCompare(left.record.startedAt))
        .slice(0, LIST_MAX_JOBS)
        .map((item) => ({
          id: item.record.id,
          ...(item.record.name === undefined ? {} : { name: item.record.name }),
          command: item.record.command,
          cwd: item.record.cwd,
          status: statusFromInspection(item),
          startedAt: item.record.startedAt,
          ...(item.record.finishedAt === undefined ? {} : { finishedAt: item.record.finishedAt }),
          ...(item.state.kind === "exited"
            ? { exitCode: item.state.exitCode }
            : item.record.exitCode === undefined
              ? {}
              : { exitCode: item.record.exitCode }),
          logPath: item.logPath,
          delivered: item.record.deliveredAt !== undefined,
        }));
    },
  );

  const stop: BackgroundJobServiceShape["stop"] = Effect.fn("BackgroundJobService.stop")(
    function* (input) {
      if (!isValidBackgroundJobId(input.id)) {
        return yield* new BackgroundJobNotFoundError({
          id: input.id,
          message: `Background job "${input.id}" was not found for this thread.`,
        });
      }
      const record = yield* store.readRecord(input.id);
      if (record === undefined || record.threadId !== input.threadId) {
        return yield* new BackgroundJobNotFoundError({
          id: input.id,
          message: `Background job "${input.id}" was not found for this thread.`,
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const inspected = yield* inspectRecord(record, nowMs);
      if (inspected.state.kind === "stopped") {
        removeActiveRecord(record);
        return {
          id: record.id,
          status: "already_stopped",
          ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
          logPath: inspected.logPath,
        } satisfies StoppedBackgroundJob;
      }
      if (inspected.state.kind === "exited") {
        removeActiveRecord(record);
        return {
          id: record.id,
          status: "already_exited",
          exitCode: inspected.state.exitCode,
          logPath: inspected.logPath,
        } satisfies StoppedBackgroundJob;
      }

      // Write stoppedAt + deliveredAt before sending the kill signal so a concurrent reactor sweep
      // never dispatches a spurious exit notification for a job the agent explicitly stopped.
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const updated: BackgroundJobRecord = {
        ...record,
        stoppedAt: nowIso,
        finishedAt: nowIso,
        deliveredAt: nowIso,
      };
      yield* writeRecord(updated).pipe(Effect.ignore({ log: true }));
      removeActiveRecord(updated);

      if (record.unit !== undefined) {
        yield* agentScope.stop(record.unit).pipe(Effect.ignore({ log: true }));
      } else if (record.pid !== undefined) {
        yield* Effect.sync(() => terminateDetachedPid(record.pid!));
      }

      return {
        id: record.id,
        status: "stopped",
        logPath: inspected.logPath,
      } satisfies StoppedBackgroundJob;
    },
  );

  const markDelivered: BackgroundJobServiceShape["markDelivered"] = Effect.fn(
    "BackgroundJobService.markDelivered",
  )(function* (input) {
    const updated: BackgroundJobRecord = {
      ...input.record,
      exitCode: input.exitCode,
      finishedAt: input.record.finishedAt ?? input.deliveredAt,
      deliveredAt: input.deliveredAt,
    };
    yield* writeRecord(updated).pipe(Effect.ignore({ log: true }));
    removeActiveRecord(updated);
  });

  const pendingWork: BackgroundJobPendingWorkShape = {
    forThread: (threadId) => activeTasksByThread.get(threadId) ?? [],
    activeThreadIds: () => activeThreads,
  };

  // Hydrate the active-job snapshot from disk before serving requests after a restart.
  yield* inspectAll().pipe(Effect.ignore({ log: true }));

  return {
    service: {
      start,
      list,
      stop,
      inspectAll,
      markDelivered,
      readLogTail: (id, options) => store.readLogTail(id, options),
    } satisfies BackgroundJobServiceShape,
    pendingWork,
  };
});

export const layer = Layer.effect(
  BackgroundJobService,
  Effect.map(makeWithPendingWork, ({ service }) => service),
);

export const layerWithPendingWork = Layer.effectContext(
  Effect.map(makeWithPendingWork, ({ service, pendingWork }) =>
    Context.make(BackgroundJobService, service).pipe(
      Context.add(BackgroundJobPendingWork, pendingWork),
    ),
  ),
);
