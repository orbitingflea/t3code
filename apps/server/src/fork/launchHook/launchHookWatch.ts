// oxlint-disable effecttsgo/node-builtin-import -- external launch hook spawns a local watch process.
import * as NodeChildProcess from "node:child_process";

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  mapDriverToLaunchHookProvider,
  persistLaunchHookHostConfigDir,
  pruneLaunchHookHostConfigDirs,
  readLaunchHookHostConfigDir,
  readLaunchHookHostConfigDirByNativeId,
  resolveLaunchHookCommand,
  runLaunchHookPrepare,
  runLaunchHookRelease,
  type LaunchHookCommandSpec,
  type LaunchHookError,
  type LaunchHookLane,
  type LaunchHookPreparedSession,
  type LaunchHookProvider,
  type LaunchHookReportPayload,
  type LaunchHookSubprocessRunner,
} from "./launchHook.ts";

const DEFAULT_INITIAL_BACKOFF_MS = 100;
const DEFAULT_MAX_BACKOFF_MS = 10_000;
const HEALTHY_UPTIME_RESET_MS = 5_000;
const DEADLINE_INTERRUPT_TIMEOUT_MS = 5_000;

export interface WatchTrackLease {
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly provider: LaunchHookProvider;
  readonly hostConfigDir: string;
}

const RestartRequiredEventSchema = Schema.Struct({
  event: Schema.Literal("restart_required"),
  lease_id: Schema.NonEmptyString,
  lease_epoch: Schema.Number,
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  deadline_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
});
export type LaunchHookRestartRequiredEvent = {
  readonly event: "restart_required";
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly reason: string;
  readonly deadlineAtMs: number | undefined;
};

const CredentialUpdateEventSchema = Schema.Struct({
  event: Schema.Literal("credential_update"),
});

const WatchEventEnvelopeSchema = Schema.fromJsonString(
  Schema.Union([RestartRequiredEventSchema, CredentialUpdateEventSchema]),
);
const decodeWatchEnvelope = Schema.decodeUnknownOption(WatchEventEnvelopeSchema);

export type LaunchHookWatchEvent =
  | LaunchHookRestartRequiredEvent
  | { readonly event: "credential_update" };

export function parseDeadlineAtMs(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    // Heuristic: epoch seconds (< 1e12) vs epoch milliseconds (>= 1e12).
    return value < 1e12 ? Math.round(value * 1_000) : Math.round(value);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseResetAtSeconds(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs / 1_000 : undefined;
}

function encodeWatchTrack(lease: WatchTrackLease): string {
  return `${JSON.stringify({
    v: 1,
    cmd: "track",
    lease_id: lease.leaseId,
    lease_epoch: lease.leaseEpoch,
    provider: lease.provider,
    host_config_dir: lease.hostConfigDir,
  })}\n`;
}

function encodeWatchUntrack(leaseId: string, leaseEpoch: number): string {
  return `${JSON.stringify({
    v: 1,
    cmd: "untrack",
    lease_id: leaseId,
    lease_epoch: leaseEpoch,
  })}\n`;
}

function encodeWatchReport(
  leaseId: string,
  leaseEpoch: number,
  report: LaunchHookReportPayload,
): string {
  return `${JSON.stringify({
    v: 1,
    cmd: "report",
    lease_id: leaseId,
    lease_epoch: leaseEpoch,
    ...(report.rate_limit === undefined ? {} : { rate_limit: report.rate_limit }),
    ...(report.error_kind === undefined ? {} : { error_kind: report.error_kind }),
  })}\n`;
}

export function decodeWatchEvent(line: string): LaunchHookWatchEvent | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  const decoded = decodeWatchEnvelope(trimmed);
  if (Option.isNone(decoded)) return undefined;
  const value = decoded.value;
  if (value.event === "credential_update") {
    return { event: "credential_update" };
  }
  return {
    event: "restart_required",
    leaseId: value.lease_id,
    leaseEpoch: value.lease_epoch,
    reason: value.reason ?? "restart_required",
    deadlineAtMs: parseDeadlineAtMs(value.deadline_at),
  };
}

export interface LaunchHookWatchClient {
  readonly track: (lease: WatchTrackLease) => Effect.Effect<void>;
  readonly untrack: (leaseId: string, leaseEpoch: number) => Effect.Effect<void>;
  readonly report: (
    leaseId: string,
    leaseEpoch: number,
    report: LaunchHookReportPayload,
  ) => Effect.Effect<void>;
  readonly shutdown: Effect.Effect<void>;
}

export interface MakeLaunchHookWatchOptions {
  readonly hookCommand: LaunchHookCommandSpec;
  readonly env: NodeJS.ProcessEnv;
  readonly scope: Scope.Scope;
  readonly onRestartRequired: (event: LaunchHookRestartRequiredEvent) => Effect.Effect<void>;
  readonly initialBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
}

