import {
  CommandId,
  MessageId,
  type ProviderThreadId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isDelegatedAppThread,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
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

export const ACCOUNT_SWITCH_RETRY_PREFIX = "account-switch-retry:";
export const MAX_ACCOUNT_SWITCH_RETRIES = 3;
export const MAX_ACCOUNT_SWITCH_AGE_MS = 24 * 60 * 60 * 1_000;
export const ACCOUNT_SWITCH_POLL_INTERVAL_MS = 5_000;
const CANDIDATE_CLOCK_MARGIN_MS = 60_000;

const SKIP = { kind: "skip" } as const;
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const NON_ENDED_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;
const toMs = DateTime.toEpochMillis;

const findLatestExecutedRun = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs
    .filter((r) => r.status !== "queued" && !(r.status === "cancelled" && r.startedAt === null))
    .toSorted((a, b) => (runRanAfter(b, a) ? 1 : runRanAfter(a, b) ? -1 : 0))[0];

/** Candidate query narrowed by 099's usage_limit index and 084's last-executed-run index. */
export const accountSwitchCandidateThreadsQuery = (sql: SqlClient.SqlClient, nowMs: number) => {
  const cutoffIso = DateTime.formatIso(
    DateTime.makeUnsafe(nowMs - MAX_ACCOUNT_SWITCH_AGE_MS - CANDIDATE_CLOCK_MARGIN_MS),
  );
  return sql<{ readonly thread_id: ThreadId }>`
    SELECT t.thread_id
    FROM orchestration_v2_projection_threads t
    CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = (
      SELECT latest.run_id FROM orchestration_v2_projection_runs latest
      WHERE latest.thread_id = t.thread_id
        AND latest.status <> 'queued'
        AND NOT (
          latest.status = 'cancelled'
          AND json_extract(latest.payload_json, '$.startedAt') IS NULL
        )
      ORDER BY (latest.completed_at IS NULL) DESC, latest.completed_at DESC,
        latest.ordinal DESC, latest.run_id DESC
      LIMIT 1
    )
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.thread_id IN (
        SELECT f.thread_id FROM orchestration_v2_projection_turn_items f
        WHERE f.type = 'error' AND f.status = 'failed'
          AND CASE WHEN json_valid(f.payload_json)
            THEN json_extract(f.payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END
      )
      AND r.status = 'failed'
      AND r.provider_instance_id = t.provider_instance_id
      AND json_extract(t.payload_json, '$.modelSelection.instanceId') = r.provider_instance_id
      AND julianday(COALESCE(r.completed_at, r.requested_at)) >= julianday(${cutoffIso})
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
          AND err.run_id = r.run_id
          AND err.type = 'error'
          AND err.status = 'failed'
          AND err.node_id IS json_extract(r.payload_json, '$.rootNodeId')
          AND CASE WHEN json_valid(err.payload_json)
            THEN json_extract(err.payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END
      )
      AND (
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_threads pt
          WHERE pt.thread_id = t.thread_id AND pt.driver = 'antigravity'
        )
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_threads pt
          WHERE pt.provider_thread_id = r.provider_thread_id AND pt.driver = 'antigravity'
        )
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
};

type Projection = ProjectionStore.ProjectionRecords<
  | "runs"
  | "messages"
  | "turnItems"
  | "providerTurns"
  | "runtimeRequests"
  | "attempts"
  | "providerThreads"
>;

export const loadRecoveryProjection = Effect.fn(
  "fork.antigravityAccountSwitchRecovery.loadProjection",
)(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  sqlArg?: SqlClient.SqlClient,
): Effect.fn.Return<Projection, ProjectionStore.ProjectionStoreV2Error> {
  const sql = sqlArg ?? Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const base = yield* store.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
    runStatuses: NON_ENDED_RUN_STATUSES,
    includeLatestExecutedRun: true,
    runtimeRequestStatuses: ["pending"],
  });
  const { thread: t, runs: baseRuns, runtimeRequests } = base;
  const latest = findLatestExecutedRun(baseRuns);
  if (
    t.deletedAt !== null ||
    t.archivedAt !== null ||
    t.settledOverride === "settled" ||
    (t.handoff !== undefined && t.handoff.state !== "failed") ||
    isDelegatedAppThread(t) ||
    t.workflowRun != null ||
    baseRuns.some(
      (r) => !ENDED.has(r.status) && !(r.status === "queued" && r.queueHeld === true),
    ) ||
    runtimeRequests.some((r) => r.status === "pending") ||
    latest === undefined ||
    latest.status !== "failed" ||
    latest.providerInstanceId !== t.providerInstanceId ||
    latest.providerInstanceId !== t.modelSelection.instanceId
  ) {
    return {
      thread: t,
      runs: baseRuns,
      runtimeRequests,
      messages: [],
      turnItems: [],
      providerTurns: [],
      attempts: [],
      providerThreads: [],
    };
  }

  const needsRetryHistory = latest.userMessageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX);
  const needsProviderTurns =
    latest.restartContinuationOfRunId !== undefined && latest.activeAttemptId !== null;
  const turnItemTypes =
    latest.freshContext === true
      ? (["error", "user_message", "run_interrupt_request"] as const)
      : (["error", "run_interrupt_request"] as const);

  const loadScheduledFreshPromptFallback = (turnItems: Projection["turnItems"]) =>
    latest.freshContext === true &&
    !turnItems.some(
      (i) =>
        i.type === "user_message" &&
        (i.inputIntent === "turn_start" || i.inputIntent === "queued_turn"),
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
    const mapSqlError = (cause: unknown) =>
      new ProjectionStore.ProjectionStoreReadError({ threadId, cause });
    const [recentExecutedRows, attemptRows] = yield* Effect.all([
      needsRetryHistory
        ? sql<{ readonly run_id: RunId }>`
            SELECT run_id FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status <> 'queued'
              AND NOT (
                status = 'cancelled'
                AND json_extract(payload_json, '$.startedAt') IS NULL
              )
            ORDER BY (completed_at IS NULL) DESC, completed_at DESC,
              ordinal DESC, run_id DESC
            LIMIT ${MAX_ACCOUNT_SWITCH_RETRIES + 1}
          `
        : Effect.succeed([] as ReadonlyArray<{ readonly run_id: RunId }>),
      sql<{
        readonly attempt_id: RunAttemptId;
        readonly provider_thread_id: ProviderThreadId;
      }>`
        SELECT attempt_id, provider_thread_id
        FROM orchestration_v2_projection_run_attempts
        WHERE thread_id = ${threadId} AND run_id = ${latest.id}
        ORDER BY attempt_ordinal DESC
        LIMIT 1
      `,
    ]).pipe(Effect.mapError(mapSqlError));

    const knownRunIds = new Set(baseRuns.map((r) => r.id));
    const extraRunIds = recentExecutedRows
      .map((row) => row.run_id)
      .filter((id) => !knownRunIds.has(id));
    const latestAttempt = attemptRows[0];
    const targetPtId = latestAttempt?.provider_thread_id ?? latest.providerThreadId;
    const queryFallbackRootPtIds = () =>
      sql<{ readonly provider_thread_id: ProviderThreadId }>`
        SELECT provider_thread_id
        FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${threadId}
          AND owner_node_id IS NULL
          AND provider_instance_id = ${latest.providerInstanceId}
        ORDER BY updated_at DESC, provider_thread_id DESC
        LIMIT 4
      `.pipe(Effect.mapError(mapSqlError));

    const initialPtIds =
      targetPtId !== null
        ? [targetPtId]
        : (yield* queryFallbackRootPtIds()).map((row) => row.provider_thread_id);

    const details = yield* store.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems", "providerTurns", "attempts", "providerThreads"],
      {
        runIds: extraRunIds,
        messageIds: [latest.userMessageId],
        turnItemRunId: latest.id,
        turnItemTypes,
        providerTurnAttemptIds: needsProviderTurns ? [latest.activeAttemptId!] : [],
        attemptIds: latestAttempt !== undefined ? [latestAttempt.attempt_id] : [],
        providerThreadIds: initialPtIds,
      },
    );

    let providerThreads = details.providerThreads;
    if (targetPtId !== null && providerThreads.length === 0) {
      const fallbackIds = (yield* queryFallbackRootPtIds()).map((row) => row.provider_thread_id);
      if (fallbackIds.length > 0) {
        providerThreads = (yield* store.getThreadRecords(threadId, ["providerThreads"], {
          providerThreadIds: fallbackIds,
        })).providerThreads;
      }
    }

    const turnItems = yield* loadScheduledFreshPromptFallback(details.turnItems);
    return {
      thread: t,
      runs: extraRunIds.length > 0 ? [...baseRuns, ...details.runs] : baseRuns,
      runtimeRequests,
      messages: details.messages,
      turnItems,
      providerTurns: details.providerTurns,
      attempts: details.attempts,
      providerThreads,
    };
  }

  const details = yield* store.getThreadRecords(
    threadId,
    needsRetryHistory
      ? ["runs", "messages", "turnItems", "providerTurns", "attempts"]
      : ["messages", "turnItems", "providerTurns", "attempts"],
    {
      messageIds: [latest.userMessageId],
      turnItemRunId: latest.id,
      turnItemTypes,
      providerTurnAttemptIds: needsProviderTurns ? [latest.activeAttemptId!] : [],
    },
  );
  const attempt = details.attempts
    .filter((a) => a.runId === latest.id)
    .toSorted((a, b) => b.attemptOrdinal - a.attemptOrdinal)[0];
  const targetPtId = attempt?.providerThreadId ?? latest.providerThreadId;
  let providerThreads =
    targetPtId !== null
      ? (yield* store.getThreadRecords(threadId, ["providerThreads"], {
          providerThreadIds: [targetPtId],
        })).providerThreads
      : [];
  if (providerThreads.length === 0) {
    providerThreads = (yield* store.getThreadRecords(threadId, ["providerThreads"]))
      .providerThreads;
  }
  const turnItems = yield* loadScheduledFreshPromptFallback(details.turnItems);
  return {
    thread: t,
    runs: "runs" in details ? details.runs : baseRuns,
    runtimeRequests,
    messages: details.messages,
    turnItems,
    providerTurns: details.providerTurns,
    attempts: details.attempts,
    providerThreads,
  };
});

export function antigravityAccountSwitchRecoveryDecision(p: Projection, nowMs: number) {
  const { thread: t, runs, turnItems: items, messages, attempts, providerThreads: pts } = p;
  if (
    t.deletedAt !== null ||
    t.archivedAt !== null ||
    t.settledOverride === "settled" ||
    (t.handoff !== undefined && t.handoff.state !== "failed") ||
    isDelegatedAppThread(t) ||
    t.workflowRun != null ||
    runs.some((r) => !ENDED.has(r.status) && !(r.status === "queued" && r.queueHeld === true)) ||
    p.runtimeRequests.some((r) => r.status === "pending")
  )
    return SKIP;
  const executed = runs
    .filter((r) => r.status !== "queued" && !(r.status === "cancelled" && r.startedAt === null))
    .toSorted((a, b) => (runRanAfter(b, a) ? 1 : runRanAfter(a, b) ? -1 : 0));
  const latest = executed[0];
  if (
    latest === undefined ||
    latest.status !== "failed" ||
    continuationFailedBeforePrompt(latest, p.providerTurns) ||
    latest.providerInstanceId !== t.providerInstanceId ||
    latest.providerInstanceId !== t.modelSelection.instanceId ||
    items.some(
      (i) =>
        i.runId === latest.id && i.type === "run_interrupt_request" && i.status !== "cancelled",
    ) ||
    messages.some((m) => m.id === latest.userMessageId && idleCompactionOf(m) !== undefined) ||
    isScheduledFreshRun(latest, items) ||
    latestRootProviderFailure(latest, items)?.class !== "usage_limit"
  )
    return SKIP;
  const failedAtMs = toMs(latest.completedAt ?? latest.requestedAt);
  if (!Number.isFinite(failedAtMs) || nowMs - failedAtMs > MAX_ACCOUNT_SWITCH_AGE_MS) return SKIP;
  const nonRetry = executed.findIndex(
    (r) => !r.userMessageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX),
  );
  if ((nonRetry === -1 ? executed.length : nonRetry) >= MAX_ACCOUNT_SWITCH_RETRIES) return SKIP;
  const attempt = attempts
    .filter((a) => a.runId === latest.id)
    .toSorted((a, b) => b.attemptOrdinal - a.attemptOrdinal)[0];
  const pt =
    pts.find((x) => x.id === (attempt?.providerThreadId ?? latest.providerThreadId)) ??
    pts
      .filter((x) => x.providerInstanceId === latest.providerInstanceId && x.ownerNodeId === null)
      .toSorted((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt) || b.id.localeCompare(a.id))[0];
  if (pt?.driver !== "antigravity") return SKIP;
  const snoozedMs = t.snoozedUntil ? toMs(t.snoozedUntil) : 0;
  if (Number.isFinite(snoozedMs) && snoozedMs > nowMs)
    return { kind: "wait" as const, dueAtMs: snoozedMs };
  return {
    kind: "eligible" as const,
    runId: latest.id,
    messageId: MessageId.make(`${ACCOUNT_SWITCH_RETRY_PREFIX}${t.id}:${latest.id}`),
    providerSessionId: pt.providerSessionId,
    nativeThreadId: attempt?.nativeThreadId ?? pt.nativeThreadRef?.nativeId ?? null,
    ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
  };
}

type Eligible = Extract<
  ReturnType<typeof antigravityAccountSwitchRecoveryDecision>,
  { readonly kind: "eligible" }
>;

export const buildAccountSwitchRetryCommand = (i: {
  readonly threadId: ThreadId;
  readonly decision: Eligible;
  readonly commandId: CommandId;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: i.commandId,
  messageId: i.decision.messageId,
  threadId: i.threadId,
  text: "Continue where you left off.",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "server",
  ...(i.decision.outputSchema === undefined ? {} : { outputSchema: i.decision.outputSchema }),
});

export const isStaleAccountSwitchRetryUnderLock = (
  command: OrchestrationV2ServerCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) =>
  command.type === "message.dispatch" &&
  command.creationSource === "server" &&
  command.messageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX)
    ? Effect.gen(function* () {
        if ((yield* deps.projectionStore.findThread(command.threadId)) === null) return true;
        const proj = yield* loadRecoveryProjection(deps.projectionStore, command.threadId);
        const s = yield* deps.serverSettings.getSettings.pipe(Effect.orDie);
        const { projectId, modelSelection: ms } = proj.thread;
        if (!resolveProjectProviderInstanceEnabled(s, projectId, ms.instanceId)) return true;
        const d = antigravityAccountSwitchRecoveryDecision(proj, toMs(yield* DateTime.now));
        return d.kind !== "eligible" || d.messageId !== command.messageId;
      }).pipe(Effect.withSpan("fork.antigravityAccountSwitchRecovery.isStaleUnderLock"))
    : Effect.succeed(false);
