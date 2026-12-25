import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isOrchestrationV2TerminalRunStatus,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export const RECOVERY_CLOCK_MARGIN_MS = 60_000;

const EMPTY_DETAIL: Pick<
  OrchestrationV2ThreadProjection,
  "messages" | "turnItems" | "providerTurns" | "attempts" | "providerThreads"
> = { messages: [], turnItems: [], providerTurns: [], attempts: [], providerThreads: [] };

export const affectsRecovery = (e: OrchestrationV2DomainEvent) =>
  e.type.startsWith("thread.") ||
  e.type === "run.updated" ||
  e.type === "runtime-request.updated" ||
  (e.type === "turn-item.updated" && e.payload.type === "error");

const hasBlockingRecoveryState = (
  p: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
): boolean =>
  p.thread.deletedAt !== null ||
  p.thread.archivedAt !== null ||
  p.thread.settledOverride === "settled" ||
  (p.thread.handoff !== undefined && p.thread.handoff.state !== "failed") ||
  isDelegatedAppThread(p.thread) ||
  p.thread.workflowRun != null ||
  p.runs.some(
    (r) => !isOrchestrationV2TerminalRunStatus(r.status) && !(r.status === "queued" && r.queueHeld),
  ) ||
  p.runtimeRequests.some((r) => r.status === "pending");

const latestExecutedRunIdsSql = (
  sql: SqlClient.SqlClient,
  threadExpr: Statement.Fragment,
  limit: number,
) => sql`
  SELECT latest.run_id FROM orchestration_v2_projection_runs latest
  WHERE latest.thread_id = ${threadExpr} AND latest.status <> 'queued'
    AND NOT (latest.status = 'cancelled' AND json_extract(latest.payload_json, '$.startedAt') IS NULL)
  ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC, latest.ordinal DESC, latest.run_id DESC
  LIMIT ${limit}`;

/** Candidate threads whose latest executed run failed within `cutoffIso` and matches `failureWhere`. */
export const recoveryCandidateQuery = (
  sql: SqlClient.SqlClient,
  input: {
    readonly seed: Statement.Fragment;
    readonly cutoffIso: string;
    readonly failureWhere: Statement.Fragment;
    readonly extraWhere?: Statement.Fragment;
  },
) => sql<{ readonly thread_id: ThreadId }>`
  SELECT t.thread_id FROM orchestration_v2_projection_threads t
  INNER JOIN orchestration_v2_projection_runs r
    ON r.run_id = (${latestExecutedRunIdsSql(sql, sql`t.thread_id`, 1)})
  WHERE t.thread_id IN (${input.seed})
    AND t.deleted_at IS NULL AND t.archived_at IS NULL
    AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
    AND (json_extract(t.payload_json, '$.handoff') IS NULL OR json_extract(t.payload_json, '$.handoff.state') = 'failed')
    AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
    AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
    AND json_extract(t.payload_json, '$.workflowRun') IS NULL
    AND r.status = 'failed' AND r.provider_instance_id = t.provider_instance_id
    AND r.provider_instance_id = json_extract(t.payload_json, '$.modelSelection.instanceId')
    AND COALESCE(r.completed_at, r.requested_at) >= ${input.cutoffIso}
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs active
      WHERE active.thread_id = t.thread_id
        AND active.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
        AND NOT (active.status = 'queued' AND json_valid(active.payload_json) AND json_extract(active.payload_json, '$.queueHeld') = 1)
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests req
      WHERE req.thread_id = t.thread_id AND req.status = 'pending'
    )
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items e
      WHERE e.thread_id = t.thread_id AND e.run_id = r.run_id
        AND e.type = 'error' AND e.status = 'failed'
        AND e.node_id IS json_extract(r.payload_json, '$.rootNodeId')
        AND json_valid(e.payload_json) AND ${input.failureWhere}
    )
    ${input.extraWhere === undefined ? sql`` : sql`AND ${input.extraWhere}`}`;

