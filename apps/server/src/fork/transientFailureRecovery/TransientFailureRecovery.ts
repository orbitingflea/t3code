import {
  type CommandId,
  MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isDelegatedAppThread,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { isScheduledFreshRun } from "../../orchestration-v2/contextBoundary.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { continuationFailedBeforePrompt } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ServerSettings from "../../serverSettings.ts";

export const TRANSIENT_RETRY_PREFIX = "transient-retry:";
const RETRY_BACKOFF_MS = [10_000, 30_000] as const;
/** Older failures stay failed, so a restart never retries historical threads. */
export const MAX_FAILURE_AGE_MS = 5 * 60 * 1_000;
/**
 * Snoozes ending within this margin of the max-age cutoff are skipped up front so a scheduled
 * wake always has at least 30s (six 5s Scheduler ticks) of runway before expiry.
 */
export const SNOOZE_WAKE_MARGIN_MS = 30_000;

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

type TransientFailureRecoveryProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "turnItems" | "providerTurns" | "runtimeRequests"
>;

type TransientFailureRecoveryDecision =
  | { readonly kind: "skip" }
  | { readonly kind: "wait"; readonly dueAtMs: number }
  | {
      readonly kind: "dispatch";
      readonly messageId: MessageId;
      readonly outputSchema?: OrchestrationV2Run["outputSchema"];
    };

const SKIP = { kind: "skip" } as const;
const ENDED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const NON_ENDED_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

const findLatestExecutedRun = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs
    .filter(
      (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
    )
    .toSorted((left, right) =>
      runRanAfter(right, left) ? 1 : runRanAfter(left, right) ? -1 : 0,
    )[0];

/** Candidate query driven by fork_transient_failure_runs_idx and narrowed to currently failed threads. */
export const transientFailureCandidateThreadsQuery = (
  sql: SqlClient.SqlClient,
  cutoffIso: string,
) =>
  sql<{ readonly thread_id: ThreadId }>`
    SELECT run.thread_id
    FROM orchestration_v2_projection_runs run
    CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = run.thread_id
    CROSS JOIN orchestration_v2_projection_runs latest ON latest.run_id = (
      SELECT r.run_id FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = t.thread_id
        AND r.status <> 'queued'
        AND NOT (
          r.status = 'cancelled'
          AND json_extract(r.payload_json, '$.startedAt') IS NULL
        )
      ORDER BY (r.completed_at IS NULL) DESC, r.completed_at DESC,
        r.ordinal DESC, r.run_id DESC
      LIMIT 1
    )
    WHERE run.status = 'failed'
      AND run.completed_at >= ${cutoffIso}
      AND t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND latest.status = 'failed'
      AND latest.provider_instance_id = t.provider_instance_id
      AND json_extract(t.payload_json, '$.modelSelection.instanceId') = latest.provider_instance_id
      AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
      AND (
        json_extract(t.payload_json, '$.handoff.state') IS NULL
        OR json_extract(t.payload_json, '$.handoff.state') = 'failed'
      )
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
      AND json_extract(t.payload_json, '$.workflowRun') IS NULL
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items err
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE err.thread_id = t.thread_id
          AND err.run_id = latest.run_id
          AND err.type = 'error'
          AND err.status = 'failed'
          AND err.node_id IS json_extract(latest.payload_json, '$.rootNodeId')
          AND CASE WHEN json_valid(err.payload_json) THEN
            json_extract(err.payload_json, '$.failure.class') IN ('provider_error', 'transport_error')
            AND json_extract(err.payload_json, '$.failure.retryable') = 1
          ELSE 0 END
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs active
        WHERE active.thread_id = t.thread_id
          AND active.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
          AND (active.status <> 'queued' OR json_extract(active.payload_json, '$.queueHeld') IS NOT 1)
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests req
        WHERE req.thread_id = t.thread_id
          AND req.status = 'pending'
      )
  `;

export const loadTransientRecoveryProjection = Effect.fn(
  "fork.transientFailureRecovery.loadProjection",
)(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  sqlArg?: SqlClient.SqlClient,
): Effect.fn.Return<TransientFailureRecoveryProjection, ProjectionStore.ProjectionStoreV2Error> {
  const sql = sqlArg ?? Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const base = yield* store.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
    runStatuses: NON_ENDED_RUN_STATUSES,
    includeLatestExecutedRun: true,
    runtimeRequestStatuses: ["pending"],
  });
  const { thread, runs: baseRuns, runtimeRequests } = base;
  const latest = findLatestExecutedRun(baseRuns);
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.handoff !== undefined && thread.handoff.state !== "failed") ||
    isDelegatedAppThread(thread) ||
    thread.workflowRun != null ||
    baseRuns.some(
      (run) =>
        !ENDED_RUN_STATUSES.has(run.status) && !(run.status === "queued" && run.queueHeld === true),
    ) ||
    runtimeRequests.some((request) => request.status === "pending") ||
    latest === undefined ||
    latest.status !== "failed" ||
    latest.providerInstanceId !== thread.providerInstanceId ||
    latest.providerInstanceId !== thread.modelSelection.instanceId
  ) {
    return {
      thread,
      runs: baseRuns,
      runtimeRequests,
      messages: [],
      turnItems: [],
      providerTurns: [],
    };
  }

  const needsRetryHistory = latest.userMessageId.startsWith(TRANSIENT_RETRY_PREFIX);
  const needsProviderTurns =
    latest.restartContinuationOfRunId !== undefined && latest.activeAttemptId !== null;
  const turnItemTypes =
    latest.freshContext === true
      ? (["error", "user_message", "run_interrupt_request"] as const)
      : (["error", "run_interrupt_request"] as const);

  const loadScheduledFreshPromptFallback = (
    turnItems: TransientFailureRecoveryProjection["turnItems"],
  ) =>
    latest.freshContext === true &&
    !turnItems.some(
      (item) =>
        item.type === "user_message" &&
        (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
    )
      ? store
          .getThreadRecords(threadId, ["turnItems"], {
            firstUserMessageItemForMessageId: latest.userMessageId,
          })
          .pipe(
            Effect.map((fallback) =>
              fallback.turnItems.length > 0 ? [...turnItems, ...fallback.turnItems] : turnItems,
            ),
          )
      : Effect.succeed(turnItems);

  if (sql !== undefined) {
    const extraRunIds = needsRetryHistory
      ? (yield* sql<{ readonly run_id: RunId }>`
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND status <> 'queued'
            AND NOT (
              status = 'cancelled'
              AND json_extract(payload_json, '$.startedAt') IS NULL
            )
          ORDER BY (completed_at IS NULL) DESC, completed_at DESC,
            ordinal DESC, run_id DESC
          LIMIT ${RETRY_BACKOFF_MS.length + 1}
        `.pipe(
          Effect.mapError(
            (cause) => new ProjectionStore.ProjectionStoreReadError({ threadId, cause }),
          ),
        ))
          .map((row) => row.run_id)
          .filter((id) => !baseRuns.some((run) => run.id === id))
      : [];

    const details = yield* store.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems", "providerTurns"],
      {
        runIds: extraRunIds,
        messageIds: [latest.userMessageId],
        turnItemRunId: latest.id,
        turnItemTypes,
        providerTurnAttemptIds: needsProviderTurns ? [latest.activeAttemptId!] : [],
      },
    );
    const turnItems = yield* loadScheduledFreshPromptFallback(details.turnItems);
    return {
      thread,
      runs: extraRunIds.length > 0 ? [...baseRuns, ...details.runs] : baseRuns,
      runtimeRequests,
      messages: details.messages,
      turnItems,
      providerTurns: details.providerTurns,
    };
  }

  const details = yield* store.getThreadRecords(
    threadId,
    needsRetryHistory
      ? ["runs", "messages", "turnItems", "providerTurns"]
      : ["messages", "turnItems", "providerTurns"],
    {
      messageIds: [latest.userMessageId],
      turnItemRunId: latest.id,
      turnItemTypes,
      providerTurnAttemptIds: needsProviderTurns ? [latest.activeAttemptId!] : [],
    },
  );
  const turnItems = yield* loadScheduledFreshPromptFallback(details.turnItems);
  return {
    thread,
    runs: "runs" in details ? details.runs : baseRuns,
    runtimeRequests,
    messages: details.messages,
    turnItems,
    providerTurns: details.providerTurns,
  };
});

