import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  nextRunRetry,
  nextThreadRetry as nextThreadRetryCore,
  parseEarlyAttempt,
} from "@t3tools/limit-recovery";
import type { UsageLimitRecoveryReset } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import {
  buildLimitRecoveryCommand,
  type limitRecoveryCommand,
} from "../orchestration-v2/usageLimitRecovery.ts";

type LimitedThread = Parameters<typeof limitRecoveryCommand>[0];

/** Next attempt for a recovery candidate; refused-continuation backoffs wait for `usageLimitResetAt`. */
export function nextThreadRetry(thread: LimitedThread) {
  const recovery = thread.limitRecovery;
  const retry = nextThreadRetryCore({
    armed: recovery?.runId === thread.latestRunId && recovery?.resetAt === thread.usageLimitResetAt,
    recoveryAutoResume: recovery?.autoResume === true,
    explicitResumeKnown: recovery?.explicitResume !== undefined,
    workflowStep: thread.lineage.workflowStep === true,
    refusedContinuationBackoff: thread.refusedContinuationBackoff === true,
    failedAtMs: DateTime.toEpochMillis(
      thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
    ),
    resetMs: Date.parse(thread.usageLimitResetAt ?? ""),
    snoozedUntilMs:
      thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil),
    attempt: parseEarlyAttempt(thread.latestRunMessageId),
  });
  return { atMs: retry.atMs, kind: retry.kind };
}

/** When the limited run may be continued, given the reset its recovery waits for. */
export function runRetryAtMs(run: OrchestrationV2Run, recovery: UsageLimitRecoveryReset): number {
  return nextRunRetry({
    failedAtMs: DateTime.toEpochMillis(run.completedAt ?? run.requestedAt),
    resetMs: Date.parse(recovery.resetAt),
    refusedContinuation: recovery.refusedContinuation,
    attempt: parseEarlyAttempt(run.userMessageId),
  }).atMs;
}

export function earlyLimitRecoveryCommand(
  thread: LimitedThread,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  return buildLimitRecoveryCommand(thread, autoResume, nowMs, snooze, true);
}