export const loadBoundedRecoveryProjection = Effect.fnUntraced(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  options: {
    readonly retryPrefix: string;
    readonly maxConsecutiveRetries: number;
    readonly includeAntigravityContext?: boolean;
    readonly sql?: SqlClient.SqlClient;
  },
) {
  const head = yield* store.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
    runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
    includeLatestExecutedRun: true,
    runtimeRequestStatuses: ["pending"],
  });
  const latest = latestExecutedRun(head.runs);
  if (
    hasBlockingRecoveryState(head) ||
    latest?.status !== "failed" ||
    latest.providerInstanceId !== head.thread.providerInstanceId ||
    latest.providerInstanceId !== head.thread.modelSelection.instanceId
  )
    return { ...head, ...EMPTY_DETAIL };
  const hasCont = latest.restartContinuationOfRunId !== undefined;
  const fastAttemptId = options.includeAntigravityContext ? latest.activeAttemptId : null;
  const fastPtId = options.includeAntigravityContext ? latest.providerThreadId : null;
  const details = yield* store.getThreadRecords(
    threadId,
    [
      "messages",
      "turnItems",
      ...(hasCont ? (["providerTurns"] as const) : []),
      ...(fastAttemptId !== null ? (["attempts"] as const) : []),
      ...(fastPtId !== null ? (["providerThreads"] as const) : []),
    ],
    {
      messageIds: [latest.userMessageId],
      turnItemRunId: latest.id,
      turnItemTypes: latest.freshContext
        ? ["error", "user_message", "run_interrupt_request"]
        : ["error", "run_interrupt_request"],
      ...(hasCont ? { providerTurnAttemptId: latest.activeAttemptId } : {}),
      ...(fastAttemptId !== null ? { attemptIds: [fastAttemptId] } : {}),
      ...(fastPtId !== null ? { providerThreadIds: [fastPtId] } : {}),
    },
  );
  let turnItems = details.turnItems;
  if (
    latest.freshContext === true &&
    !turnItems.some(
      (i) =>
        i.type === "user_message" &&
        (i.inputIntent === "turn_start" || i.inputIntent === "queued_turn"),
    )
  ) {
    const promoted = yield* store.getThreadRecords(threadId, ["turnItems"], {
      firstUserMessageItemForMessageId: latest.userMessageId,
    });
    if (promoted.turnItems.length > 0) turnItems = [...turnItems, ...promoted.turnItems];
  }
  let runs = head.runs;
  if (latest.userMessageId.startsWith(options.retryPrefix)) {
    if (options.sql !== undefined) {
      const topIds = yield* options.sql<{ readonly run_id: RunId }>`${latestExecutedRunIdsSql(
        options.sql,
        options.sql`${threadId}`,
        options.maxConsecutiveRetries,
      )}`.pipe(NodeSqliteClient.readOnly, Effect.orDie);
      const loaded = new Set(head.runs.map((r) => r.id));
      const missing = topIds.map((r) => r.run_id).filter((id) => !loaded.has(id));
      if (missing.length > 0)
        runs = [
          ...head.runs,
          ...(yield* store.getThreadRecords(threadId, ["runs"], { runIds: missing })).runs,
        ];
    } else {
      runs = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    }
  }
  const providerTurns = details.providerTurns ?? EMPTY_DETAIL.providerTurns;
  if (options.includeAntigravityContext !== true)
    return { ...EMPTY_DETAIL, ...head, runs, messages: details.messages, turnItems, providerTurns };
  const attempts =
    details.attempts !== undefined && details.attempts.length > 0
      ? details.attempts
      : (yield* store.getThreadRecords(threadId, ["attempts"], {
          recentCommandRuns: { keepRunIds: [latest.id] },
        })).attempts;
  const targetPtId =
    attempts
      .filter((a) => a.runId === latest.id)
      .toSorted((a, b) => b.attemptOrdinal - a.attemptOrdinal)[0]?.providerThreadId ??
    latest.providerThreadId;
  let providerThreads = details.providerThreads ?? EMPTY_DETAIL.providerThreads;
  if (targetPtId !== null && !providerThreads.some((pt) => pt.id === targetPtId))
    providerThreads = (yield* store.getThreadRecords(threadId, ["providerThreads"], {
      providerThreadIds: [targetPtId],
    })).providerThreads;
  if (providerThreads.length === 0)
    providerThreads = (yield* store.getThreadRecords(threadId, ["providerThreads"], {
      omitSettledSubagentRecords: true,
    })).providerThreads;
  return {
    ...head,
    runs,
    messages: details.messages,
    turnItems,
    providerTurns,
    attempts,
    providerThreads,
  };
});
