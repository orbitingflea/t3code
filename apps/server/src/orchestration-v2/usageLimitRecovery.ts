import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2LimitRecovery,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { usageReports } from "@t3tools/provider-core/server/usageLimits";
import {
  decideLimitRecovery,
  type EarlyAttempt,
  MAX_OVERDUE_ARM_MS,
  parseEarlyAttempt,
} from "@t3tools/limit-recovery";
import {
  isRefusedContinuationRetry,
  REFUSED_CONTINUATION_BACKOFF_MINUTES,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import {
  explicitlyRequested,
  LIMIT_RECOVERY_ARM_ID_PREFIX,
  LIMIT_RECOVERY_RESUME_ID_PREFIX,
} from "./LimitRecoveryRequest.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export { MAX_OVERDUE_ARM_MS };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
// Claude's usage endpoint can take up to two minutes to show the limit that stopped a run.
const FIRST_REREAD_MS = 2 * MINUTE_MS;

/** The last successful full reading, without the streamed updates merged over it. */
const fullReading = (provider: ServerProvider) => {
  const probe = usageReports(provider).find((report) => !report.partial)?.usageLimits;
  return probe?.unavailable ? undefined : probe;
};

/**
 * Follows provider readings in memory for used-up windows that clear before their reset, so only
 * such a refill makes recovery look at threads still waiting for one.
 */
export const makeRefillTracker = () => {
  const instances = new Map<
    ServerProvider["instanceId"],
    {
      provider: ServerProvider;
      /** A streamed update shows a refill that the last full reading does not. */
      unconfirmed: boolean;
      /** The full reading in place when each used-up window was last seen so. */
      readonly staleProbes: Map<string, ServerProviderUsageLimits["windows"] | undefined>;
      /** Last seen at the limit. One a later reading omits stays here: it has not cleared. */
      readonly usedUp: Map<string, ServerProviderUsageWindow>;
      readonly refilled: Map<
        string,
        { readonly window: ServerProviderUsageWindow; readonly atMs: number }
      >;
    }
  >();
  return {
    /** Records the readings; true when a used-up window cleared early or may have. */
    observe: (providers: ReadonlyArray<ServerProvider>, nowMs: number) => {
      let cleared = false;
      const current = new Set(providers.map((provider) => provider.instanceId));
      for (const id of instances.keys()) if (!current.has(id)) instances.delete(id);
      const pastReset = (window: ServerProviderUsageWindow) =>
        window.resetsAt !== undefined && Date.parse(window.resetsAt) <= nowMs;
      for (const provider of providers) {
        const seen = instances.get(provider.instanceId) ?? {
          provider,
          unconfirmed: false,
          staleProbes: new Map(),
          usedUp: new Map(),
          refilled: new Map(),
        };
        instances.set(provider.instanceId, seen);
        seen.provider = provider;
        for (const [id, window] of seen.usedUp) if (pastReset(window)) seen.usedUp.delete(id);
        for (const [id, { window }] of seen.refilled)
          if (pastReset(window)) seen.refilled.delete(id);
        const probe = fullReading(provider);
        let unconfirmed = false;
        for (const window of provider.usageLimits?.windows ?? []) {
          if (window.usedPercent >= 100) {
            if (!pastReset(window)) {
              seen.usedUp.set(window.id, window);
              seen.staleProbes.set(window.id, probe?.windows);
            }
            seen.refilled.delete(window.id);
            continue;
          }
          const before = seen.usedUp.get(window.id);
          // Well below its limit: readings lag, and a refused try would start the next one.
          if (before === undefined || window.usedPercent >= 80) continue;
          // Only a full reading lifts a delegate's quota hold, so an early resume waits for one.
          const confirmed = probe?.windows.find(({ id }) => id === window.id);
          if (
            confirmed === undefined ||
            confirmed.usedPercent >= 80 ||
            probe?.windows === seen.staleProbes.get(window.id)
          ) {
            unconfirmed = true;
            continue;
          }
          seen.usedUp.delete(window.id);
          seen.refilled.set(window.id, { window: before, atMs: nowMs });
          cleared = true;
        }
        cleared ||= unconfirmed && !seen.unconfirmed;
        seen.unconfirmed = unconfirmed;
      }
      return cleared;
    },
    /** When to read the instance's usage again for threads waiting since `sinceMs`. */
    rereadAt: (
      instanceId: ServerProvider["instanceId"],
      sinceMs: number,
      attemptedAtMs: number,
      minIntervalMs: number,
      nowMs: number,
    ) => {
      const seen = instances.get(instanceId);
      const limits = seen?.provider.usageLimits;
      if (
        seen === undefined ||
        !seen.provider.enabled ||
        limits === undefined ||
        limits.needsUsageAccess ||
        limits.unavailable?.reason === "unsupported"
      )
        return Infinity;
      const probe = fullReading(seen.provider);
      const probedAtMs = probe === undefined ? -Infinity : Date.parse(probe.checkedAt);
      const readAtMs = Math.max(probedAtMs, attemptedAtMs);
      const waitedMs = nowMs - sinceMs;
      // Most limits are lifted soon after they hit. Slower reads later spare rate-limited endpoints.
      const intervalMs = Math.max(minIntervalMs, (waitedMs < HOUR_MS ? 5 : 15) * MINUTE_MS);
      if (minIntervalMs <= 0) return Infinity;
      if (seen.unconfirmed)
        return minIntervalMs > 5 * MINUTE_MS || attemptedAtMs > probedAtMs
          ? readAtMs + intervalMs
          : Math.max(probedAtMs + MINUTE_MS, attemptedAtMs + FIRST_REREAD_MS);
      const firstAtMs = sinceMs + FIRST_REREAD_MS;
      if (readAtMs < firstAtMs)
        return Math.max(
          firstAtMs,
          readAtMs + (minIntervalMs > 5 * MINUTE_MS ? minIntervalMs : MINUTE_MS),
        );
      // Without a used-up window there is no refill to see. Failed reads get a few more tries.
      if (seen.usedUp.size === 0 && (probedAtMs >= firstAtMs || waitedMs > HOUR_MS))
        return Infinity;
      return readAtMs + intervalMs;
    },
    /** Whether a refill since the thread's run ended lifted the last limit on its model. */
    hasRefilled: (thread: ProjectionStore.LimitRecoveryRow, nowMs: number) => {
      const seen = instances.get(thread.providerInstanceId);
      const usageLimits = seen?.provider.usageLimits;
      const endedAt = thread.latestRunCompletedAt;
      if (seen === undefined || usageLimits === undefined || endedAt == null) return false;
      const windows = new Map(usageLimits.windows.map((window) => [window.id, window]));
      const limited = () =>
        exhaustedUsageWindow(
          { ...seen.provider, usageLimits: { ...usageLimits, windows: [...windows.values()] } },
          nowMs,
          thread.latestRunModel,
        ) !== undefined;
      for (const [id, window] of seen.usedUp) windows.set(id, window);
      if (limited()) return false;
      for (const [id, { window, atMs }] of seen.refilled)
        if (atMs > DateTime.toEpochMillis(endedAt)) windows.set(id, window);
      return limited();
    },
  };
};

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

/** Maps a limited candidate onto its prior early-retry stage without restarting after a refused refill retry. */
export function limitRecoveryEarlyAttempt(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "latestRunMessageId" | "refusedContinuationOfRunId"
  >,
): EarlyAttempt {
  if (
    thread.refusedContinuationOfRunId !== undefined &&
    thread.latestRunMessageId?.startsWith(LIMIT_RECOVERY_RESUME_ID_PREFIX) &&
    thread.latestRunMessageId.endsWith(":early")
  ) {
    return "exhausted";
  }
  return parseEarlyAttempt(thread.latestRunMessageId);
}

export function buildLimitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze: boolean,
  allowEarlyRetry: boolean,
  refilled = false,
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
  const sameRun = recovery?.runId === thread.latestRunId;
  const sameReset = recovery?.resetAt === thread.usageLimitResetAt;
  const rawSnoozedUntilMs =
    thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  const bypassWaitOnRefill =
    refilled &&
    sameRun &&
    sameReset &&
    thread.lineage.workflowStep !== true &&
    (recovery?.snooze === true || rawSnoozedUntilMs === null || rawSnoozedUntilMs <= nowMs);
  const decision = decideLimitRecovery({
    eligible,
    failedAtMs,
    resetMs,
    nowMs: bypassWaitOnRefill && Number.isFinite(resetMs) ? Math.max(nowMs, resetMs) : nowMs,
    sameRun,
    sameReset,
    recoveryAutoResume: recovery?.autoResume === true,
    explicitResumeKnown: recovery?.explicitResume !== undefined,
    recoveryMatchesRefusedSource:
      recovery?.runId !== undefined && recovery.runId === thread.refusedContinuationOfRunId,
    refusedContinuationBackoff: thread.refusedContinuationBackoff === true,
    workflowStep: thread.lineage.workflowStep === true,
    autoResumePref: autoResume,
    snoozePref: snooze,
    snoozedUntilMs: bypassWaitOnRefill ? null : rawSnoozedUntilMs,
    attempt: limitRecoveryEarlyAttempt(thread),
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

  // Its own id on a refill-driven early send, so a refusal leaves the reset send deliverable.
  const earlyRefillSuffix = refilled && resetMs > nowMs ? ":early" : "";
  const deliveryIdentity = `${identity}:${recovery?.requestId ?? "legacy"}${earlyRefillSuffix}`;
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
  refilled = false,
): OrchestrationV2Command | null {
  return buildLimitRecoveryCommand(thread, autoResume, nowMs, snooze, false, refilled);
}
