import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { BackgroundJobService, type InspectedBackgroundJob } from "./BackgroundJobService.ts";

const MAX_RECOVERY_ATTEMPTS = 5;
const RECOVERY_RETRY_DELAY_MS = 2_000;
const WAKE_COMMAND_MAX_CHARS = 200;

function isMissingThreadError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly _tag?: unknown; readonly cause?: unknown };
  return (
    record._tag === "ProjectionStoreThreadNotFoundError" ||
    (record.cause !== undefined && isMissingThreadError(record.cause))
  );
}

function formatBackgroundJobWakeMessage(input: {
  readonly id: string;
  readonly name?: string | undefined;
  readonly command: string;
  readonly exitCode: number | null;
  readonly logPath: string;
  readonly tail: string;
}): string {
  const trimmedCommand = input.command.trim();
  const codePoints = [...trimmedCommand];
  const command =
    codePoints.length > WAKE_COMMAND_MAX_CHARS
      ? `${codePoints.slice(0, WAKE_COMMAND_MAX_CHARS).join("")}...`
      : trimmedCommand;
  const label = input.name === undefined ? "" : ` ("${input.name}")`;
  const status =
    input.exitCode === 0
      ? "completed (exit 0)"
      : input.exitCode === null
        ? "exited without an exit code"
        : `failed (exit ${input.exitCode})`;
  const header = `Background job ${input.id}${label} ${status}: ${command}`;
  const logLine = `Log: ${input.logPath}`;
  const trimmedTail = input.tail.trimEnd();
  if (trimmedTail.length === 0) {
    return `${header}\n${logLine}\n\nOutput: (empty)`;
  }
  return `${header}\n${logLine}\n\nLast lines of output:\n${trimmedTail}`;
}

interface BackgroundJobReactorShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly sweep: Effect.Effect<void>;
}

export class BackgroundJobReactor extends Context.Service<
  BackgroundJobReactor,
  BackgroundJobReactorShape
>()("t3/fork/backgroundJobs/BackgroundJobReactor") {}