type WatchSignal =
  | { readonly _tag: "line"; readonly text: string }
  | {
      readonly _tag: "closed";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    };

/**
 * Maintains at most one `<hook> watch` child process for the whole server.
 * Restarts with exponential backoff on unexpected exit and replays `track` for every active lease.
 */
const WATCH_SHUTDOWN_SIGKILL_MS = 2_000;
const WATCH_SHUTDOWN_AFTER_SIGKILL_MS = 1_000;

const signalWatchChild = (
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
) => {
  try {
    child.stdin.end();
  } catch {}
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  } catch {}
};

const waitWatchChildExited = (
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void);
      return;
    }
    const finish = () => {
      child.off("close", finish);
      child.off("exit", finish);
      child.off("error", finish);
      resume(Effect.void);
    };
    child.once("close", finish);
    child.once("exit", finish);
    child.once("error", finish);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    return Effect.sync(() => {
      child.off("close", finish);
      child.off("exit", finish);
      child.off("error", finish);
    });
  });

const awaitWatchChildExit = (
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
): Effect.Effect<void> =>
  waitWatchChildExited(child).pipe(
    Effect.timeoutOption(Duration.millis(WATCH_SHUTDOWN_SIGKILL_MS)),
    Effect.flatMap((exited) =>
      Option.isSome(exited)
        ? Effect.void
        : Effect.sync(() => signalWatchChild(child, "SIGKILL")).pipe(
            Effect.andThen(
              waitWatchChildExited(child).pipe(
                Effect.timeoutOption(Duration.millis(WATCH_SHUTDOWN_AFTER_SIGKILL_MS)),
                Effect.asVoid,
              ),
            ),
          ),
    ),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );

export const makeLaunchHookWatch = Effect.fn("launchHookWatch.make")(function* (
  options: MakeLaunchHookWatchOptions,
): Effect.fn.Return<LaunchHookWatchClient> {
  const initialBackoffMs = Math.max(10, options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS);
  const maxBackoffMs = Math.max(initialBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
  const trackedLeases = new Map<string, WatchTrackLease>();
  let activeChild: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  let supervisorFiber: Fiber.Fiber<void, never> | null = null;
  let shuttingDown = false;

  const writeLine = (line: string) => {
    const child = activeChild;
    if (child === null || child.killed || child.stdin.destroyed || !child.stdin.writable) {
      return;
    }
    try {
      child.stdin.write(line, "utf8");
    } catch {}
  };

  const terminateActiveChild = () => {
    const child = activeChild;
    activeChild = null;
    if (child === null) return null;
    signalWatchChild(child, "SIGTERM");
    return child;
  };

  const terminateAndAwaitChild = (
    child: NodeChildProcess.ChildProcessWithoutNullStreams,
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.sync(() => {
        if (activeChild === child) {
          activeChild = null;
        }
        signalWatchChild(child, "SIGTERM");
      }).pipe(Effect.andThen(awaitWatchChildExit(child))),
    );

  const runSingleWatchProcess = Effect.fn("launchHookWatch.runOnce")(function* () {
    if (isShuttingDown()) {
      return { healthy: false };
    }
    const [command, ...prefixArgs] = options.hookCommand;
    const signals = yield* Queue.unbounded<WatchSignal>();
    const startedAtMs = yield* Clock.currentTimeMillis;
    let receivedValidEvent = false;
    let stdoutBuffer = "";

    const child = NodeChildProcess.spawn(command, [...prefixArgs, "watch"], {
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeChild = child;
    if (isShuttingDown()) {
      yield* terminateAndAwaitChild(child);
      return { healthy: false };
    }

    child.stdin.on("error", () => {});
    child.stderr.on("data", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex);
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        Queue.offerUnsafe(signals, { _tag: "line", text: line });
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });
    child.on("error", () => {
      Queue.offerUnsafe(signals, { _tag: "closed", code: null, signal: null });
    });
    child.on("close", (code, signal) => {
      if (stdoutBuffer.trim().length > 0) {
        Queue.offerUnsafe(signals, { _tag: "line", text: stdoutBuffer });
        stdoutBuffer = "";
      }
      Queue.offerUnsafe(signals, { _tag: "closed", code, signal });
    });

    // Replay all currently active leases immediately so reconnects never miss a pending switch.
    for (const lease of trackedLeases.values()) {
      writeLine(encodeWatchTrack(lease));
    }

    return yield* Effect.gen(function* () {
      while (true) {
        const next = yield* Queue.take(signals);
        if (next._tag === "closed") {
          const elapsedMs = (yield* Clock.currentTimeMillis) - startedAtMs;
          return { healthy: receivedValidEvent || elapsedMs >= HEALTHY_UPTIME_RESET_MS };
        }
        const parsed = decodeWatchEvent(next.text);
        if (parsed === undefined) continue;
        receivedValidEvent = true;
        if (parsed.event === "restart_required") {
          yield* options.onRestartRequired(parsed).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("launch-hook.watch.restart-handler-failed", {
                leaseId: parsed.leaseId,
                leaseEpoch: parsed.leaseEpoch,
                cause,
              }),
            ),
          );
        }
      }
    }).pipe(Effect.ensuring(terminateAndAwaitChild(child)));
  });

  const isShuttingDown = () => shuttingDown;

  // Watch shares the server's process group, so SIGINT/SIGTERM stops it before scope finalizers run.
  const onShutdownSignal = () => {
    shuttingDown = true;
    terminateActiveChild();
  };
  process.on("SIGINT", onShutdownSignal);
  process.on("SIGTERM", onShutdownSignal);

  const supervisorLoop = Effect.gen(function* () {
    let backoffMs = initialBackoffMs;
    while (!isShuttingDown()) {
      const outcome = yield* runSingleWatchProcess().pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("launch-hook.watch.process-failed", { cause }).pipe(
              Effect.as({ healthy: false }),
            ),
        ),
      );
      if (isShuttingDown()) break;
      if (outcome.healthy) backoffMs = initialBackoffMs;
      yield* Effect.sleep(Duration.millis(backoffMs));
      if (isShuttingDown()) break;
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    }
  });

  const ensureStarted = Effect.gen(function* () {
    if (shuttingDown || supervisorFiber !== null) return;
    supervisorFiber = yield* Effect.forkIn(supervisorLoop, options.scope);
  });

  const shutdown = Effect.gen(function* () {
    shuttingDown = true;
    process.off("SIGINT", onShutdownSignal);
    process.off("SIGTERM", onShutdownSignal);
    const child = terminateActiveChild();
    const fiber = supervisorFiber;
    supervisorFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
    if (child !== null) {
      yield* awaitWatchChildExit(child);
    }
  });

  yield* Scope.addFinalizer(options.scope, shutdown);

  return {
    track: Effect.fn("launchHookWatch.track")(function* (lease: WatchTrackLease) {
      if (shuttingDown) return;
      trackedLeases.set(lease.leaseId, lease);
      if (supervisorFiber === null) {
        yield* ensureStarted;
      } else {
        writeLine(encodeWatchTrack(lease));
      }
    }),
    untrack: (leaseId, leaseEpoch) =>
      Effect.sync(() => {
        const existing = trackedLeases.get(leaseId);
        if (existing !== undefined && existing.leaseEpoch === leaseEpoch) {
          trackedLeases.delete(leaseId);
        }
        writeLine(encodeWatchUntrack(leaseId, leaseEpoch));
      }),
    report: (leaseId, leaseEpoch, report) =>
      Effect.sync(() => {
        writeLine(encodeWatchReport(leaseId, leaseEpoch, report));
      }),
    shutdown,
  } satisfies LaunchHookWatchClient;
});

