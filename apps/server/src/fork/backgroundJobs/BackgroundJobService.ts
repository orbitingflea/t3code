import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
import { isExpiredRecord, makeBackgroundJobIndex, needsInspection } from "./BackgroundJobIndex.ts";
import { BackgroundJobPendingWork } from "./BackgroundJobPendingWork.ts";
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
const HISTORY_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const POLL_RETRY_INTERVAL_MS = 2_000;
const HYDRATION_READ_CONCURRENCY = 16;
const PRUNE_REMOVE_CONCURRENCY = 8;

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

class BackgroundJobStartError extends Schema.TaggedError<BackgroundJobStartError>()(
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

const notFoundError = (id: string) =>
  new BackgroundJobNotFoundError({
    id,
    message: `Background job "${id}" was not found for this thread.`,
  });

const startCommandError = (cause?: unknown) =>
  new BackgroundJobStartError(
    cause === undefined
      ? { message: "Could not start background job command." }
      : { message: "Could not start background job command.", cause },
  );

const readMetadataError = (cause: unknown) =>
  new BackgroundJobStartError({ message: "Could not read background job metadata.", cause });

const saveMetadataError = (cause: unknown) =>
  new BackgroundJobStartError({ message: "Could not save background job metadata.", cause });

type BackgroundJobStatus = "running" | "completed" | "failed" | "stopped" | "unknown";

interface StartedBackgroundJob {
  readonly id: string;
  readonly logPath: string;
  readonly cwd: string;
  readonly startedAt: string;
  readonly survivesRestart: boolean;
}

interface ListedBackgroundJob {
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

interface StoppedBackgroundJob {
  readonly id: string;
  readonly status: "stopped" | "already_stopped" | "already_exited";
  readonly exitCode?: number | null | undefined;
  readonly logPath: string;
}

export interface InspectedBackgroundJob {
  readonly record: BackgroundJobRecord;
  readonly logPath: string;
  readonly reapConfirmed: boolean;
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

interface BackgroundJobServiceShape {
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
  readonly readLogTail: (id: string) => Effect.Effect<string>;
  readonly wakeVersion: () => Effect.Effect<number>;
  readonly awaitWake: (seenVersion: number) => Effect.Effect<void>;
  readonly nextSweepDelayMs: (hasRetryableWork: boolean) => Effect.Effect<number>;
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
  const serviceScope = yield* Effect.scope;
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

  const index = makeBackgroundJobIndex();
  const stateLock = yield* Semaphore.make(1);
  const hydrationLock = yield* Semaphore.make(1);
  // Tracks spawns that have not yet published so thread-wide stops and disk scans cannot race past handoff.
  const inFlightSpawns = new Map<ThreadId, Set<{ cancelled: boolean }>>();
  const activeSpawnIds = new Set<string>();
  const orphanSeenAt = new Map<string, number>();
  const stoppingJobs = new Map<string, Deferred.Deferred<void>>();
  const inProcessWaiters = new Map<
    string,
    { cancelled: boolean; settled: boolean; fiber?: Fiber.Fiber<void, never> }
  >();

  let wakeSeq = 0;
  const wakeWaiters = new Set<Deferred.Deferred<void>>();
  const signalWake = () => {
    wakeSeq += 1;
    if (wakeWaiters.size === 0) return;
    const waiters = [...wakeWaiters];
    wakeWaiters.clear();
    for (const waiter of waiters) Deferred.doneUnsafe(waiter, Exit.void);
  };

  const awaitWake: BackgroundJobServiceShape["awaitWake"] = (seenVersion) =>
    Effect.suspend(() => {
      if (wakeSeq !== seenVersion) return Effect.void;
      const waiter = Deferred.makeUnsafe<void>();
      wakeWaiters.add(waiter);
      return Deferred.await(waiter).pipe(
        Effect.ensuring(Effect.sync(() => void wakeWaiters.delete(waiter))),
      );
    });

  const attachExitWaiter = Effect.fn("BackgroundJobService.attachExitWaiter")(function* (
    id: string,
    exit: Effect.Effect<void>,
  ) {
    const state: { cancelled: boolean; settled: boolean; fiber?: Fiber.Fiber<void, never> } = {
      cancelled: false,
      settled: false,
    };
    const fiber = yield* exit.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.settled = true;
          if (inProcessWaiters.get(id) === state) inProcessWaiters.delete(id);
          if (!state.cancelled) signalWake();
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    if (!state.settled) {
      state.fiber = fiber;
      inProcessWaiters.set(id, state);
    }
  });

  const cancelWaiter = (id: string) =>
    Effect.suspend(() => {
      const state = inProcessWaiters.get(id);
      if (state === undefined) return Effect.void;
      state.cancelled = true;
      inProcessWaiters.delete(id);
      return state.fiber === undefined
        ? Effect.void
        : Fiber.interrupt(state.fiber).pipe(Effect.asVoid);
    });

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

  // Untraced because reactor sweeps and list() invoke it per job.
  const inspectStatus = Effect.fnUntraced(function* (
    record: BackgroundJobRecord,
    nowMs: number,
  ): Effect.fn.Return<Omit<InspectedBackgroundJob, "reapConfirmed">> {
    const paths = store.jobPaths(record.id)!;
    if (record.stoppedAt !== undefined) {
      return { record, logPath: paths.logPath, state: { kind: "stopped" } };
    }
    if (record.deliveredAt !== undefined) {
      if (record.exitCode !== undefined && record.exitCode !== null) {
        return {
          record,
          logPath: paths.logPath,
          state: { kind: "exited", exitCode: record.exitCode },
        };
      }
      const exitFileCode = yield* store.readExitCode(record.id);
      return {
        record,
        logPath: paths.logPath,
        state: { kind: "exited", exitCode: Option.getOrElse(exitFileCode, () => null) },
      };
    }
    if (record.exitCode !== undefined) {
      return {
        record,
        logPath: paths.logPath,
        state: { kind: "exited", exitCode: record.exitCode },
      };
    }
    const exitFileCode = yield* store.readExitCode(record.id);
    if (Option.isSome(exitFileCode)) {
      return {
        record,
        logPath: paths.logPath,
        state: { kind: "exited", exitCode: exitFileCode.value },
      };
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

  const forgetLimitedUnit = (record: Pick<BackgroundJobRecord, "limits" | "unit">) =>
    record.limits && record.unit && agentScope.exitReason
      ? agentScope.exitReason(record.unit, true).pipe(Effect.ignore({ log: true }), Effect.asVoid)
      : Effect.void;

  const limitFailure = Effect.fnUntraced(function* (record: BackgroundJobRecord) {
    if (!record.unit || !record.limits || !agentScope.exitReason) return undefined;
    const reason = yield* agentScope.exitReason(record.unit, false);
    return reason ? BashLimits.formatBashLimitFailure(reason, record.limits) : undefined;
  });

  const inspectRecord = Effect.fnUntraced(function* (
    record: BackgroundJobRecord,
    nowMs: number,
    reap = true,
  ): Effect.fn.Return<InspectedBackgroundJob> {
    const item = yield* inspectStatus(record, nowMs);
    if (!record.limits || record.deliveredAt || item.state.kind !== "exited") {
      return { ...item, reapConfirmed: true };
    }
    const failure = yield* limitFailure(record);
    let reapConfirmed = true;
    if (reap && record.unit && agentScope.reapScope) {
      reapConfirmed = (yield* agentScope.reapScope(record.unit)).reaped;
    }
    return {
      ...(failure ? { ...item, record: { ...record, limitFailure: failure } } : item),
      reapConfirmed,
    };
  });

  const upsertAndWake = (record: BackgroundJobRecord, wake = true) => {
    const { earliestExpiryMovedEarlier, overflowed } = index.upsert(record);
    if (wake && (earliestExpiryMovedEarlier || overflowed)) signalWake();
  };

  const removeJobDir = Effect.fnUntraced(function* (id: string) {
    return yield* fileSystem.remove(store.jobPaths(id)!.dir, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("background-jobs.prune-remove-failed", { jobId: id, cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
  });

  const orphanDirAgeMs = Effect.fnUntraced(function* (id: string, nowMs: number) {
    const seenAt = orphanSeenAt.get(id);
    if (seenAt !== undefined) return nowMs - seenAt;
    const stat = yield* fileSystem.stat(store.jobPaths(id)!.dir).pipe(Effect.option);
    const mtimeMs =
      Option.isSome(stat) && Option.isSome(stat.value.mtime)
        ? stat.value.mtime.value.getTime()
        : undefined;
    const observedAt = mtimeMs !== undefined && mtimeMs <= nowMs ? mtimeMs : nowMs;
    orphanSeenAt.set(id, observedAt);
    return nowMs - observedAt;
  });

  let hydrated = false;
  let nextHistoryScan = 0;
  let lastPruneAtMs = 0;

  const syncDisk = Effect.fnUntraced(function* (
    nowMs: number,
    isInitial: boolean,
    pruneOnDisk: boolean,
  ): Effect.fn.Return<ReadonlySet<string> | undefined> {
    const ids = yield* store.listIds().pipe(Effect.option);
    if (Option.isNone(ids)) {
      if (!isInitial) nextHistoryScan = nowMs + HISTORY_SCAN_INTERVAL_MS;
      return undefined;
    }
    const idSet = new Set(ids.value);
    for (const id of orphanSeenAt.keys()) {
      if (!idSet.has(id) || index.isKnown(id) || activeSpawnIds.has(id)) {
        orphanSeenAt.delete(id);
      }
    }
    const unknownIds = ids.value.filter((id) => !index.isKnown(id) && !activeSpawnIds.has(id));
    let failedExpiredIds: Set<string> | undefined;
    if (unknownIds.length > 0) {
      const expiredRecords: Array<BackgroundJobRecord> = [];
      const orphanIds: Array<string> = [];
      yield* Effect.forEach(
        unknownIds,
        (id) =>
          Effect.gen(function* () {
            if (index.isKnown(id) || activeSpawnIds.has(id)) return;
            const loaded = yield* store.readRecord(id).pipe(Effect.option);
            if (index.isKnown(id) || activeSpawnIds.has(id)) return;
            if (Option.isNone(loaded)) {
              index.markUnreadable(id);
              return;
            }
            const record = loaded.value;
            if (record === undefined) {
              if (!pruneOnDisk) return;
              const ageMs = yield* orphanDirAgeMs(id, nowMs);
              if (ageMs >= HISTORY_SCAN_INTERVAL_MS) orphanIds.push(id);
              return;
            }
            orphanSeenAt.delete(id);
            if (pruneOnDisk && !needsInspection(record) && isExpiredRecord(record, nowMs)) {
              expiredRecords.push(record);
              return;
            }
            upsertAndWake(record, false);
          }),
        { concurrency: HYDRATION_READ_CONCURRENCY, discard: true },
      );
      if (expiredRecords.length > 0) {
        yield* Effect.forEach(
          expiredRecords,
          (record) =>
            Effect.gen(function* () {
              const removed = yield* removeJobDir(record.id);
              if (!removed) {
                failedExpiredIds ??= new Set();
                failedExpiredIds.add(record.id);
                if (!index.hasRecord(record.id)) {
                  upsertAndWake(record, false);
                }
              }
            }),
          { concurrency: PRUNE_REMOVE_CONCURRENCY, discard: true },
        );
      }
      if (orphanIds.length > 0) {
        yield* Effect.forEach(
          orphanIds,
          (id) =>
            Effect.gen(function* () {
              if (activeSpawnIds.has(id) || index.isKnown(id)) return;
              const rechecked = yield* store.readRecord(id).pipe(Effect.option);
              if (activeSpawnIds.has(id) || index.isKnown(id)) return;
              if (Option.isNone(rechecked)) {
                index.markUnreadable(id);
                return;
              }
              if (rechecked.value !== undefined) {
                orphanSeenAt.delete(id);
                upsertAndWake(rechecked.value, false);
                return;
              }
              if (yield* removeJobDir(id)) orphanSeenAt.delete(id);
            }),
          { concurrency: PRUNE_REMOVE_CONCURRENCY, discard: true },
        );
      }
    }
    nextHistoryScan = nowMs + HISTORY_SCAN_INTERVAL_MS;
    if (isInitial) {
      hydrated = true;
      if (pruneOnDisk) lastPruneAtMs = nowMs;
      else if (index.nextExpiryAtMs() !== undefined) signalWake();
    }
    return failedExpiredIds;
  });

  const ensureHydrated = Effect.fnUntraced(function* (nowMs: number, pruneOnDisk: boolean) {
    if (hydrated) return undefined;
    return yield* hydrationLock.withPermits(1)(
      Effect.gen(function* () {
        if (!hydrated) return yield* syncDisk(nowMs, true, pruneOnDisk);
        return undefined;
      }),
    );
  });

  const pruneExpired = Effect.fnUntraced(function* (nowMs: number, skipIds?: ReadonlySet<string>) {
    const expiredIds = index.collectExpired(nowMs);
    const removableIds =
      skipIds === undefined ? expiredIds : expiredIds.filter((id) => !skipIds.has(id));
    if (removableIds.length === 0) {
      if (expiredIds.length > 0) lastPruneAtMs = nowMs;
      return;
    }
    lastPruneAtMs = nowMs;
    const removedIds: Array<string> = [];
    yield* Effect.forEach(
      removableIds,
      (id) =>
        Effect.gen(function* () {
          if (yield* removeJobDir(id)) removedIds.push(id);
        }),
      { concurrency: PRUNE_REMOVE_CONCURRENCY, discard: true },
    );
    if (removedIds.length > 0) index.evictMany(removedIds);
  });

  const hasUnwatchedPending = (): boolean => {
    for (const id of index.pendingIds()) {
      if (!inProcessWaiters.has(id) && !stoppingJobs.has(id)) return true;
    }
    return false;
  };

  const nextSweepDelayMs: BackgroundJobServiceShape["nextSweepDelayMs"] = Effect.fnUntraced(
    function* (hasRetryableWork) {
      if (!hydrated || hasRetryableWork || hasUnwatchedPending()) return POLL_RETRY_INTERVAL_MS;
      const nowMs = yield* Clock.currentTimeMillis;
      let targetMs = nextHistoryScan;
      const nextExpiry = index.nextExpiryAtMs();
      if (nextExpiry !== undefined) {
        const pruneTargetMs = Math.max(nextExpiry, lastPruneAtMs + HISTORY_SCAN_INTERVAL_MS);
        targetMs = Math.min(targetMs, pruneTargetMs);
      }
      return Math.min(HISTORY_SCAN_INTERVAL_MS, Math.max(1, targetMs - nowMs));
    },
  );

  // Sweeps are untraced to avoid flooding rotating trace logs.
  const inspectPending = Effect.fnUntraced(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    let failedExpiredIds: ReadonlySet<string> | undefined;
    if (!hydrated) {
      failedExpiredIds = yield* ensureHydrated(nowMs, true);
    } else if (nowMs >= nextHistoryScan) {
      failedExpiredIds = yield* hydrationLock.withPermits(1)(
        Effect.gen(function* () {
          if (nowMs >= nextHistoryScan) return yield* syncDisk(nowMs, false, true);
          return undefined;
        }),
      );
    }
    yield* pruneExpired(nowMs, failedExpiredIds);

    const inspected: Array<InspectedBackgroundJob> = [];
    for (const id of index.pendingIds()) {
      if (stoppingJobs.has(id)) continue;
      const prior = index.getPending(id);
      if (prior === undefined) continue;
      let record: BackgroundJobRecord;
      if (prior === null) {
        const loaded = yield* store.readRecord(id).pipe(Effect.option);
        if (index.getPending(id) !== prior) continue;
        if (Option.isNone(loaded)) continue;
        if (!loaded.value || !needsInspection(loaded.value)) {
          index.deletePending(id);
          if (loaded.value) {
            if (isExpiredRecord(loaded.value, nowMs)) {
              const removed = yield* removeJobDir(id);
              if (!removed) {
                const { overflowed } = index.upsert(loaded.value);
                if (overflowed) signalWake();
              }
            } else {
              const { overflowed } = index.upsert(loaded.value);
              if (overflowed) signalWake();
            }
          }
          continue;
        }
        record = loaded.value;
        index.upsert(record);
      } else {
        if (inProcessWaiters.has(id)) {
          const paths = store.jobPaths(id)!;
          inspected.push({
            record: prior.record,
            logPath: paths.logPath,
            reapConfirmed: true,
            state: { kind: "running" },
          });
          continue;
        }
        record = prior.record;
      }
      const item = yield* inspectRecord(record, nowMs);
      if (stoppingJobs.has(id) || index.getPending(id) === undefined) continue;
      if (
        item.state.kind === "running" &&
        record.limits &&
        record.unit &&
        agentScope.watchJobLimits
      ) {
        yield* agentScope.watchJobLimits(record.unit, record.limits.memoryMiB);
      }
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
    if (!interpreter) return yield* startCommandError();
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
    let handedOff = false;
    let keepLog = false;
    let spawned = false;
    let reaped = false;
    const reap = Effect.gen(function* () {
      if (reaped || launch.unit === undefined || !agentScope.reapScope) {
        return { reaped: true, hadLiveProcesses: false };
      }
      const result = yield* agentScope.reapScope(launch.unit);
      reaped = true;
      return result;
    });
    activeSpawnIds.add(id);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (handedOff) return;
        if (spawned) {
          yield* reap;
          yield* forgetLimitedUnit({ limits, unit: launch.unit });
        }
        if (!keepLog) yield* fileSystem.remove(paths.dir, { recursive: true }).pipe(Effect.ignore);
      }).pipe(Effect.ensuring(Effect.sync(() => void activeSpawnIds.delete(id)))),
    );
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

    if (spawnToken.cancelled) return yield* Effect.interrupt;
    spawned = true;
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
        Effect.mapError(startCommandError),
        Effect.catchDefect((cause) => Effect.fail(startCommandError(cause))),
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
      if (launch.unit && agentScope.watchJobLimits) {
        yield* agentScope.watchJobLimits(launch.unit, limits.memoryMiB);
      }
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
      writeRecord(job).pipe(Effect.mapError(saveMetadataError));
    const publish = Effect.gen(function* () {
      if (spawnToken.cancelled) return false;
      yield* persist(record);
      yield* handle.unref.pipe(Effect.orDie, Effect.asVoid);
      handedOff = true;
      if (!index.hasRecord(record.id)) index.upsert(record);
      activeSpawnIds.delete(record.id);
      if (spawnToken.cancelled) {
        yield* stopRecord(record);
        if (index.getPending(record.id) !== undefined) signalWake();
        return false;
      }
      yield* attachExitWaiter(record.id, handle.exitStatus.pipe(Effect.ignore));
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
      const retained: BackgroundJobRecord = {
        ...record,
        foregroundLog: true,
        finishedAt,
        deliveredAt: finishedAt,
      };
      yield* persist(retained);
      upsertAndWake(retained);
      activeSpawnIds.delete(retained.id);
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
                  Effect.mapError(startCommandError),
                  Effect.timeoutOption(Duration.seconds(wait)),
                );
          const readOutput = () =>
            BashOutput.readBashOutput(logPath).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.mapError(startCommandError),
            );
          if (Option.isNone(status)) {
            const output = yield* readOutput();
            yield* job.publish;
            return BashOutput.background(id, logPath, wait, output.output);
          }
          const exitCode = Option.getOrNull(yield* store.readExitCode(id));
          const failure = yield* limitFailure(job.record);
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
      if (!hydrated) yield* ensureHydrated(nowMs, false);
      const recent = index.listForThread(threadId, nowMs);
      const inspected = yield* Effect.forEach(recent, (record) =>
        inspectRecord(record, nowMs, false),
      );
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

  const markStoppedRecord = (record: BackgroundJobRecord, nowIso: string): BackgroundJobRecord => ({
    ...record,
    stoppedAt: nowIso,
    finishedAt: nowIso,
    deliveredAt: nowIso,
  });

  const awaitStopping = (id: string) =>
    Effect.suspend(() => {
      const inflight = stoppingJobs.get(id);
      return inflight === undefined ? Effect.void : Deferred.await(inflight);
    });

  const releaseStoppingGate = (id: string, gate: Deferred.Deferred<void>) => {
    if (stoppingJobs.get(id) === gate) {
      stoppingJobs.delete(id);
    }
    Deferred.doneUnsafe(gate, Exit.void);
    if (index.getPending(id) !== undefined) signalWake();
  };

  const terminateRecord = Effect.fn("BackgroundJobService.terminateRecord")(function* (
    record: BackgroundJobRecord,
    forceReap: boolean,
  ) {
    if (record.unit !== undefined) {
      if ((forceReap || record.limits !== undefined) && agentScope.reapScope) {
        return (yield* agentScope.reapScope(record.unit)).reaped;
      }
      yield* agentScope.stop(record.unit).pipe(Effect.ignore({ log: true }));
      return true;
    }
    if (record.pid !== undefined) {
      yield* Effect.sync(() => terminateDetachedPid(record.pid!));
    }
    return true;
  });

  const loadRecordById = Effect.fnUntraced(function* (id: string) {
    const cached = index.getRecord(id);
    if (cached !== undefined) return cached;
    if (hydrated && !index.hasExpiration(id) && index.getPending(id) !== null) return undefined;
    return yield* store.readRecord(id).pipe(Effect.mapError(readMetadataError));
  });

  const stop: BackgroundJobServiceShape["stop"] = Effect.fn("BackgroundJobService.stop")(function* (
    input,
  ) {
    if (!isValidBackgroundJobId(input.id)) {
      return yield* notFoundError(input.id);
    }
    const startNowMs = yield* Clock.currentTimeMillis;
    if (!hydrated) yield* ensureHydrated(startNowMs, false);

    while (true) {
      yield* awaitStopping(input.id);

      const record = yield* loadRecordById(input.id);
      if (record === undefined || record.threadId !== input.threadId) {
        return yield* notFoundError(input.id);
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const inspected = yield* inspectRecord(record, nowMs);

      const decision = yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          if (stoppingJobs.has(input.id)) {
            return { kind: "retry" as const };
          }
          const latest = yield* loadRecordById(input.id);
          if (latest === undefined || latest.threadId !== input.threadId) {
            return yield* notFoundError(input.id);
          }
          if (latest.stoppedAt !== undefined) {
            upsertAndWake(latest);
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
          if (latest.deliveredAt !== undefined) {
            upsertAndWake(latest);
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
          if (inspected.state.kind === "exited") {
            if (!inspected.reapConfirmed) {
              if (needsInspection(latest)) index.upsert(latest);
              return { kind: "unconfirmed_exited" as const, record: latest };
            }
            if (needsInspection(latest)) index.upsert(latest);
            else index.deletePending(latest.id);
            return {
              kind: "done" as const,
              result: {
                id: latest.id,
                status: "already_exited",
                exitCode: inspected.state.exitCode,
                logPath: inspected.logPath,
              } satisfies StoppedBackgroundJob,
            };
          }

          const gate = Deferred.makeUnsafe<void>();
          stoppingJobs.set(latest.id, gate);
          return { kind: "stop" as const, record: latest, gate };
        }),
      );

      if (decision.kind === "retry") continue;
      if (decision.kind === "done") return decision.result;
      if (decision.kind === "unconfirmed_exited") {
        if (decision.record.unit !== undefined) {
          yield* agentScope.stop(decision.record.unit).pipe(Effect.ignore({ log: true }));
        }
        return yield* new BackgroundJobStartError({
          message: "Stop was requested, but process group termination could not be confirmed.",
        });
      }

      const { record: target, gate } = decision;
      const releaseGate = () => releaseStoppingGate(target.id, gate);

      yield* Effect.gen(function* () {
        const terminated = yield* terminateRecord(target, false);
        if (!terminated) {
          if (target.unit !== undefined) {
            yield* agentScope.stop(target.unit).pipe(Effect.ignore({ log: true }));
          }
          return yield* new BackgroundJobStartError({
            message: "Stop was requested, but process group termination could not be confirmed.",
          });
        }

        yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const stoppedRecord = markStoppedRecord(target, nowIso);
            yield* writeRecord(stoppedRecord).pipe(Effect.mapError(saveMetadataError));
            upsertAndWake(stoppedRecord);
          }),
        );
      }).pipe(Effect.ensuring(Effect.sync(releaseGate)));
      yield* cancelWaiter(target.id);
      yield* forgetLimitedUnit(target);

      return {
        id: target.id,
        status: "stopped",
        logPath: inspected.logPath,
      } satisfies StoppedBackgroundJob;
    }
  }, Effect.uninterruptible);

  const stopRecord = Effect.fn("BackgroundJobService.stopRecord")(function* (
    record: BackgroundJobRecord,
  ) {
    while (true) {
      yield* awaitStopping(record.id);

      const current = index.getRecord(record.id) ?? record;
      if (!needsInspection(current)) {
        index.deletePending(current.id);
        return;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const inspected = yield* inspectRecord(current, nowMs);

      const decision = yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          if (stoppingJobs.has(record.id)) {
            return { kind: "retry" as const };
          }
          const latest = index.getRecord(record.id) ?? current;
          if (!needsInspection(latest)) {
            index.deletePending(latest.id);
            return { kind: "none" as const };
          }
          if (inspected.state.kind === "exited") {
            if (!inspected.reapConfirmed) {
              return { kind: "unconfirmed_exited" as const, record: latest };
            }
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const updated: BackgroundJobRecord = {
              ...latest,
              ...(inspected.record.limitFailure === undefined
                ? {}
                : { limitFailure: inspected.record.limitFailure }),
              exitCode: inspected.state.exitCode,
              finishedAt: latest.finishedAt ?? nowIso,
              deliveredAt: nowIso,
            };
            const saved = yield* writeRecord(updated).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("background-jobs.thread-stop-record-write-failed", {
                  jobId: record.id,
                  threadId: record.threadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            if (!saved) return { kind: "none" as const };
            upsertAndWake(updated);
            return { kind: "exited" as const, record: latest };
          }

          const gate = Deferred.makeUnsafe<void>();
          stoppingJobs.set(latest.id, gate);
          return { kind: "stop" as const, record: latest, gate };
        }),
      );

      if (decision.kind === "retry") continue;
      if (decision.kind === "none") return;
      if (decision.kind === "exited") {
        yield* cancelWaiter(decision.record.id);
        yield* forgetLimitedUnit(decision.record);
        return;
      }
      if (decision.kind === "unconfirmed_exited") {
        if (decision.record.unit !== undefined) {
          yield* agentScope.stop(decision.record.unit).pipe(Effect.ignore({ log: true }));
        }
        if (index.getPending(decision.record.id) !== undefined) signalWake();
        yield* Effect.logWarning("background-jobs.thread-stop-reap-unconfirmed", {
          jobId: decision.record.id,
          threadId: decision.record.threadId,
          unit: decision.record.unit,
        });
        return;
      }

      const { record: target, gate } = decision;
      const releaseGate = () => releaseStoppingGate(target.id, gate);

      const persisted = yield* Effect.gen(function* () {
        const terminated = yield* terminateRecord(target, true);
        if (!terminated) {
          if (target.unit !== undefined) {
            yield* agentScope.stop(target.unit).pipe(Effect.ignore({ log: true }));
          }
          yield* Effect.logWarning("background-jobs.thread-stop-reap-unconfirmed", {
            jobId: target.id,
            threadId: target.threadId,
            unit: target.unit,
          });
          return false;
        }

        return yield* stateLock.withPermits(1)(
          Effect.gen(function* () {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const updated = markStoppedRecord(target, nowIso);
            const saved = yield* writeRecord(updated).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("background-jobs.thread-stop-record-write-failed", {
                  jobId: target.id,
                  threadId: target.threadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            if (!saved) return false;
            upsertAndWake(updated);
            return true;
          }),
        );
      }).pipe(Effect.ensuring(Effect.sync(releaseGate)));
      if (persisted) {
        yield* cancelWaiter(target.id);
        yield* forgetLimitedUnit(target);
      }
      return;
    }
  }, Effect.uninterruptible);

  const stopForThread: BackgroundJobServiceShape["stopForThread"] = Effect.fn(
    "BackgroundJobService.stopForThread",
  )(function* (threadId) {
    for (const token of inFlightSpawns.get(threadId) ?? []) token.cancelled = true;
    const nowMs = yield* Clock.currentTimeMillis;
    if (!hydrated) yield* ensureHydrated(nowMs, false);

    const candidateIds = index.pendingIdsForThread(threadId);

    yield* Effect.forEach(
      candidateIds,
      (id) =>
        Effect.gen(function* () {
          const entry = index.getPending(id);
          const record =
            entry === null
              ? yield* store.readRecord(id)
              : entry !== undefined
                ? entry.record
                : index.getRecord(id);
          if (!record) {
            if (index.getPending(id) === entry) index.deletePending(id);
            return;
          }
          let targetRecord = record;
          if (entry === null) {
            const current = index.getPending(id);
            if (current === null) index.upsert(record);
            else if (current === undefined) return;
            else targetRecord = current.record;
          }
          if (targetRecord.threadId !== threadId) return;
          yield* stopRecord(targetRecord);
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
    Effect.sync(() => !stoppingJobs.has(id) && index.getPending(id) !== undefined);

  const markDelivered: BackgroundJobServiceShape["markDelivered"] = Effect.fn(
    "BackgroundJobService.markDelivered",
  )(function* (input) {
    const result = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        if (stoppingJobs.has(input.record.id)) return { delivered: false, clearUnit: false };
        if (index.getPending(input.record.id) === undefined) {
          return { delivered: false, clearUnit: false };
        }
        const latest = index.getRecord(input.record.id);
        if (latest?.stoppedAt !== undefined || latest?.deliveredAt !== undefined) {
          index.deletePending(input.record.id);
          return { delivered: true, clearUnit: false };
        }
        const base = latest ?? input.record;
        const updated: BackgroundJobRecord = {
          ...base,
          ...(input.record.limitFailure === undefined
            ? {}
            : { limitFailure: input.record.limitFailure }),
          exitCode: input.exitCode,
          finishedAt: base.finishedAt ?? input.deliveredAt,
          deliveredAt: input.deliveredAt,
        };
        const saved = yield* writeRecord(updated).pipe(Effect.isSuccess);
        if (!saved) return { delivered: false, clearUnit: false };
        const { overflowed } = index.upsert(updated);
        if (overflowed) signalWake();
        return {
          delivered: true,
          clearUnit: Boolean(updated.limits && updated.unit),
        };
      }),
    );
    if (result.delivered) yield* cancelWaiter(input.record.id);
    if (result.clearUnit) yield* forgetLimitedUnit(input.record);
  });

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
      readLogTail: store.readLogTail,
      wakeVersion: () => Effect.sync(() => wakeSeq),
      awaitWake,
      nextSweepDelayMs,
    } satisfies BackgroundJobServiceShape,
    pendingWork: index.pendingWork,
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
