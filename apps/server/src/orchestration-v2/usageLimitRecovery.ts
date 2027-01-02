import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2LimitRecovery,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  decideLimitRecovery,
  MAX_OVERDUE_ARM_MS,
  parseEarlyAttempt,
} from "@t3tools/limit-recovery";
import {
  isRefusedContinuationRetry,
  REFUSED_CONTINUATION_BACKOFF_MINUTES,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import {
  explicitlyRequested,
  LIMIT_RECOVERY_ARM_ID_PREFIX,
  LIMIT_RECOVERY_RESUME_ID_PREFIX,
} from "./LimitRecoveryRequest.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export { MAX_OVERDUE_ARM_MS };

const resumeIdentity = (threadId: string, runId: string) => `${threadId}:${runId}:`;

/** Whether the user chose the resume `recovery` holds. */
export function explicitLimitResume(
  recovery: OrchestrationV2LimitRecovery,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  if (recovery.explicitResume !== undefined) return recovery.explicitResume;
  // Older servers re-armed a refused resume under their own ID, whoever asked for it. The message
  // that started the refused run still names the request before it.
  let { runId, resetAt, requestId } = recovery;
  for (let refusals = 0; refusals <= REFUSED_CONTINUATION_BACKOFF_MINUTES.length; refusals++) {
    if (explicitlyRequested({ requestId })) return true;
    const run = runs.find((candidate) => candidate.id === runId);
    const sourceRunId = run?.usageLimitContinuationOfRunId;
    if (!run || !sourceRunId || !isRefusedContinuationRetry(run, resetAt)) return false;
    const prefix = LIMIT_RECOVERY_RESUME_ID_PREFIX + resumeIdentity(run.threadId, sourceRunId);
    const request = run.userMessageId.startsWith(prefix)
      ? /^(\d+):(.+)$/.exec(run.userMessageId.slice(prefix.length))
      : null;
    if (!request) return false;
    runId = sourceRunId;
    resetAt = DateTime.formatIso(DateTime.makeUnsafe(Number(request[1])));
    requestId = CommandId.make(request[2]!);
  }
  return false;
}

export function buildLimitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze: boolean,
  allowEarlyRetry: boolean,
): OrchestrationV2Command | null {
  const eligible =
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    Boolean(thread.latestRunId) &&
    Boolean(thread.usageLimitResetAt) &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.pendingRuntimeRequest === null;
  const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
  const failedAtMs = DateTime.toEpochMillis(
    thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
  );
  const recovery = thread.limitRecovery;
  const decision = decideLimitRecovery({
    eligible,
    failedAtMs,
    resetMs,
    nowMs,
    sameRun: recovery?.runId === thread.latestRunId,
    sameReset: recovery?.resetAt === thread.usageLimitResetAt,
    recoveryAutoResume: recovery?.autoResume === true,
    explicitResumeKnown: recovery?.explicitResume !== undefined,
    recoveryMatchesRefusedSource:
      recovery?.runId !== undefined && recovery.runId === thread.refusedContinuationOfRunId,
    refusedContinuationBackoff: thread.refusedContinuationBackoff === true,
    workflowStep: thread.lineage.workflowStep === true,
    autoResumePref: autoResume,
    snoozePref: snooze,
    snoozedUntilMs:
      thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil),
    attempt: parseEarlyAttempt(thread.latestRunMessageId),
    allowEarlyRetry,
  });

  if (decision.action === "skip") return null;
  const latestRunId = thread.latestRunId!;
  const usageLimitResetAt = thread.usageLimitResetAt!;
  const identity = `${resumeIdentity(thread.id, latestRunId)}${resetMs}`;

  if (decision.action === "arm") {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_ID_PREFIX}${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: latestRunId,
        resetAt: usageLimitResetAt,
        autoResume: decision.armAutoResume,
        snooze: decision.armSnooze,
      },
    };
  }

  if (decision.action === "rearm-legacy-workflow") {
    // Older servers armed workflow steps too. Arming again keeps only a resume the user chose.
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`${LIMIT_RECOVERY_ARM_ID_PREFIX}${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: recovery!.runId,
        resetAt: recovery!.resetAt,
        autoResume: decision.armAutoResume,
      },
    };
  }

  const deliveryIdentity = `${identity}:${recovery?.requestId ?? "legacy"}`;
  const idPrefix =
    decision.dispatchKind === "limit-resume"
      ? LIMIT_RECOVERY_RESUME_ID_PREFIX
      : `${decision.dispatchKind}:`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${idPrefix}${deliveryIdentity}`),
    messageId: MessageId.make(`${idPrefix}${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: latestRunId,
    ...(recovery?.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  return buildLimitRecoveryCommand(thread, autoResume, nowMs, snooze, false);
}
