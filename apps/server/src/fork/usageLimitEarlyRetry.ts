import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { nextThreadRetry as nextThreadRetryCore } from "@t3tools/limit-recovery";
import * as DateTime from "effect/DateTime";

import {
  buildLimitRecoveryCommand,
  limitRecoveryEarlyAttempt,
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
    attempt: limitRecoveryEarlyAttempt(thread),
  });
  return { atMs: retry.atMs, kind: retry.kind };
}

export function earlyLimitRecoveryCommand(
  thread: LimitedThread,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  refilled = false,
): OrchestrationV2Command | null {
  return buildLimitRecoveryCommand(thread, autoResume, nowMs, snooze, true, refilled);
}
