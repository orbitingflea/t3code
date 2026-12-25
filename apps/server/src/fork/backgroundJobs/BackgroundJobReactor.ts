import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { BackgroundJobService, type InspectedBackgroundJob } from "./BackgroundJobService.ts";

const DEFAULT_SWEEP_INTERVAL: Duration.Input = "2 seconds";
const WAKE_COMMAND_MAX_CHARS = 200;
const WAKE_TAIL_MAX_BYTES = 4096;
const WAKE_TAIL_MAX_LINES = 40;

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

export interface BackgroundJobReactorShape {
  readonly start: (options?: {
    readonly interval?: Duration.Input;
  }) => Effect.Effect<void, never, Scope.Scope>;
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

  /** The job owes its thread nothing more, so a delegated task it held can now settle. */
  const settle = Effect.fn("BackgroundJobReactor.settle")(function* (
    input: Parameters<typeof jobs.markDelivered>[0],
  ) {
    yield* jobs.markDelivered(input);
    const { threadId } = input.record;
    yield* threads.recoverDelegatedTask(threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("background-jobs.delegated-task-settle-failed", {
          jobId: input.record.id,
          threadId,
          error,
        }),
      ),
    );
  });

  const deliverWake = Effect.fn("BackgroundJobReactor.deliverWake")(function* (
    item: InspectedBackgroundJob & {
      readonly state: { readonly kind: "exited"; readonly exitCode: number | null };
    },
  ) {
    const { record, logPath } = item;
    const { exitCode } = item.state;

    const shellResult = yield* threads.getThreadShell(record.threadId).pipe(Effect.result);
    if (Result.isFailure(shellResult)) {
      yield* Effect.logWarning("background-jobs.wake-shell-read-failed", {
        jobId: record.id,
        threadId: record.threadId,
        error: shellResult.failure,
      });
      return;
    }

    const shell = shellResult.success;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (
      shell === null ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      (isDelegatedAppThread(shell) && shell.latestRunStopRequested)
    ) {
      yield* Effect.logInfo("background-jobs.wake-skipped-inactive-thread", {
        jobId: record.id,
        threadId: record.threadId,
      });
      yield* settle({ record, exitCode, deliveredAt: nowIso });
      return;
    }

    const tail = yield* jobs.readLogTail(record.id, {
      maxBytes: WAKE_TAIL_MAX_BYTES,
      maxLines: WAKE_TAIL_MAX_LINES,
    });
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

    if (!(yield* jobs.isPending(record.id))) return;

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
        return;
      }
      yield* Effect.logWarning("background-jobs.wake-dispatch-failed", {
        jobId: record.id,
        threadId: record.threadId,
        error: dispatched.failure,
      });
      return;
    }

    yield* settle({ record, exitCode, deliveredAt: nowIso });
  });

  // Periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs when idle.
  const runSweep = Effect.fnUntraced(function* () {
    const inspected = yield* jobs.inspectPending();
    const pending = inspected.filter(
      (
        item,
      ): item is InspectedBackgroundJob & {
        readonly state: { readonly kind: "exited"; readonly exitCode: number | null };
      } => item.state.kind === "exited",
    );
    yield* Effect.forEach(pending, deliverWake, { discard: true });
  });

  const sweep = sweepLock.withPermits(1)(
    runSweep().pipe(
      Effect.catchCause((cause) => Effect.logWarning("background-jobs.sweep-failed", { cause })),
    ),
  );

  const start: BackgroundJobReactorShape["start"] = Effect.fn("BackgroundJobReactor.start")(
    function* (options) {
      yield* sweep.pipe(
        Effect.repeat(Schedule.spaced(options?.interval ?? DEFAULT_SWEEP_INTERVAL)),
        Effect.asVoid,
        Effect.forkScoped,
      );
    },
  );

  return { start, sweep } satisfies BackgroundJobReactorShape;
});

export const layer = Layer.effect(BackgroundJobReactor, make);