interface PendingRestartState {
  readonly leaseId: string;
  readonly leaseEpoch: number;
  reason: string;
  deadlineAtMs: number | undefined;
  armedDeadlineAtMs: number | undefined;
  deadlineFiber: Fiber.Fiber<void, never> | undefined;
  deadlineTriggered: boolean;
}

interface ActiveSessionLease {
  readonly providerSessionId: ProviderSessionId;
  readonly prepared: LaunchHookPreparedSession;
  readonly sessionScope: Scope.Scope;
  readonly onRestartRequired:
    | ((event: LaunchHookRestartRequiredEvent) => Effect.Effect<void>)
    | undefined;
  readonly onRestartDeadline:
    | ((event: LaunchHookRestartRequiredEvent) => Effect.Effect<boolean>)
    | undefined;
  nativeSessionId: string | undefined;
  releaseReason: string;
  lastReport: LaunchHookReportPayload | undefined;
  activeTurn:
    | { readonly providerThreadId: ProviderThreadId; readonly providerTurnId: ProviderTurnId }
    | undefined;
  pendingRestart: PendingRestartState | undefined;
}

export interface LaunchHookCoordinator {
  readonly enabled: boolean;
  readonly prepareForSession: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly driver: ProviderDriverKind;
    readonly modelSelection: ModelSelection;
    readonly cwd: string;
    readonly initialNativeThreadId?: string | undefined;
    readonly sessionScope: Scope.Scope;
    readonly onRestartRequired?:
      | ((event: LaunchHookRestartRequiredEvent) => Effect.Effect<void>)
      | undefined;
    readonly onRestartDeadline?:
      | ((event: LaunchHookRestartRequiredEvent) => Effect.Effect<boolean>)
      | undefined;
  }) => Effect.Effect<LaunchHookPreparedSession | undefined, LaunchHookError>;
  readonly noteReleaseReason: (providerSessionId: ProviderSessionId, reason: string) => void;
  readonly reportFailure: (
    providerSessionId: ProviderSessionId,
    failure: OrchestrationV2ProviderFailure,
  ) => Effect.Effect<void>;
  readonly releaseIfPendingRestart: (providerSessionId: ProviderSessionId) => Effect.Effect<void>;
  readonly observeProviderThread: (
    providerSessionId: ProviderSessionId,
    providerThread: Pick<OrchestrationV2ProviderThread, "ownerNodeId" | "nativeThreadRef">,
  ) => Effect.Effect<void>;
  readonly observeEvent: (
    providerSessionId: ProviderSessionId,
    event: ProviderAdapter.ProviderAdapterEvent,
  ) => Effect.Effect<void>;
  readonly onSessionMaybeIdle: (providerSessionId: ProviderSessionId) => Effect.Effect<void>;
  readonly shutdown: Effect.Effect<void>;
}

