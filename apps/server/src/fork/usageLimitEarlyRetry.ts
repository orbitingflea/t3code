import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageLimitRecoveryReset } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { limitRecoveryCommand } from "../orchestration-v2/usageLimitRecovery.ts";

type LimitedThread = Parameters<typeof limitRecoveryCommand>[0];

// A limit can clear before its reported reset, for example when the account is swapped, so
// auto-resume tries about 2 and 30 minutes after the first limit before waiting for the reset.
const EARLY_RETRY_DELAYS_MS = [2 * 60_000, 28 * 60_000];

/** `runMessageId` is the limited run's message; early retry `n` sends `limit-retry:n:…`. */
function nextRetry(failedAt: DateTime.Utc, resetMs: number, runMessageId?: string) {
  const [kind, attempt] = runMessageId?.split(":") ?? [];
  const next = kind === "limit-retry" ? Number(attempt) + 1 : 0;
  const delay = EARLY_RETRY_DELAYS_MS[next];
  const atMs = DateTime.toEpochMillis(failedAt) + (delay ?? Infinity);
  return atMs < resetMs
    ? { atMs, kind: `limit-retry:${next}` }
    : { atMs: resetMs, kind: "limit-resume" };
}

/** Next attempt for a recovery candidate; refused-continuation backoffs wait for `usageLimitResetAt`. */
export function nextThreadRetry(thread: LimitedThread) {
  const recovery = thread.limitRecovery;
  if (
    recovery?.autoResume !== true ||
    recovery.runId !== thread.latestRunId ||
    recovery.resetAt !== thread.usageLimitResetAt ||
    (recovery.explicitResume === undefined && thread.lineage.workflowStep)
  ) {
    return { atMs: Infinity, kind: "limit-resume" as const };
  }
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  const base =
    thread.refusedContinuationBackoff === true || thread.lineage.workflowStep
      ? { atMs: resetMs, kind: "limit-resume" }
      : nextRetry(
          thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
          resetMs,
          thread.latestRunMessageId,
        );
  const snoozedMs =
    thread.snoozedUntil == null ? -Infinity : DateTime.toEpochMillis(thread.snoozedUntil);
  const atMs = Math.max(base.atMs, snoozedMs);
  return atMs < resetMs ? { atMs, kind: base.kind } : { atMs, kind: "limit-resume" };
}

/** When the limited run may be continued, given the reset its recovery waits for. */
export function runRetryAtMs(run: OrchestrationV2Run, recovery: UsageLimitRecoveryReset): number {
  const resetMs = Date.parse(recovery.resetAt);
  return recovery.refusedContinuation
    ? resetMs
    : nextRetry(run.completedAt ?? run.requestedAt, resetMs, run.userMessageId).atMs;
}

export function earlyLimitRecoveryCommand(
  thread: LimitedThread,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  const recovery = thread.limitRecovery;
  const armed =
    recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt;
  if (!armed) {
    // Keep a thread's auto-resume across early retries and when a resolved reset changes.
    const resume =
      autoResume ||
      (recovery?.autoResume === true &&
        (recovery.runId === thread.latestRunId ||
          thread.latestRunMessageId?.startsWith("limit-retry:") === true));
    return limitRecoveryCommand(thread, resume, nowMs, snooze);
  }
  if (recovery.autoResume && recovery.explicitResume === undefined && thread.lineage.workflowStep) {
    return limitRecoveryCommand(thread, autoResume, nowMs, snooze);
  }
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  if (!Number.isFinite(resetMs)) return null;
  const retry = nextThreadRetry(thread);
  if (retry.atMs > nowMs) return null;
  const command = limitRecoveryCommand(thread, autoResume, Math.max(nowMs, resetMs), snooze);
  if (command?.type !== "message.dispatch" || retry.kind === "limit-resume") return command;
  return {
    ...command,
    commandId: CommandId.make(command.commandId.replace(/^limit-resume:/, `${retry.kind}:`)),
    messageId: MessageId.make(command.messageId.replace(/^limit-resume:/, `${retry.kind}:`)),
  };
}
