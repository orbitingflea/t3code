import {
  ORCHESTRATION_V2_TERMINAL_RUN_STATUSES,
  OrchestrationV2RunJson,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import {
  MAX_USAGE_LIMIT_CONTINUATION_ANCESTORS,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { MAX_OVERDUE_ARM_MS } from "../../orchestration-v2/usageLimitRecovery.ts";

const decodeRun = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2RunJson));
const decodeErrorItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

export const PROJECTION_RECOVERY_PREDICATES = {
  terminalRunStatuses: ORCHESTRATION_V2_TERMINAL_RUN_STATUSES,
  unreadSteerRunStatuses: ["completed", "interrupted", "failed", "cancelled"] as const,
  unreadSteerInputIntents: ["steer", "promoted_queued_to_steer"] as const,
  activeBackgroundTurnItemTypes: ["command_execution", "dynamic_tool", "subagent"] as const,
  activeBackgroundTurnItemStatuses: ["pending", "running", "waiting"] as const,
  liveNodeStatuses: ["pending", "starting", "running", "waiting"] as const,
  delegatedCompletionDeliverySql:
    "CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object' ELSE 0 END",
  pendingProviderThreadSql: (alias = "") => {
    const prefix = alias === "" ? "" : `${alias}.`;
    return `(${prefix}status = 'active' OR CASE WHEN json_valid(${prefix}payload_json) THEN json_array_length(${prefix}payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END)`;
  },
  subagentResultChildSql: (alias: string) =>
    `CASE WHEN json_valid(${alias}.payload_json) THEN json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') = 'subagent' AND json_extract(${alias}.payload_json, '$.lineage.parentThreadId') IS NOT NULL AND json_extract(${alias}.payload_json, '$.forkedFrom.type') = 'node' ELSE 0 END`,
  nonTerminalSessionOrExtensionSql: (alias: string) =>
    `(${alias}.status NOT IN ('stopped', 'error') OR (${alias}.status = 'error' AND CASE WHEN json_valid(${alias}.payload_json) THEN json_array_length(${alias}.payload_json, '$.extensionStatuses') > 0 ELSE 0 END))`,
  openRemoteDelegationSql:
    "origin = 'app_owned' AND child_thread_id IS NULL AND json_type(payload_json, '$.remoteChild') = 'object' AND (json_type(payload_json, '$.result') = 'null' OR (json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted') AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true') OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false')",
} as const;

/**
 * Single-thread indexed recovery check covering a superset of all 6 ProjectionStore
 * recovery kinds plus waiting request cards, open remote delegations, non-terminal app-owned
 * subagents, and dormant/armed usage-limit recovery.
 */