/**
 * Retries a thread whose latest run failed with a retryable provider or transport error, after
 * each backoff in turn; usage limits belong to `UsageLimitRecoveryWorker`. Delegated and workflow
 * threads report their failure to the thread that started them, so they are not retried.
 */
export function transientFailureRecoveryDecision(
  projection: TransientFailureRecoveryProjection,
  nowMs: number,
): TransientFailureRecoveryDecision {
  const { thread, runs } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.handoff !== undefined && thread.handoff.state !== "failed") ||
    isDelegatedAppThread(thread) ||
    thread.workflowRun != null ||
    // A failed provider holds the queue; held runs wait for a person, so they do not block a retry.
    runs.some(
      (run) =>
        !ENDED_RUN_STATUSES.has(run.status) && !(run.status === "queued" && run.queueHeld === true),
    ) ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return SKIP;

  const executed = runs
    .filter(
      (run) => run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null),
    )
    .toSorted((left, right) => (runRanAfter(right, left) ? 1 : runRanAfter(left, right) ? -1 : 0));
  const latest = executed[0] ?? null;
  if (
    latest === null ||
    latest.status !== "failed" ||
    // Upstream restart continuation retries only continuations that failed before prompt delivery.
    continuationFailedBeforePrompt(latest, projection.providerTurns) ||
    // A provider switch since the failure is the user's next step, not a retry's.
    latest.providerInstanceId !== thread.providerInstanceId ||
    latest.providerInstanceId !== thread.modelSelection.instanceId ||
    projection.turnItems.some(
      (item) =>
        item.runId === latest.id &&
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled",
    ) ||
    projection.messages.some(
      (message) => message.id === latest.userMessageId && idleCompactionOf(message) !== undefined,
    ) ||
    // A scheduled fresh session runs on its own provider thread, which a plain message misses.
    isScheduledFreshRun(latest, projection.turnItems)
  )
    return SKIP;

  const failure = latestRootProviderFailure(latest, projection.turnItems);
  if (
    (failure?.class !== "provider_error" && failure?.class !== "transport_error") ||
    failure.retryable !== true
  )
    return SKIP;

  const failedAtMs = DateTime.toEpochMillis(latest.completedAt ?? latest.requestedAt);
  const maxAgeDeadlineMs = failedAtMs + MAX_FAILURE_AGE_MS;
  // A failure stamped in the future waits until failedAtMs + backoffMs.
  if (!Number.isFinite(failedAtMs) || nowMs > maxAgeDeadlineMs) return SKIP;

  let retries = 0;
  for (const run of executed) {
    if (!run.userMessageId.startsWith(TRANSIENT_RETRY_PREFIX)) break;
    retries++;
  }
  const backoffMs = RETRY_BACKOFF_MS[retries];
  if (backoffMs === undefined) return SKIP;

  const dueAtMs = failedAtMs + backoffMs;
  const snoozedUntilMs =
    thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
  if (snoozedUntilMs !== null && Number.isFinite(snoozedUntilMs) && snoozedUntilMs > nowMs) {
    return snoozedUntilMs + SNOOZE_WAKE_MARGIN_MS > maxAgeDeadlineMs
      ? SKIP
      : { kind: "wait", dueAtMs: Math.max(snoozedUntilMs, dueAtMs) };
  }
  if (nowMs < dueAtMs) return { kind: "wait", dueAtMs };

  return {
    kind: "dispatch",
    messageId: MessageId.make(`${TRANSIENT_RETRY_PREFIX}${thread.id}:${latest.id}`),
    ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
  };
}

