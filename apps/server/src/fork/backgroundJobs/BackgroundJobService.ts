import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ForegroundCommands, makeForegroundCommands } from "./ForegroundCommands.ts";
import * as BashLimits from "./BashLimits.ts";
import * as BashOutput from "./BashOutput.ts";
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
const HISTORY_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const DELIVERED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function expired(record: BackgroundJobRecord, nowMs: number): boolean {
  return (
    record.deliveredAt !== undefined &&
    nowMs - Date.parse(record.deliveredAt) >= DELIVERED_RETENTION_MS
  );
}

function needsInspection(record: BackgroundJobRecord): boolean {
  return (
    !record.foregroundLog && record.deliveredAt === undefined && record.stoppedAt === undefined
  );
}

const EXCLUDED_ENV_KEYS = new Set([
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "WATCH_REPORT_DEPENDENCIES",
]);

// Run the command in a subshell so `exit N` or `exec` inside the command still lets the wrapper
// record the exit status atomically. Redirect stdout/stderr directly to out.log so descendants
// that keep stdio open cannot block wrapper exit on a pipe.
const POSIX_WRAPPER_SCRIPT = [
  'printf .; exec >>"$3" 2>&1',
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

interface JobInput {
  readonly threadId: ThreadId;
  readonly command: string;
  readonly cwd: string;
  readonly name?: string | undefined;
  readonly caller: CommandCheckCallerContext;
  readonly backgroundRunId?: RunId | null | undefined;
}

interface BashInput extends JobInput {
  readonly wait?: number | undefined;
  readonly timeout?: number | undefined;
  readonly memoryMiB?: number | undefined;
}

type StartError = BackgroundJobStartError | CommandCheckDeniedError | CommandCheckHookError;

export interface BackgroundJobServiceShape {
  readonly start: (input: JobInput) => Effect.Effect<StartedBackgroundJob, StartError>;
  readonly bash: (input: BashInput) => Effect.Effect<string, StartError>;
  readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<ListedBackgroundJob>>;
  readonly stop: (input: {
    readonly threadId: ThreadId;
    readonly id: string;
  }) => Effect.Effect<StoppedBackgroundJob, BackgroundJobNotFoundError | BackgroundJobStartError>;
  readonly stopForThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly isPending: (id: string) => Effect.Effect<boolean>;
  readonly inspectPending: () => Effect.Effect<ReadonlyArray<InspectedBackgroundJob>>;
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
      if (inspected.record.limitFailure) return "failed";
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
  const foreground = makeForegroundCommands();

  const store = makeBackgroundJobStore({ stateDir, fileSystem, path });
  const writeRecord = (record: BackgroundJobRecord) =>
    store
      .writeRecord(record)
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
      );

  // A command blocks its thread until its wake is delivered. Null: its record could not be read.
  const pending = new Map<
    string,
    { readonly threadId: ThreadId; readonly task: OrchestrationV2PendingBackgroundTask } | null
  >();
  const stateLock = yield* Semaphore.make(1);
  // Tracks spawns that have not yet published so thread-wide stops cannot race past handoff.
  const inFlightSpawns = new Map<ThreadId, Set<{ cancelled: boolean }>>();

  const addPendingRecord = (record: BackgroundJobRecord) => {
    pending.set(record.id, { threadId: record.threadId, task: toPendingBackgroundTask(record) });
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
  const inspectStatus = Effect.fnUntraced(function* (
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

  const limitFailure = Effect.fnUntraced(function* (record: BackgroundJobRecord, clear = false) {
    if (!record.unit || !record.limits || !agentScope.exitReason) return undefined;
    const reason = yield* agentScope.exitReason(record.unit, clear);
    return reason ? BashLimits.formatBashLimitFailure(reason, record.limits) : undefined;
  });

  const inspectRecord = Effect.fnUntraced(function* (record: BackgroundJobRecord, nowMs: number) {
    const item = yield* inspectStatus(record, nowMs);
    if (!record.limits || record.deliveredAt || item.state.kind !== "exited") return item;
    const failure = yield* limitFailure(record);
    if (record.unit && agentScope.reapScope) yield* agentScope.reapScope(record.unit);
    return failure ? { ...item, record: { ...record, limitFailure: failure } } : item;
  });

  let nextHistoryScan = 0;

  // Periodic sweeps are untraced to avoid flooding rotating trace logs.
  const inspectPending = Effect.fnUntraced(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const candidates = new Set(pending.keys());
    if (nowMs >= nextHistoryScan) {
      const ids = yield* store.listIds().pipe(Effect.option);
      if (Option.isSome(ids)) {
        for (const id of ids.value) candidates.add(id);
        nextHistoryScan = nowMs + HISTORY_SCAN_INTERVAL_MS;
      }
    }

    const inspected: Array<InspectedBackgroundJob> = [];
    for (const id of candidates) {
      const prior = pending.get(id);
      const loaded = yield* store.readRecord(id).pipe(Effect.option);
      if (pending.get(id) !== prior) continue;
      if (Option.isNone(loaded)) {
        if (prior === undefined) pending.set(id, null);
        continue;
      }
      const record = loaded.value;
      if (!record || !needsInspection(record)) {
        pending.delete(id);
        if (record && expired(record, nowMs)) {
          yield* fileSystem
            .remove(store.jobPaths(id)!.dir, { recursive: true })
            .pipe(Effect.ignore({ log: true }));
        }
        continue;
      }
      const item = yield* inspectRecord(record, nowMs);
      if (pending.get(id) !== prior) continue;
      addPendingRecord(record);
      inspected.push(item);
    }
    return inspected;
  });

  const spawn = Effect.fn("BackgroundJobService.spawn")(function* (
    input: JobInput,
    limits?: BashLimits.ResolvedBashLimits,
  ) {
    const spawnToken = { cancelled: false };
    const threadSpawns = inFlightSpawns.get(input.threadId) ?? new Set<{ cancelled: boolean }>();
    threadSpawns.add(spawnToken);
    inFlightSpawns.set(input.threadId, threadSpawns);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        threadSpawns.delete(spawnToken);
        if (threadSpawns.size === 0) inFlightSpawns.delete(input.threadId);
      }),
    );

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
    const actualCwd = yield* checkCommand({
      ...input,
      tool: limits ? "bash" : "t3_background_job_start",
    });

    const id = `job_${(yield* random.uuidV4()).replaceAll("-", "").slice(0, 16)}`;
    const paths = store.jobPaths(id)!;

    const env = buildJobEnvironment(hostEnvironment, input.threadId);
    const shell = yield* resolvePosixShell(env);
    const interpreter =
      limits === undefined
        ? shell
        : yield* resolveCommandPath("bash", { env }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.provideService(HostProcess.Platform, platform),
          );
    if (!interpreter)
      return yield* new BackgroundJobStartError({
        message: "Could not start background job command.",
      });
    const wrapper = {
      command: shell,
      args: [
        "-c",
        POSIX_WRAPPER_SCRIPT,
        "t3-job",
        input.command,
        paths.exitPath,
        paths.logPath,
        interpreter,
      ],
    };

    const launch = yield* agentScope.wrap({
      command: wrapper.command,
      args: wrapper.args,
      name: "job",
      env,
      survivesRestart: true,
      limits,
    });
    if (limits && !launch.unit)
      return yield* new BackgroundJobStartError({
        message: BashOutput.scopeUnavailable(limits.memoryMiB),
      });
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

    let handedOff = false;
    let keepLog = false;
    let reaped = false;
    const reap = Effect.gen(function* () {
      if (reaped || launch.unit === undefined || !agentScope.reapScope) {
        return { reaped: true, hadLiveProcesses: false };
      }
      const result = yield* agentScope.reapScope(launch.unit);
      reaped = true;
      return result;
    });
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (handedOff) return;
        if (!reaped && launch.unit !== undefined && agentScope.reapScope)
          yield* agentScope.reapScope(launch.unit);
        if (!keepLog) yield* fileSystem.remove(paths.dir, { recursive: true }).pipe(Effect.ignore);
      }),
    );

    if (spawnToken.cancelled) return yield* Effect.interrupt;
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(launch.command, launch.args, {
          cwd: actualCwd,
          env,
          extendEnv: false,
          detached: true,
          forceKillAfter: "1 second",
          stdin: "ignore",
          stdout: limits ? "pipe" : "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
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
      );

    // systemd-run may start successfully and still reject the requested scope.
    if (limits) {
      const ready = yield* Stream.runHead(handle.stdout).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(ready))
        return yield* new BackgroundJobStartError({
          message: BashOutput.scopeUnavailable(limits.memoryMiB),
        });
    }
    const trimmedName = input.name?.trim();
    const runId = input.caller.runId ?? input.backgroundRunId;
    const record: BackgroundJobRecord = {
      id,
      threadId: input.threadId,
      ...(runId == null ? {} : { runId }),
      command: input.command,
      cwd: actualCwd,
      ...(trimmedName && trimmedName.length > 0 ? { name: trimmedName } : {}),
      ...(launch.unit === undefined ? {} : { unit: launch.unit }),
      pid: Number(handle.pid),
      ...(limits ? { limits } : {}),
      startedAt,
    };
    // Only the atomic job.json publication lets a sweep see the command.
    // The process stays owned by this call until that handoff succeeds.
    const persist = (job: BackgroundJobRecord) =>
      writeRecord(job).pipe(
        Effect.mapError(
          (cause) =>
            new BackgroundJobStartError({
              message: "Could not save background job metadata.",
              cause,
            }),
        ),
      );
    const publish = Effect.gen(function* () {
      if (spawnToken.cancelled) return false;
      yield* persist(record);
      yield* handle.unref.pipe(Effect.orDie, Effect.asVoid);
      handedOff = true;
      addPendingRecord(record);
      if (spawnToken.cancelled) {
        yield* stopRecord(record);
        return false;
      }
      return true;
    }).pipe(
      Effect.uninterruptible,
      Effect.flatMap((published) => (published ? Effect.void : Effect.interrupt)),
    );
    const started: StartedBackgroundJob = {
      id,
      logPath: paths.logPath,
      cwd: actualCwd,
      startedAt,
      survivesRestart: launch.unit !== undefined,
    };
    const retain = Effect.gen(function* () {
      const finishedAt = DateTime.formatIso(yield* DateTime.now);
      yield* persist({ ...record, foregroundLog: true, finishedAt, deliveredAt: finishedAt });
      keepLog = true;
    });
    return { record, started, publish, retain, reap, exit: handle.exitStatus };
  });

  const start: BackgroundJobServiceShape["start"] = Effect.fn("BackgroundJobService.start")(
    function* (input) {
      const runId = input.caller.runId ?? input.backgroundRunId;
      const launch = Effect.scoped(
        Effect.gen(function* () {
          const job = yield* spawn(input);
          yield* job.publish;
          return job.started;
        }),
      );
      return runId == null ? yield* launch : yield* foreground.run(input.threadId, runId, launch);
    },
  );

  const bash: BackgroundJobServiceShape["bash"] = Effect.fn("BackgroundJobService.bash")(
    function* (input) {
      const { runId } = input.caller;
      if (runId === null)
        return yield* new BackgroundJobStartError({
          message: "The calling provider no longer owns an active thread run.",
        });
      const wait = input.wait ?? 30;
      if (wait > 30)
        return yield* new BackgroundJobStartError({ message: BashOutput.waitExceeded(wait) });
      const limits = yield* BashLimits.resolveBashLimits(hostEnvironment, input).pipe(
        Effect.mapError((error) => new BackgroundJobStartError({ message: error.message })),
      );
      const execute = Effect.scoped(
        Effect.gen(function* () {
          const job = yield* spawn(input, limits);
          const { id, logPath } = job.started;
          const status =
            wait === 0
              ? Option.none()
              : yield* job.exit.pipe(
                  Effect.mapError(
                    (cause) =>
                      new BackgroundJobStartError({
                        message: "Could not start background job command.",
                        cause,
                      }),
                  ),
                  Effect.timeoutOption(Duration.seconds(wait)),
                );
          const readOutput = () =>
            BashOutput.readBashOutput(logPath).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(
                (cause) =>
                  new BackgroundJobStartError({
                    message: "Could not start background job command.",
                    cause,
                  }),
              ),
            );
          if (Option.isNone(status)) {
            const output = yield* readOutput();
            yield* job.publish;
            return BashOutput.background(id, logPath, wait, output.output);
          }
          const exitCode = Option.getOrNull(yield* store.readExitCode(id));
          const failure = yield* limitFailure(job.record, true);
          const reapResult = yield* job.reap;
          const output = yield* readOutput();
          if (output.truncated) yield* job.retain;
          const notice =
            failure ??
            (reapResult.hadLiveProcesses
              ? BashOutput.leftoverProcessesNotice(exitCode, reapResult.reaped)
              : undefined);
          const note =
            notice === undefined && exitCode === 0 && BashOutput.isStandaloneCd(input.command)
              ? BashOutput.STANDALONE_CD_NOTE
              : undefined;
          return BashOutput.finished(exitCode, output.output, notice, note);
        }),
      );
      return yield* foreground.run(input.threadId, runId, execute);
    },
  );

  const list: BackgroundJobServiceShape["list"] = Effect.fn("BackgroundJobService.list")(
    function* (threadId) {
      const nowMs = yield* Clock.currentTimeMillis;
      const records: Array<BackgroundJobRecord> = [];
      for (const id of yield* store.listIds().pipe(Effect.orElseSucceed(() => []))) {
        const record = yield* store.readRecord(id).pipe(Effect.orElseSucceed(() => undefined));
        if (record?.threadId === threadId && !record.foregroundLog && !expired(record, nowMs)) {
          records.push(record);
        }
      }
      const recent = records
        .toSorted((left, right) => right.startedAt.localeCompare(left.startedAt))
        .slice(0, LIST_MAX_JOBS);
      const inspected = yield* Effect.forEach(recent, (record) => inspectRecord(record, nowMs));
      return inspected.map((item) => ({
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

  const stop: BackgroundJobServiceShape["stop"] = Effect.fn("BackgroundJobService.stop")(function* (
    input,
  ) {
    if (!isValidBackgroundJobId(input.id)) {
      return yield* new BackgroundJobNotFoundError({
        id: input.id,
        message: `Background job "${input.id}" was not found for this thread.`,
      });
    }
    const record = yield* store.readRecord(input.id).pipe(
      Effect.mapError(
        (cause) =>
          new BackgroundJobStartError({
            message: "Could not read background job metadata.",
            cause,
          }),
      ),
    );
    if (record === undefined || record.threadId !== input.threadId) {
      return yield* new BackgroundJobNotFoundError({
        id: input.id,
        message: `Background job "${input.id}" was not found for this thread.`,
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const inspected = yield* inspectRecord(record, nowMs);
    const decision = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* store.readRecord(input.id).pipe(
          Effect.mapError(
            (cause) =>
              new BackgroundJobStartError({
                message: "Could not read background job metadata.",
                cause,
              }),
          ),
        );
        if (latest === undefined || latest.threadId !== input.threadId) {
          return yield* new BackgroundJobNotFoundError({
            id: input.id,
            message: `Background job "${input.id}" was not found for this thread.`,
          });
        }
        if (latest.stoppedAt !== undefined) {
          pending.delete(latest.id);
          return {
            kind: "done" as const,
            result: {
              id: latest.id,
              status: "already_stopped",
              ...(latest.exitCode === undefined ? {} : { exitCode: latest.exitCode }),
              logPath: inspected.logPath,
            } satisfies StoppedBackgroundJob,
          };
        }
        if (inspected.state.kind === "exited" || latest.deliveredAt !== undefined) {
          if (needsInspection(latest)) addPendingRecord(latest);
          else pending.delete(latest.id);
          return {
            kind: "done" as const,
            result: {
              id: latest.id,
              status: "already_exited",
              exitCode:
                inspected.state.kind === "exited"
                  ? inspected.state.exitCode
                  : (latest.exitCode ?? null),
              logPath: inspected.logPath,
            } satisfies StoppedBackgroundJob,
          };
        }

        // Write stoppedAt + deliveredAt before sending the kill signal so a concurrent reactor sweep
        // never dispatches a spurious exit notification for a job the agent explicitly stopped.
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updated: BackgroundJobRecord = {
          ...latest,
          stoppedAt: nowIso,
          finishedAt: nowIso,
          deliveredAt: nowIso,
        };
        yield* writeRecord(updated).pipe(
          Effect.mapError(
            (cause) =>
              new BackgroundJobStartError({
                message: "Could not save background job metadata.",
                cause,
              }),
          ),
        );
        pending.delete(updated.id);
        return { kind: "stop" as const, record: latest };
      }),
    );

    if (decision.kind === "done") return decision.result;
    const stoppedRecord = decision.record;

    if (stoppedRecord.unit !== undefined) {
      if (stoppedRecord.limits && agentScope.reapScope) {
        if (!(yield* agentScope.reapScope(stoppedRecord.unit)).reaped) {
          yield* stateLock.withPermits(1)(
            Effect.gen(function* () {
              yield* writeRecord(stoppedRecord).pipe(Effect.ignore({ log: true }));
              addPendingRecord(stoppedRecord);
            }),
          );
          return yield* new BackgroundJobStartError({
            message: "Stop was requested, but process group termination could not be confirmed.",
          });
        }
      } else yield* agentScope.stop(stoppedRecord.unit).pipe(Effect.ignore({ log: true }));
    } else if (stoppedRecord.pid !== undefined) {
      yield* Effect.sync(() => terminateDetachedPid(stoppedRecord.pid!));
    }

    return {
      id: stoppedRecord.id,
      status: "stopped",
      logPath: inspected.logPath,
    } satisfies StoppedBackgroundJob;
  }, Effect.uninterruptible);

  const stopRecord = Effect.fn("BackgroundJobService.stopRecord")(function* (
    record: BackgroundJobRecord,
  ) {
    if (!needsInspection(record)) {
      pending.delete(record.id);
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const inspected = yield* inspectRecord(record, nowMs);
    const shouldTerminate = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* store.readRecord(record.id).pipe(Effect.orElseSucceed(() => record));
        if (latest === undefined || !needsInspection(latest)) {
          pending.delete(record.id);
          return "none" as const;
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updated: BackgroundJobRecord =
          inspected.state.kind === "exited"
            ? {
                ...latest,
                ...(inspected.record.limitFailure === undefined
                  ? {}
                  : { limitFailure: inspected.record.limitFailure }),
                exitCode: inspected.state.exitCode,
                finishedAt: latest.finishedAt ?? nowIso,
                deliveredAt: nowIso,
              }
            : {
                ...latest,
                stoppedAt: nowIso,
                finishedAt: nowIso,
                deliveredAt: nowIso,
              };
        yield* writeRecord(updated).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("background-jobs.thread-stop-record-write-failed", {
              jobId: record.id,
              threadId: record.threadId,
              cause,
            }),
          ),
        );
        pending.delete(updated.id);
        return inspected.state.kind === "exited" ? ("exited" as const) : ("running" as const);
      }),
    );

    if (shouldTerminate === "none") return;

    if (shouldTerminate === "exited") {
      if (inspected.record.limitFailure && record.unit && agentScope.exitReason) {
        yield* agentScope.exitReason(record.unit, true).pipe(Effect.ignore({ log: true }));
      }
      return;
    }

    if (record.unit !== undefined) {
      if (agentScope.reapScope) {
        const result = yield* agentScope.reapScope(record.unit);
        if (!result.reaped) {
          yield* Effect.logWarning("background-jobs.thread-stop-reap-unconfirmed", {
            jobId: record.id,
            threadId: record.threadId,
            unit: record.unit,
          });
          yield* agentScope.stop(record.unit).pipe(Effect.ignore({ log: true }));
        }
      } else {
        yield* agentScope.stop(record.unit).pipe(Effect.ignore({ log: true }));
      }
      if (record.limits && agentScope.exitReason) {
        yield* agentScope.exitReason(record.unit, true).pipe(Effect.ignore({ log: true }));
      }
    } else if (record.pid !== undefined) {
      yield* Effect.sync(() => terminateDetachedPid(record.pid!));
    }
  }, Effect.uninterruptible);

  const stopForThread: BackgroundJobServiceShape["stopForThread"] = Effect.fn(
    "BackgroundJobService.stopForThread",
  )(function* (threadId) {
    for (const token of inFlightSpawns.get(threadId) ?? []) token.cancelled = true;
    if (nextHistoryScan === 0) yield* inspectPending();

    const candidateIds: Array<string> = [];
    for (const [id, entry] of pending) {
      if (entry === null || entry.threadId === threadId) candidateIds.push(id);
    }

    yield* Effect.forEach(
      candidateIds,
      (id) =>
        Effect.gen(function* () {
          const record = yield* store.readRecord(id);
          if (!record) {
            pending.delete(id);
            return;
          }
          if (record.threadId !== threadId) return;
          yield* stopRecord(record);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("background-jobs.thread-stop-failed", {
              jobId: id,
              threadId,
              cause,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  }, Effect.uninterruptible);

  const isPending: BackgroundJobServiceShape["isPending"] = (id) =>
    Effect.sync(() => pending.get(id) !== undefined);

  const markDelivered: BackgroundJobServiceShape["markDelivered"] = Effect.fn(
    "BackgroundJobService.markDelivered",
  )(function* (input) {
    const clearUnit = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        if (pending.get(input.record.id) === undefined) return false;
        const loaded = yield* store.readRecord(input.record.id).pipe(Effect.option);
        if (Option.isNone(loaded)) return false;
        const latest = loaded.value;
        if (latest?.stoppedAt !== undefined || latest?.deliveredAt !== undefined) {
          pending.delete(input.record.id);
          return false;
        }
        const updated: BackgroundJobRecord = {
          ...(latest ?? input.record),
          ...(input.record.limitFailure === undefined
            ? {}
            : { limitFailure: input.record.limitFailure }),
          exitCode: input.exitCode,
          finishedAt: (latest ?? input.record).finishedAt ?? input.deliveredAt,
          deliveredAt: input.deliveredAt,
        };
        const saved = yield* writeRecord(updated).pipe(Effect.isSuccess);
        if (!saved) return false;
        pending.delete(updated.id);
        return Boolean(updated.limitFailure && updated.unit);
      }),
    );
    if (clearUnit && input.record.unit && agentScope.exitReason)
      yield* agentScope.exitReason(input.record.unit, true);
  });

  const pendingWork: BackgroundJobPendingWorkShape = {
    forThread: (threadId) => {
      const tasks: Array<OrchestrationV2PendingBackgroundTask> = [];
      for (const job of pending.values()) {
        if (job?.threadId === threadId) tasks.push(job.task);
      }
      return tasks;
    },
    activeThreadIds: () => {
      const threads = new Set<ThreadId>();
      for (const job of pending.values()) {
        if (job) threads.add(job.threadId);
      }
      return threads;
    },
  };

  return {
    service: {
      start,
      bash,
      list,
      stop,
      stopForThread,
      isPending,
      inspectPending,
      markDelivered,
      readLogTail: (id, options) => store.readLogTail(id, options),
    } satisfies BackgroundJobServiceShape,
    pendingWork,
    foreground: {
      ...foreground,
      stopThreadJobs: stopForThread,
    },
  };
});

export const layer = Layer.effect(
  BackgroundJobService,
  Effect.map(makeWithPendingWork, ({ service }) => service),
);

export const layerWithPendingWork = Layer.effectContext(
  Effect.gen(function* () {
    const { service, pendingWork, foreground } = yield* makeWithPendingWork;
    yield* service.inspectPending();
    return Context.make(BackgroundJobService, service).pipe(
      Context.add(BackgroundJobPendingWork, pendingWork),
      Context.add(ForegroundCommands, foreground),
    );
  }),
);