export const isThreadInRecovery = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
) {
  if (
    (yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId}
        AND status IN ('pending', 'running')
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId}
        AND status = 'pending'
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId}
        AND item.type IN ('user_message', 'notification')
        AND item.status = 'pending'
        AND run.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.unreadSteerRunStatuses)}
        AND CASE WHEN json_valid(item.payload_json)
          THEN (item.type = 'user_message' AND json_extract(item.payload_json, '$.inputIntent') IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.unreadSteerInputIntents)})
            OR (item.type = 'notification' AND (
              json_extract(item.payload_json, '$.source.kind') IN ('command', 'background_command')
              OR (json_extract(item.payload_json, '$.source.kind') = 'system'
                AND json_extract(item.payload_json, '$.source.launchedThreadId') IS NOT NULL)
            ))
          ELSE 0 END
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND type IN ('handoff_request', 'link_request', 'feedback_request', 'secret_request')
        AND status = 'waiting'
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.activeBackgroundTurnItemTypes)}
        AND item.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.activeBackgroundTurnItemStatuses)}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
        )
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND status NOT IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.delegatedCompletionDeliverySql)}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_threads AS child
      WHERE child.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.subagentResultChildSql("child"))}
        AND (EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS requested
          JOIN orchestration_v2_projection_subagents AS task
            ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
          WHERE requested.thread_id = child.thread_id
            AND requested.status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
            AND task.child_thread_id = child.thread_id
            AND json_extract(task.payload_json, '$.origin') = 'app_owned'
            AND json_extract(task.payload_json, '$.result') IS NULL
        ) OR (
          (SELECT status FROM orchestration_v2_projection_runs
           WHERE thread_id = child.thread_id
             AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
           ORDER BY ordinal DESC LIMIT 1
          ) IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id = child.thread_id
              AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
              AND type = 'subagent_result'
          )
        ))
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE child_thread_id = ${threadId}
        AND origin = 'app_owned'
        AND (
          status IN ('idle', 'pending', 'running', 'waiting')
          OR (json_valid(payload_json) AND json_extract(payload_json, '$.result') IS NULL)
        )
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND (
          (origin = 'provider_native' AND status IN ('pending', 'running', 'waiting'))
          OR (origin = 'app_owned' AND status IN ('idle', 'pending', 'running', 'waiting'))
        )
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_nodes
      WHERE thread_id = ${threadId}
        AND status IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.liveNodeStatuses)}
        AND run_id IS NULL
        AND kind = 'root_turn'
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.openRemoteDelegationSql)}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql())}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_nodes AS nodes
      JOIN orchestration_v2_projection_provider_threads AS pt
        ON pt.owner_node_id = nodes.node_id
      WHERE nodes.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql("pt"))}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_subagents AS subagents
      JOIN orchestration_v2_projection_provider_threads AS pt
        ON pt.provider_thread_id = subagents.provider_thread_id
      WHERE subagents.thread_id = ${threadId}
        AND subagents.origin = 'provider_native'
        AND subagents.provider_thread_id IS NOT NULL
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.pendingProviderThreadSql("pt"))}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
      JOIN orchestration_v2_projection_provider_sessions AS sessions
        ON sessions.provider_session_id = bindings.provider_session_id
      WHERE bindings.thread_id = ${threadId}
        AND ${sql.literal(PROJECTION_RECOVERY_PREDICATES.nonTerminalSessionOrExtensionSql("sessions"))}
      UNION ALL
      SELECT 1 FROM orchestration_v2_projection_provider_sessions AS sessions
      WHERE sessions.thread_id = ${threadId}
        AND sessions.status NOT IN ('stopped', 'error')
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
          WHERE bindings.provider_session_id = sessions.provider_session_id
        )
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }

  const laterReset = sql`COALESCE(julianday(json_extract(item.payload_json, '$.failure.resetAt'))
    > julianday(COALESCE(r.completed_at, r.requested_at)), 0)`;
  const latestRun = sql`(
    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
    WHERE latest.thread_id = t.thread_id
      AND latest.status <> 'queued'
      AND NOT (
        latest.status = 'cancelled'
        AND json_extract(latest.payload_json, '$.startedAt') IS NULL
      )
    ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
      latest.ordinal DESC, latest.run_id DESC
    LIMIT 1
  )`;
  const readLimit = (runId?: string) => sql<{
    readonly run_json: string;
    readonly item_json: string;
    readonly reset_at: string | null;
    readonly scheduled_reset_at: string | null;
    readonly auto_resume: number;
    readonly snoozed: number | null;
  }>`
    SELECT r.payload_json AS run_json, item.payload_json AS item_json,
      CASE WHEN ${laterReset} THEN json_extract(item.payload_json, '$.failure.resetAt') END AS reset_at,
      CASE WHEN json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
        THEN json_extract(t.payload_json, '$.limitRecovery.resetAt') END AS scheduled_reset_at,
      json_extract(t.payload_json, '$.limitRecovery.autoResume') IS 1 AS auto_resume,
      julianday(json_extract(t.payload_json, '$.snoozedUntil')) > julianday(${DateTime.formatIso(now)}) AS snoozed
    FROM orchestration_v2_projection_threads AS t
    JOIN orchestration_v2_projection_runs AS r ON r.run_id = ${runId ?? latestRun}
      AND r.thread_id = t.thread_id AND r.status = 'failed'
    INNER JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = (
      SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items AS error
      WHERE error.thread_id = t.thread_id
        AND error.run_id = r.run_id
        AND error.type = 'error'
        AND error.status = 'failed'
        AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
      ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
      LIMIT 1
    )
    WHERE t.thread_id = ${threadId}
      AND json_valid(item.payload_json)
      AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
      AND (${laterReset} OR json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL)
  `;
  const [latest] = yield* readLimit();
  if (latest === undefined) return false;
  if (latest.snoozed === 1) return true;
  let resetAt = latest.reset_at;
  if (resetAt === null) {
    let limit: typeof latest | undefined = latest;
    const runs: Array<OrchestrationV2RunJson> = [];
    const items: Array<OrchestrationV2TurnItemJson> = [];
    while (limit !== undefined) {
      const run = decodeRun(limit.run_json);
      const item = decodeErrorItem(limit.item_json);
      if (Option.isNone(run) || Option.isNone(item)) return true;
      runs.push(run.value);
      items.push(item.value);
      resetAt = usageLimitRecoveryResetAt(runs[0]!, runs, items);
      const source = run.value.usageLimitContinuationOfRunId;
      if (
        limit.reset_at !== null ||
        runs.length > MAX_USAGE_LIMIT_CONTINUATION_ANCESTORS ||
        source === undefined ||
        runs.some((entry) => entry.id === source) ||
        (resetAt === null && !runs.some((entry) => entry.userMessageId.startsWith("limit-retry:")))
      )
        break;
      [limit] = yield* readLimit(source);
    }
  }
  if (resetAt === null) return false;
  if (latest.scheduled_reset_at === resetAt) return latest.auto_resume === 1;
  return DateTime.toEpochMillis(now) - Date.parse(resetAt) <= MAX_OVERDUE_ARM_MS;
});