export function buildTransientRetryCommand(input: {
  readonly threadId: ThreadId;
  readonly decision: Extract<TransientFailureRecoveryDecision, { readonly kind: "dispatch" }>;
  readonly commandId: CommandId;
}): MessageDispatch {
  return {
    type: "message.dispatch",
    commandId: input.commandId,
    messageId: input.decision.messageId,
    threadId: input.threadId,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
    ...(input.decision.outputSchema === undefined
      ? {}
      : { outputSchema: input.decision.outputSchema }),
  };
}

const isTransientRetry = (command: MessageDispatch) =>
  command.creationSource === "server" && command.messageId.startsWith(TRANSIENT_RETRY_PREFIX);

const checkStaleTransientRetryUnderLock = Effect.fn(
  "fork.transientFailureRecovery.isStaleUnderLock",
)(function* (
  command: MessageDispatch,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) {
  const existing = yield* deps.projectionStore.findThread(command.threadId);
  if (existing === null) return true;
  const projection = yield* loadTransientRecoveryProjection(deps.projectionStore, command.threadId);
  const settings = yield* deps.serverSettings.getSettings.pipe(Effect.orDie);
  if (
    !resolveProjectProviderInstanceEnabled(
      settings,
      projection.thread.projectId,
      projection.thread.modelSelection.instanceId,
    )
  ) {
    return true;
  }
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const decision = transientFailureRecoveryDecision(projection, nowMs);
  return decision.kind !== "dispatch" || decision.messageId !== command.messageId;
});

/**
 * Re-checks transient retry eligibility under the thread lock before queue reconciliation or
 * dispatch. Returns `true` when stale so the orchestrator exits with zero writes and zero receipt.
 */
export const isStaleTransientRetryUnderLock = (
  command: OrchestrationV2ServerCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) =>
  command.type === "message.dispatch" && isTransientRetry(command)
    ? checkStaleTransientRetryUnderLock(command, deps)
    : Effect.succeed(false);
