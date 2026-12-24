<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
import { isListedThreadLineage, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import {
  DEFAULT_IDLE_COMPACTION_POLICY,
  idleCompactionStart,
  idleCompactionWaitsForBackgroundWork,
  type IdleCompactionPolicy,
} from "../fork/idleCompaction/idleCompactionLevels.ts";

=======
import {
  isListedThreadLineage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { runOutcome } from "./RestartBackgroundNote.ts";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
>>>>>>> 6994b011d2
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
const CLAUDE_SESSION_CRON_TASK_PREFIX = "claude-session-cron:";

// ScheduleWakeup and session crons live only in the Claude process without
// blocking process replacement. An owed subagent wake is a background_task too; owed command
// and monitor wakes keep their kind, so IdleCompactionService asks the live session.
function blocksIdleCompaction(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "kind">,
): boolean {
  return (
    task.kind === "background_task" ||
    (task.kind === "command" && task.taskId.startsWith(CLAUDE_SESSION_CRON_TASK_PREFIX))
  );
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * When an idle Claude thread should compact, or null when it should not. `endMs` is when the
 * prompt cache of Claude's last request expires (1h on subscriptions, 5m on API keys), NaN when
 * unknown; compacting after that pays a full uncached read. `level` names the level that starts
 * first. The idle level runs alone, even past `endMs`, when the cache level does not apply.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  policy: IdleCompactionPolicy = DEFAULT_IDLE_COMPACTION_POLICY,
  lastUserInputMs: number | null = null,
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
  readonly level: NonNullable<ReturnType<typeof idleCompactionStart>>["level"];
=======
  readonly hasNativeBackgroundWork: boolean;
>>>>>>> 6994b011d2
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  // A completed run that lost awaited background work waits for its restart-continuation note.
  if (latestRun === null || runOutcome(latestRun) !== "completed" || latestRun.completedAt === null)
    return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  // Delegated children report later as their own message, so they never count as native work.
  const pendingNativeBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId: thread.activeProviderThreadId,
  });
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).some(() => idleCompactionWaitsForBackgroundWork(policy))
=======
    pendingNativeBackgroundWork.some(blocksIdleCompaction)
>>>>>>> 6994b011d2
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this session.
  if (
    providerThread?.driver !== policy.driver ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;
  const usages =
    policy.driver === "claudeAgent"
      ? providerTurns
          .filter(
            (turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined,
          )
          .map((turn) => turn.tokenUsage!)
          .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      : [];
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  // Only the cache level is skipped. The idle level can still run.
  const expiresAt = usages[0]?.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
  const start = idleCompactionStart(policy, {
    nowMs,
    usedTokens: usages[0]?.usedTokens ?? 0,
    contextUsedTokens: providerThread.contextUsage?.usedTokens ?? 0,
    lastUserInputMs,
    beforeCacheExpiresMs: !Number.isFinite(endMs) || nowMs >= endMs ? null : endMs - LEAD_MS,
  });
  return start === null ? null : { runId: latestRun.id, ...start, endMs };
=======
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    startMs: endMs - LEAD_MS,
    endMs,
    hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
  };
>>>>>>> 6994b011d2
}