const make = Effect.gen(function* () {
  const jobs = yield* BackgroundJobService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sweepLock = yield* Semaphore.make(1);
  const pendingRecovery = new Map<
    ThreadId,
    { readonly attempts: number; readonly nextRetryAtMs: number }
  >();

  const recoverThread = Effect.fn("BackgroundJobReactor.recoverThread")(function* (
    threadId: ThreadId,
    jobId?: string,
  ) {
    const recovered = yield* threads.recoverDelegatedTask(threadId).pipe(Effect.result);
    if (Result.isFailure(recovered)) {
      const attempts = (pendingRecovery.get(threadId)?.attempts ?? 0) + 1;
      if (isMissingThreadError(recovered.failure) || attempts >= MAX_RECOVERY_ATTEMPTS) {
        pendingRecovery.delete(threadId);
      } else {
        const nowMs = yield* Clock.currentTimeMillis;
        pendingRecovery.set(threadId, {
          attempts,
          nextRetryAtMs: nowMs + RECOVERY_RETRY_DELAY_MS,
        });
      }
      yield* Effect.logWarning("background-jobs.delegated-task-settle-failed", {
        ...(jobId === undefined ? {} : { jobId }),
        threadId,
        attempts,
        error: recovered.failure,
      });
      return;
    }
    pendingRecovery.delete(threadId);
  });

  /** The job owes its thread nothing more, so a delegated task it held can now settle. */
  const settle = Effect.fn("BackgroundJobReactor.settle")(function* (
    input: Parameters<typeof jobs.markDelivered>[0],
  ) {
    yield* jobs.markDelivered(input);
    yield* recoverThread(input.record.threadId, input.record.id);
  });

  const deliverWake = Effect.fn("BackgroundJobReactor.deliverWake")(function* (
    item: InspectedBackgroundJob & {
      readonly state: { readonly kind: "exited"; readonly exitCode: number | null };
    },
  ): Effect.fn.Return<boolean> {
    const { record, logPath, reapConfirmed } = item;
    const { exitCode } = item.state;
    if (!reapConfirmed) {
      yield* Effect.logWarning("background-jobs.wake-reap-unconfirmed", {
        jobId: record.id,
        threadId: record.threadId,
        unit: record.unit,
      });
      return true;
    }

    const shellResult = yield* threads.getThreadShell(record.threadId).pipe(Effect.result);
    if (Result.isFailure(shellResult)) {
      yield* Effect.logWarning("background-jobs.wake-shell-read-failed", {
        jobId: record.id,
        threadId: record.threadId,
        error: shellResult.failure,
      });
      return true;
    }

    const shell = shellResult.success;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) {
      yield* Effect.logInfo("background-jobs.wake-skipped-inactive-thread", {
        jobId: record.id,
        threadId: record.threadId,
      });
      if (shell === null) {
        yield* jobs.markDelivered({ record, exitCode, deliveredAt: nowIso });
      } else {
        yield* settle({ record, exitCode, deliveredAt: nowIso });
      }
      return false;
    }

    const tail = yield* jobs.readLogTail(record.id);
    const text = formatBackgroundJobWakeMessage({
      id: record.id,
      name: record.name,
      command: record.command,
      exitCode,
      logPath,
      tail: record.limitFailure ? [record.limitFailure, tail].join("\n") : tail,
    });
    const label = record.name ?? record.command;
    const outcome = record.limitFailure
      ? "failed"
      : exitCode === 0
        ? "completed"
        : exitCode === null
          ? "unknown"
          : "failed";
    const notification = {
      ...(record.runId === undefined ? {} : { sourceRunId: record.runId }),
      ...backgroundWorkNotification([
        {
          kind: "command",
          label,
          outcome,
          ...(exitCode === null ? {} : { exitCode }),
        },
      ]),
      detail: record.command,
    };

    if (!(yield* jobs.isPending(record.id))) return false;

    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`background-job:wake:${record.id}`),
        threadId: record.threadId,
        messageId: MessageId.make(`background-job:${record.id}`),
        text,
        notification,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);

    if (Result.isFailure(dispatched)) {
      // The orchestrator keeps a rejection, so sending this wake again can never deliver it.
      if (
        dispatched.failure._tag === "ThreadManagementProviderInstanceDisabledError" ||
        dispatched.failure._tag === "OrchestratorCommandPreviouslyRejectedError"
      ) {
        yield* Effect.logWarning("background-jobs.wake-undeliverable", {
          jobId: record.id,
          threadId: record.threadId,
          error: dispatched.failure,
        });
        yield* settle({ record, exitCode, deliveredAt: nowIso });
        return false;
      }
      yield* Effect.logWarning("background-jobs.wake-dispatch-failed", {
        jobId: record.id,
        threadId: record.threadId,
        error: dispatched.failure,
      });
      return true;
    }

    yield* settle({ record, exitCode, deliveredAt: nowIso });
    return false;
  });

  // Untraced to avoid flooding rotating trace logs on reactor wakeups.
  const runSweep = Effect.fnUntraced(function* (respectRetrySpacing: boolean) {
    const nowMs = yield* Clock.currentTimeMillis;
    const retryThreads = [...pendingRecovery.entries()]
      .filter(([, entry]) => !respectRetrySpacing || nowMs >= entry.nextRetryAtMs)
      .map(([threadId]) => threadId);
    if (retryThreads.length > 0) {
      yield* Effect.forEach(retryThreads, (threadId) => recoverThread(threadId), {
        discard: true,
      });
    }
    const inspected = yield* jobs.inspectPending();
    const pending = inspected.filter(
      (
        item,
      ): item is InspectedBackgroundJob & {
        readonly state: { readonly kind: "exited"; readonly exitCode: number | null };
      } => item.state.kind === "exited",
    );
    let hadTransientFailure = false;
    for (const item of pending) {
      const retryable = yield* deliverWake(item);
      if (retryable) hadTransientFailure = true;
    }
    return { hasRetryableWork: pendingRecovery.size > 0 || hadTransientFailure };
  });

  const sweepWithStatus = (respectRetrySpacing: boolean) =>
    sweepLock.withPermits(1)(
      runSweep(respectRetrySpacing).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("background-jobs.sweep-failed", { cause }).pipe(
            Effect.as({ hasRetryableWork: true }),
          ),
        ),
      ),
    );

  const sweep = Effect.asVoid(sweepWithStatus(false));

  const loop = Effect.fnUntraced(function* () {
    while (true) {
      const seenVersion = yield* jobs.wakeVersion();
      const { hasRetryableWork } = yield* sweepWithStatus(true);
      if ((yield* jobs.wakeVersion()) !== seenVersion) continue;
      let delayMs = yield* jobs.nextSweepDelayMs(hasRetryableWork);
      if (pendingRecovery.size > 0) {
        const nowMs = yield* Clock.currentTimeMillis;
        let earliestRetry = Number.POSITIVE_INFINITY;
        for (const entry of pendingRecovery.values()) {
          if (entry.nextRetryAtMs < earliestRetry) earliestRetry = entry.nextRetryAtMs;
        }
        const recoveryDelayMs = Math.min(
          RECOVERY_RETRY_DELAY_MS,
          Math.max(1, earliestRetry - nowMs),
        );
        delayMs = delayMs === null ? recoveryDelayMs : Math.min(delayMs, recoveryDelayMs);
      }
      if (delayMs === null) {
        yield* jobs.awaitWake(seenVersion);
      } else {
        yield* Effect.raceFirst(
          jobs.awaitWake(seenVersion),
          Effect.sleep(Duration.millis(delayMs)),
        );
      }
    }
  });

  const start: BackgroundJobReactorShape["start"] = Effect.fn("BackgroundJobReactor.start")(
    function* () {
      yield* loop().pipe(Effect.forkScoped);
    },
  );

  return { start, sweep } satisfies BackgroundJobReactorShape;
});

export const layer = Layer.effect(BackgroundJobReactor, make);