const NOOP_COORDINATOR: LaunchHookCoordinator = {
  enabled: false,
  prepareForSession: () => Effect.undefined,
  noteReleaseReason: () => {},
  reportFailure: () => Effect.void,
  releaseIfPendingRestart: () => Effect.void,
  observeProviderThread: () => Effect.void,
  observeEvent: () => Effect.void,
  onSessionMaybeIdle: () => Effect.void,
  shutdown: Effect.void,
};

export interface MakeLaunchHookCoordinatorOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir: string | undefined;
  readonly layerScope: Scope.Scope;
  readonly fileSystem: FileSystem.FileSystem;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isSessionBusy: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly interruptActiveTurn: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<void>;
  readonly releaseSessionForCredentialsChanged: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly detail: string;
    readonly onlyIfIdle: boolean;
  }) => Effect.Effect<void>;
  readonly runner?: LaunchHookSubprocessRunner | undefined;
  readonly watchInitialBackoffMs?: number | undefined;
  readonly watchMaxBackoffMs?: number | undefined;
}

function modelForPrepare(modelSelection: ModelSelection): string | undefined {
  const model = modelSelection.model.trim();
  if (model.length === 0 || model === "default" || model === "auto") return undefined;
  return model;
}

export const makeLaunchHookCoordinator = Effect.fn("launchHook.makeCoordinator")(function* (
  options: MakeLaunchHookCoordinatorOptions,
): Effect.fn.Return<LaunchHookCoordinator> {
  const hookCommand = yield* resolveLaunchHookCommand(options.env);
  if (hookCommand === undefined) {
    return NOOP_COORDINATOR;
  }

  const activeBySessionId = new Map<string, ActiveSessionLease>();
  const sessionIdByLeaseId = new Map<string, string>();
  const teardownWaiters = new Map<string, Deferred.Deferred<void>>();

  const SESSION_RECORD_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
  let lastPrunedAtMs = yield* Clock.currentTimeMillis;

  const scheduleSessionRecordPrune = (stateDir: string) =>
    pruneLaunchHookHostConfigDirs({
      stateDir,
      isSessionActive: (providerSessionId) => activeBySessionId.has(providerSessionId),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
      Effect.forkIn(options.layerScope),
    );

  if (options.stateDir !== undefined) {
    yield* scheduleSessionRecordPrune(options.stateDir);
  }

  const triggerRelease = (
    lease: ActiveSessionLease,
    detail: string,
    onlyIfIdle: boolean,
  ): Effect.Effect<void> => {
    const key = String(lease.providerSessionId);
    const current = activeBySessionId.get(key);
    if (
      current === undefined ||
      current.prepared.leaseId !== lease.prepared.leaseId ||
      current.prepared.leaseEpoch !== lease.prepared.leaseEpoch
    ) {
      return Effect.void;
    }
    lease.releaseReason = "credentials_changed";
    return options
      .releaseSessionForCredentialsChanged({
        providerSessionId: lease.providerSessionId,
        detail,
        onlyIfIdle,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("launch-hook.restart-release-failed", {
            providerSessionId: lease.providerSessionId,
            leaseId: lease.prepared.leaseId,
            leaseEpoch: lease.prepared.leaseEpoch,
            cause,
          }),
        ),
      );
  };

  const armDeadlineTimer = Effect.fn("launchHook.armDeadlineTimer")(function* (
    lease: ActiveSessionLease,
    pending: PendingRestartState,
  ) {
    if (pending.deadlineAtMs === undefined || pending.deadlineTriggered) return;
    if (
      pending.armedDeadlineAtMs !== undefined &&
      pending.armedDeadlineAtMs <= pending.deadlineAtMs
    ) {
      return;
    }
    const previousFiber = pending.deadlineFiber;
    pending.deadlineFiber = undefined;
    if (previousFiber !== undefined) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
    }
    if (pending.deadlineTriggered) return;
    const targetDeadlineAtMs = pending.deadlineAtMs;
    pending.armedDeadlineAtMs = targetDeadlineAtMs;
    const nowMs = yield* Clock.currentTimeMillis;
    const waitMs = Math.max(0, targetDeadlineAtMs - nowMs);
    pending.deadlineFiber = yield* Effect.sleep(Duration.millis(waitMs)).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const key = String(lease.providerSessionId);
          const current = activeBySessionId.get(key);
          if (
            current === undefined ||
            current.prepared.leaseId !== pending.leaseId ||
            current.prepared.leaseEpoch !== pending.leaseEpoch ||
            pending.armedDeadlineAtMs !== targetDeadlineAtMs ||
            pending.deadlineTriggered
          ) {
            return;
          }
          pending.deadlineTriggered = true;
          if (current.onRestartDeadline !== undefined) {
            const handled = yield* current
              .onRestartDeadline({
                event: "restart_required",
                leaseId: pending.leaseId,
                leaseEpoch: pending.leaseEpoch,
                reason: pending.reason,
                deadlineAtMs: pending.deadlineAtMs,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("launch-hook.restart-deadline-handler-failed", {
                    providerSessionId: lease.providerSessionId,
                    leaseId: pending.leaseId,
                    leaseEpoch: pending.leaseEpoch,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              );
            if (handled) {
              return;
            }
          }
          const activeTurn = current.activeTurn;
          if (activeTurn !== undefined) {
            yield* options
              .interruptActiveTurn({
                providerSessionId: lease.providerSessionId,
                providerThreadId: activeTurn.providerThreadId,
                providerTurnId: activeTurn.providerTurnId,
              })
              .pipe(
                Effect.timeoutOption(Duration.millis(DEADLINE_INTERRUPT_TIMEOUT_MS)),
                Effect.ignore,
              );
          }
          // Fork into layerScope so closing lease.sessionScope during release does not interrupt releaseEntry.
          yield* Effect.forkIn(
            triggerRelease(
              current,
              `Launch hook restart deadline reached (${pending.reason}).`,
              false,
            ),
            options.layerScope,
          );
        }),
      ),
      Effect.forkIn(lease.sessionScope),
    );
  });

  const handleRestartRequired = Effect.fn("launchHook.handleRestartRequired")(function* (
    event: LaunchHookRestartRequiredEvent,
  ) {
    const key = sessionIdByLeaseId.get(event.leaseId);
    if (key === undefined) return;
    const lease = activeBySessionId.get(key);
    if (lease === undefined) return;
    // Epoch fencing: ignore stale or mismatched lease epochs.
    if (
      lease.prepared.leaseId !== event.leaseId ||
      event.leaseEpoch !== lease.prepared.leaseEpoch
    ) {
      return;
    }
    const existingPending = lease.pendingRestart;
    let pending: PendingRestartState;
    if (
      existingPending !== undefined &&
      existingPending.leaseId === event.leaseId &&
      existingPending.leaseEpoch === event.leaseEpoch
    ) {
      existingPending.reason = event.reason;
      if (event.deadlineAtMs !== undefined) {
        existingPending.deadlineAtMs =
          existingPending.deadlineAtMs === undefined
            ? event.deadlineAtMs
            : Math.min(existingPending.deadlineAtMs, event.deadlineAtMs);
      }
      pending = existingPending;
    } else {
      pending = {
        leaseId: event.leaseId,
        leaseEpoch: event.leaseEpoch,
        reason: event.reason,
        deadlineAtMs: event.deadlineAtMs,
        armedDeadlineAtMs: undefined,
        deadlineFiber: undefined,
        deadlineTriggered: false,
      };
      lease.pendingRestart = pending;
    }

    if (lease.onRestartRequired !== undefined) {
      yield* lease
        .onRestartRequired({
          event: "restart_required",
          leaseId: pending.leaseId,
          leaseEpoch: pending.leaseEpoch,
          reason: pending.reason,
          deadlineAtMs: pending.deadlineAtMs,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("launch-hook.restart-listener-failed", {
              providerSessionId: lease.providerSessionId,
              leaseId: pending.leaseId,
              leaseEpoch: pending.leaseEpoch,
              cause,
            }),
          ),
        );
    }

    const busy = yield* options.isSessionBusy(lease.providerSessionId);
    if (!busy) {
      yield* Effect.forkIn(
        triggerRelease(lease, `Launch hook requested restart (${event.reason}).`, true),
        options.layerScope,
      );
    }
    yield* armDeadlineTimer(lease, pending);
  });

  const watch = yield* makeLaunchHookWatch({
    hookCommand,
    env: options.env,
    scope: options.layerScope,
    onRestartRequired: handleRestartRequired,
    ...(options.watchInitialBackoffMs === undefined
      ? {}
      : { initialBackoffMs: options.watchInitialBackoffMs }),
    ...(options.watchMaxBackoffMs === undefined ? {} : { maxBackoffMs: options.watchMaxBackoffMs }),
  });

  const resolveThreadPrepareMetadata = Effect.fn("launchHook.resolveThreadPrepareMetadata")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly provider: LaunchHookProvider;
      readonly initialNativeThreadId: string | undefined;
    }): Effect.fn.Return<{
      readonly lane: LaunchHookLane;
      readonly resumeId: string | undefined;
      readonly forkSourceDir: string | undefined;
    }> {
      const records = yield* options.projectionStore
        .getThreadRecords(input.threadId, ["contextTransfers"])
        .pipe(Effect.option);
      const thread = Option.map(records, (value) => value.thread).pipe(Option.getOrUndefined);
      const lane: LaunchHookLane =
        thread?.lineage.relationshipToParent === "subagent" || thread?.lineage.sideChat === true
          ? "short"
          : "long";
      if (input.initialNativeThreadId !== undefined) {
        return { lane, resumeId: input.initialNativeThreadId, forkSourceDir: undefined };
      }
      const pendingFork = Option.flatMap(records, (value) =>
        Option.fromNullishOr(
          value.contextTransfers.find(
            (transfer) =>
              transfer.type === "fork" &&
              transfer.targetThreadId === input.threadId &&
              transfer.status === "pending" &&
              transfer.resolution === null,
          ),
        ),
      );
      if (Option.isNone(pendingFork)) {
        return { lane, resumeId: undefined, forkSourceDir: undefined };
      }
      const transfer = pendingFork.value;
      const sourceRecords = yield* options.projectionStore
        .getThreadRecords(transfer.sourceThreadId, ["runs", "providerThreads"])
        .pipe(Effect.option);
      if (Option.isNone(sourceRecords)) {
        return { lane, resumeId: undefined, forkSourceDir: undefined };
      }
      const sourceRun = sourceRecords.value.runs.find(
        (candidate) => candidate.id === transfer.sourcePoint.runId,
      );
      const sourceProviderThread = sourceRecords.value.providerThreads.find(
        (candidate) => candidate.id === sourceRun?.providerThreadId,
      );
      if (
        sourceProviderThread === undefined ||
        mapDriverToLaunchHookProvider(sourceProviderThread.driver) !== input.provider
      ) {
        return { lane, resumeId: undefined, forkSourceDir: undefined };
      }
      const sourceNativeId = sourceProviderThread.nativeThreadRef?.nativeId ?? undefined;
      let forkSourceDir: string | undefined;
      if (options.stateDir !== undefined) {
        if (sourceProviderThread.providerSessionId != null) {
          forkSourceDir = yield* readLaunchHookHostConfigDir({
            stateDir: options.stateDir,
            provider: input.provider,
            providerSessionId: String(sourceProviderThread.providerSessionId),
          }).pipe(Effect.provideService(FileSystem.FileSystem, options.fileSystem));
        }
        if (forkSourceDir === undefined && sourceNativeId !== undefined) {
          forkSourceDir = yield* readLaunchHookHostConfigDirByNativeId({
            stateDir: options.stateDir,
            provider: input.provider,
            nativeSessionId: sourceNativeId,
          }).pipe(Effect.provideService(FileSystem.FileSystem, options.fileSystem));
        }
      }
      return { lane, resumeId: sourceNativeId, forkSourceDir };
    },
  );

  const persistHostConfigDirBestEffort = (input: {
    readonly provider: LaunchHookProvider;
    readonly providerSessionId: string;
    readonly hostConfigDir: string;
    readonly nativeSessionId?: string | undefined;
  }) => {
    const stateDir = options.stateDir;
    if (stateDir === undefined) return Effect.void;
    return persistLaunchHookHostConfigDir({
      stateDir,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      hostConfigDir: input.hostConfigDir,
      ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
    }).pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs - lastPrunedAtMs >= SESSION_RECORD_PRUNE_INTERVAL_MS) {
            lastPrunedAtMs = nowMs;
            yield* scheduleSessionRecordPrune(stateDir);
          }
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
      Effect.catch((error) =>
        Effect.logWarning("launch-hook.persist-host-config-dir-failed", {
          providerSessionId: input.providerSessionId,
          error,
        }),
      ),
      Effect.catchDefect((defect) =>
        Effect.logWarning("launch-hook.persist-host-config-dir-failed", {
          providerSessionId: input.providerSessionId,
          defect,
        }),
      ),
    );
  };

  const recordProviderThreadNativeId = Effect.fnUntraced(function* (
    providerSessionId: ProviderSessionId,
    providerThread: Pick<OrchestrationV2ProviderThread, "ownerNodeId" | "nativeThreadRef">,
  ) {
    if (providerThread.ownerNodeId !== null) return;
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    if (!nativeId) return;
    const key = String(providerSessionId);
    const active = activeBySessionId.get(key);
    if (active === undefined || active.nativeSessionId === nativeId) return;
    active.nativeSessionId = nativeId;
    yield* persistHostConfigDirBestEffort({
      provider: active.prepared.provider,
      providerSessionId: key,
      hostConfigDir: active.prepared.hostConfigDir,
      nativeSessionId: nativeId,
    });
  });

  const reportFailureForLease = (
    active: ActiveSessionLease,
    failure: OrchestrationV2ProviderFailure,
  ): Effect.Effect<void> => {
    if (
      (failure.class !== "usage_limit" && failure.class !== "permission_error") ||
      failure.code === "no_available_account"
    ) {
      return Effect.void;
    }
    const resetAtSeconds = parseResetAtSeconds(failure.resetAt);
    const errorKind = failure.class === "usage_limit" ? "quota_exhausted" : "auth_failed";
    const prevResetAt = active.lastReport?.rate_limit?.reset_at;
    if (active.lastReport?.error_kind === errorKind && prevResetAt === resetAtSeconds) {
      return Effect.void;
    }
    const report: LaunchHookReportPayload = {
      error_kind: errorKind,
      ...(resetAtSeconds === undefined ? {} : { rate_limit: { reset_at: resetAtSeconds } }),
    };
    active.lastReport = report;
    return watch.report(active.prepared.leaseId, active.prepared.leaseEpoch, report);
  };

  return {
    enabled: true,
    prepareForSession: Effect.fn("launchHook.prepareForSession")(function* (input) {
      const provider = mapDriverToLaunchHookProvider(input.driver);
      if (provider === undefined) return undefined;

      const key = String(input.providerSessionId);
      // Enforce strict stop-old-process -> release(old_epoch) -> prepare(new_epoch) ordering.
      while (true) {
        const previousTeardown = teardownWaiters.get(key);
        if (previousTeardown === undefined) break;
        yield* Deferred.await(previousTeardown);
      }

      const metadata = yield* resolveThreadPrepareMetadata({
        threadId: input.threadId,
        provider,
        initialNativeThreadId: input.initialNativeThreadId,
      });
      const model = modelForPrepare(input.modelSelection);
      // Register the release finalizer uninterruptibly once prepare acquires a lease so
      // an interrupt during best-effort disk persistence or watch tracking cannot leak it.
      let released = false;
      const prepared = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* restore(
            runLaunchHookPrepare({
              hookCommand,
              payload: {
                v: 1,
                session_id: key,
                provider,
                lane: metadata.lane,
                ...(model === undefined ? {} : { model }),
                cwd: input.cwd,
                mode: "host",
                ephemeral: false,
                ...(metadata.resumeId === undefined ? {} : { resume_id: metadata.resumeId }),
                ...(metadata.forkSourceDir === undefined
                  ? {}
                  : { fork_source_dir: metadata.forkSourceDir }),
              },
              env: options.env,
              ...(options.runner === undefined ? {} : { runner: options.runner }),
            }),
          );

          const teardownDone = yield* Deferred.make<void>();
          teardownWaiters.set(key, teardownDone);

          const activeLease: ActiveSessionLease = {
            providerSessionId: input.providerSessionId,
            prepared: result,
            sessionScope: input.sessionScope,
            onRestartRequired: input.onRestartRequired,
            onRestartDeadline: input.onRestartDeadline,
            nativeSessionId: input.initialNativeThreadId,
            releaseReason: "manual_shutdown",
            lastReport: undefined,
            activeTurn: undefined,
            pendingRestart: undefined,
          };
          activeBySessionId.set(key, activeLease);
          sessionIdByLeaseId.set(result.leaseId, key);

          // Registered BEFORE adapter.openSession so LIFO finalization stops the child process first,
          // then untracks & runs `<hook> release(old_epoch)`, and finally unblocks the next `prepare`.
          yield* Scope.addFinalizer(
            input.sessionScope,
            Effect.gen(function* () {
              released = true;
              if (activeBySessionId.get(key) === activeLease) {
                activeBySessionId.delete(key);
              }
              if (sessionIdByLeaseId.get(result.leaseId) === key) {
                sessionIdByLeaseId.delete(result.leaseId);
              }
              yield* watch.untrack(result.leaseId, result.leaseEpoch);
              yield* runLaunchHookRelease({
                hookCommand,
                payload: {
                  v: 1,
                  lease_id: result.leaseId,
                  lease_epoch: result.leaseEpoch,
                  reason: activeLease.releaseReason,
                  ...(activeLease.nativeSessionId === undefined
                    ? {}
                    : { native_session_id: activeLease.nativeSessionId }),
                  ...(activeLease.lastReport === undefined
                    ? {}
                    : { report: activeLease.lastReport }),
                },
                env: options.env,
                ...(options.runner === undefined ? {} : { runner: options.runner }),
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("launch-hook.release-failed", {
                    providerSessionId: input.providerSessionId,
                    leaseId: result.leaseId,
                    leaseEpoch: result.leaseEpoch,
                    cause,
                  }),
                ),
              );
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (teardownWaiters.get(key) === teardownDone) {
                    teardownWaiters.delete(key);
                  }
                }).pipe(Effect.andThen(Deferred.succeed(teardownDone, undefined)), Effect.asVoid),
              ),
            ),
          );

          if (!released) {
            yield* watch.track({
              leaseId: result.leaseId,
              leaseEpoch: result.leaseEpoch,
              provider: result.provider,
              hostConfigDir: result.hostConfigDir,
            });
            if (released) {
              yield* watch.untrack(result.leaseId, result.leaseEpoch);
            }
          }

          return result;
        }),
      );

      if (!released) {
        yield* persistHostConfigDirBestEffort({
          provider,
          providerSessionId: key,
          hostConfigDir: prepared.hostConfigDir,
          nativeSessionId: input.initialNativeThreadId,
        });
      }

      return prepared;
    }),

    noteReleaseReason: (providerSessionId, reason) => {
      const active = activeBySessionId.get(String(providerSessionId));
      if (active !== undefined) {
        if (
          reason === "credentials_changed" &&
          (active.releaseReason === "quota_exhausted" || active.releaseReason === "auth_failed")
        ) {
          return;
        }
        active.releaseReason = reason;
      }
    },

    reportFailure: Effect.fnUntraced(function* (providerSessionId, failure) {
      const active = activeBySessionId.get(String(providerSessionId));
      if (active === undefined) return;
      yield* reportFailureForLease(active, failure);
    }),

    releaseIfPendingRestart: Effect.fn("launchHook.releaseIfPendingRestart")(
      function* (providerSessionId) {
        const active = activeBySessionId.get(String(providerSessionId));
        if (active === undefined) return;
        const pending = active.pendingRestart;
        const reportErrorKind = active.lastReport?.error_kind;
        const needsRelease =
          pending !== undefined ||
          reportErrorKind === "quota_exhausted" ||
          reportErrorKind === "auth_failed";
        if (!needsRelease) return;
        const busy = yield* options.isSessionBusy(providerSessionId);
        if (busy) return;
        active.releaseReason =
          pending !== undefined
            ? "credentials_changed"
            : (reportErrorKind ?? "credentials_changed");
        const detail =
          pending !== undefined
            ? `Launch hook requested restart before reuse (${pending.reason}).`
            : `Launch hook lease reported ${reportErrorKind} before reuse.`;
        yield* options
          .releaseSessionForCredentialsChanged({
            providerSessionId,
            detail,
            onlyIfIdle: true,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("launch-hook.reuse-release-failed", {
                providerSessionId,
                leaseId: active.prepared.leaseId,
                leaseEpoch: active.prepared.leaseEpoch,
                cause,
              }),
            ),
          );
      },
    ),

    observeProviderThread: recordProviderThreadNativeId,

    observeEvent: Effect.fnUntraced(function* (providerSessionId, event) {
      const key = String(providerSessionId);
      const active = activeBySessionId.get(key);
      if (active === undefined) return;

      if (event.type === "provider_thread.updated") {
        yield* recordProviderThreadNativeId(providerSessionId, event.providerThread);
        return;
      }

      if (event.type === "provider_turn.updated") {
        if (event.providerTurn.status === "running") {
          active.activeTurn = {
            providerThreadId: event.providerTurn.providerThreadId,
            providerTurnId: event.providerTurn.id,
          };
        } else if (active.activeTurn?.providerTurnId === event.providerTurn.id) {
          active.activeTurn = undefined;
        }
        return;
      }

      if (event.type === "turn.terminal") {
        if (active.activeTurn?.providerThreadId === event.providerThreadId) {
          active.activeTurn = undefined;
        }
        if (event.status === "failed") {
          yield* reportFailureForLease(active, event.failure);
        }
        return;
      }

      if (
        event.type === "turn_item.updated" &&
        event.turnItem.type === "error" &&
        event.turnItem.failure !== undefined
      ) {
        yield* reportFailureForLease(active, event.turnItem.failure);
      }
    }),

    onSessionMaybeIdle: Effect.fnUntraced(function* (providerSessionId) {
      const active = activeBySessionId.get(String(providerSessionId));
      if (active === undefined || active.pendingRestart === undefined) return;
      const busy = yield* options.isSessionBusy(providerSessionId);
      if (busy) return;
      const pending = active.pendingRestart;
      yield* Effect.forkIn(
        triggerRelease(
          active,
          `Launch hook requested restart at turn boundary (${pending.reason}).`,
          true,
        ),
        options.layerScope,
      );
    }),

    shutdown: watch.shutdown,
  } satisfies LaunchHookCoordinator;
});
