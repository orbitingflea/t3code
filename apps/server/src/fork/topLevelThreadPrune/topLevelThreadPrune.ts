import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../../orchestration-v2/ThreadDeletion.ts";
import { ensureSealedWorkerThreadsSchema } from "../workerThreadPrune/sealedWorkerThreads.ts";
import {
  isThreadVerifiedAtSequence,
  type VerifiedPruneTargets,
} from "../workerThreadPrune/verifiedPruneTargets.ts";
import {
  buildPostOrderThreadDag,
  isThreadInRecovery,
  LOCK_HANDOFF_PAUSE,
  PROJECTION_RECOVERY_PREDICATES,
  readScheduledTasksSchemaInfo,
  readThreadDagRows,
  readUsedBytes,
  type ThreadDagRow,
} from "../workerThreadPrune/workerThreadPrune.ts";

export const DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS = 7;

const RECLAIM_BATCH_PAGES = 256;
const ONLINE_RECLAIM_PAUSE = Duration.millis(25);
const ONLINE_EFFECT_DRAIN_TIMEOUT_MS = 15_000;
const ONLINE_EFFECT_DRAIN_POLL = Duration.millis(50);

const DELETION_CANCELLED_EFFECT_TYPES = [
  "provider-runtime.continue",
  "thread-title.generate",
  "provider-turn.start",
  "provider-turn.restart",
  "provider-thread.rollback",
] as const;

export const TOP_LEVEL_CONTENT_TABLES = ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES;
export type TopLevelContentTable = (typeof TOP_LEVEL_CONTENT_TABLES)[number];
export type TopLevelContentRows = Readonly<Record<TopLevelContentTable, number>>;

export interface TopLevelThreadPruneOptions {
  readonly idleDays?: number;
  readonly includePinned?: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
}

export interface TopLevelThreadPrunePlan {
  readonly now: DateTime.Utc;
  readonly idleDays: number;
  readonly includePinned: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
  readonly topLevelThreadCount: number;
  /** Idle top-level threads kept due to active runs, holds, recovery, schedules, PR watches, or active children/forks. */
  readonly keptThreadCount: number;
  /** Eligible top-level threads in post-order (forks before their sources). */
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Live subagent and side-chat threads that cascade with the planned top-level threads. */
  readonly cascadedChildCount: number;
  readonly rows: TopLevelContentRows;
  /** Bytes of the rows' own values; index entries and page slack free more. */
  readonly rowBytes: number;
}

export interface DatabaseReclaimResult {
  readonly incrementalVacuum: boolean;
  readonly reclaimedPages: number;
  readonly reclaimedBytes: number;
  readonly remainingFreelistPages: number;
  readonly checkpointed: boolean;
}

export interface TopLevelThreadPruneResult {
  readonly prunedThreadCount: number;
  readonly cascadedChildCount: number;
  readonly skippedThreadCount: number;
  readonly purgedRowCount: number;
  readonly rows: TopLevelContentRows;
  readonly usedBytesBefore: number;
  readonly usedBytesAfter: number;
  readonly fileBytesBefore: number | null;
  readonly fileBytesAfter: number | null;
  readonly reclaim: DatabaseReclaimResult;
}

interface HoldTablesInfo {
  readonly scheduledTasks: {
    readonly hasTable: boolean;
    readonly hasPendingOutcomeColumn: boolean;
  };
  readonly hasPendingSettleScriptsTable: boolean;
  readonly hasWorkflowStepsTable: boolean;
}

const emptyContentRows = (): Record<TopLevelContentTable, number> =>
  Object.fromEntries(TOP_LEVEL_CONTENT_TABLES.map((table) => [table, 0])) as Record<
    TopLevelContentTable,
    number
  >;

const normalizeIdleDays = (idleDays: number | undefined): number => {
  const days = idleDays ?? DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS;
  if (!Number.isInteger(days) || days < 1) {
    throw new RangeError(`idleDays must be an integer >= 1 (received ${String(days)}).`);
  }
  return days;
};

const isJsonTrue = (value: number | boolean | null): boolean => value === 1 || value === true;

/**
 * Listed top-level threads in the T3 UI: root threads and human-created forks.
 * Excludes subagents, side chats, workflow steps, and remotely delegated threads.
 */
const isLiveTopLevelThread = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.relationship_to_parent !== "subagent" &&
  !isJsonTrue(row.side_chat) &&
  !isJsonTrue(row.workflow_step) &&
  row.has_delegated_from === 0;

/**
 * Subagent or side-chat child that cascades with its parent when the parent is deleted.
 */
const isLiveCascadedChild = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.parent_thread_id !== null &&
  !isJsonTrue(row.workflow_step) &&
  row.has_delegated_from === 0 &&
  (row.relationship_to_parent === "subagent" || isJsonTrue(row.side_chat));

function hasThreadActiveHoldFromPayload(
  payloadJson: string,
  nowMs: number,
  options: { readonly includePinned: boolean; readonly expectTopLevel: boolean },
): boolean {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!Predicate.isObject(parsed)) return true;

    const lineage = Predicate.isObject(parsed.lineage) ? parsed.lineage : null;
    if (options.expectTopLevel) {
      if (lineage === null) return true;
      if (lineage.relationshipToParent === "subagent") return true;
      if (lineage.sideChat === true) return true;
      if (lineage.workflowStep === true) return true;
      if (parsed.delegatedFrom != null) return true;
    }

    const handoff = Predicate.isObject(parsed.handoff) ? parsed.handoff : null;
    if (handoff !== null && (handoff.state === "pending" || handoff.state === "departing")) {
      return true;
    }
    if (parsed.guestShare != null) return true;
    if (parsed.titleRegeneration != null) return true;
    if (Array.isArray(parsed.pullRequests)) {
      for (const pr of parsed.pullRequests) {
        if (Predicate.isObject(pr) && pr.watch != null) return true;
      }
    }
    if (!options.includePinned && parsed.pinnedAt != null) return true;
    if (parsed.snoozedUntil != null) {
      if (typeof parsed.snoozedUntil !== "string") return true;
      const snoozedMs = Date.parse(parsed.snoozedUntil);
      if (Number.isNaN(snoozedMs) || snoozedMs > nowMs) return true;
    }
    return false;
  } catch {
    return true;
  }
}

const readHoldTablesInfo = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const scheduledTasks = yield* readScheduledTasksSchemaInfo(sql);
  const extraTables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name IN ('pending_settle_scripts', 'workflow_steps')
  `;
  const names = new Set(extraTables.map((row) => row.name));
  return {
    scheduledTasks,
    hasPendingSettleScriptsTable: names.has("pending_settle_scripts"),
    hasWorkflowStepsTable: names.has("workflow_steps"),
  } satisfies HoldTablesInfo;
});

/**
 * Checks whether any scheduled task (enabled, running, paused, or awaiting outcome) references this thread.
 * Deleting a top-level thread deletes bound scheduled tasks, so paused tasks also hold the thread.
 */
const hasBoundSchedule = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  info: HoldTablesInfo["scheduledTasks"],
) {
  if (!info.hasTable) return false;
  if (
    (yield* sql`
      SELECT 1 FROM scheduled_tasks
      WHERE thread_id IS NOT NULL
        AND thread_id = ${threadId}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  if (
    info.hasPendingOutcomeColumn &&
    (yield* sql`
      SELECT 1 FROM scheduled_tasks
      WHERE pending_outcome_thread_id IS NOT NULL
        AND pending_outcome_thread_id = ${threadId}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  return false;
});

const hasPendingExtraTableHold = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  info: HoldTablesInfo,
) {
  if (yield* hasBoundSchedule(sql, threadId, info.scheduledTasks)) {
    return true;
  }
  if (
    info.hasPendingSettleScriptsTable &&
    (yield* sql`
      SELECT 1 FROM pending_settle_scripts
      WHERE thread_id = ${threadId}
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  if (
    info.hasWorkflowStepsTable &&
    (yield* sql`
      SELECT 1 FROM workflow_steps
      WHERE thread_id = ${threadId}
        AND ended_at IS NULL
      LIMIT 1
    `).length > 0
  ) {
    return true;
  }
  return false;
});

/**
 * Single-thread indexed eligibility check (no descendant walk).
 * Returns `{ idle, eligible }` so planning can distinguish recent threads from idle-but-held ones.
 */
const checkSingleThreadEligibility = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
  options: {
    readonly includePinned: boolean;
    readonly expectTopLevel: boolean;
    readonly holdTables: HoldTablesInfo;
  },
) {
  const threadRows = yield* sql<{
    readonly deleted_at: string | null;
    readonly created_at: string;
    readonly payload_json: string;
  }>`
    SELECT deleted_at, created_at, payload_json
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  const threadRow = threadRows[0];
  if (threadRow === undefined || threadRow.deleted_at !== null) {
    return { idle: false, eligible: false };
  }

  const openRunRows = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND status NOT IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
    LIMIT 1
  `;
  if (openRunRows.length > 0) {
    return { idle: false, eligible: false };
  }

  const activityRows = yield* sql<{ readonly last_activity_at: string }>`
    SELECT MAX(
      ${threadRow.created_at},
      COALESCE((
        SELECT MAX(MAX(requested_at, COALESCE(completed_at, '')))
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
      ), ''),
      COALESCE((
        SELECT MAX(MAX(COALESCE(started_at, ''), COALESCE(completed_at, '')))
        FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ${threadId}
      ), ''),
      COALESCE((
        SELECT MAX(updated_at)
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
      ), ''),
      COALESCE((
        SELECT MAX(updated_at)
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId}
      ), '')
    ) AS last_activity_at
  `;
  const cutoffMs = DateTime.toEpochMillis(DateTime.subtractDuration(now, Duration.days(idleDays)));
  const lastActivity = activityRows[0]?.last_activity_at ?? threadRow.created_at;
  const lastActivityMs = Date.parse(lastActivity);
  if (Number.isNaN(lastActivityMs) || lastActivityMs >= cutoffMs) {
    return { idle: false, eligible: false };
  }

  const nowMs = DateTime.toEpochMillis(now);
  if (
    hasThreadActiveHoldFromPayload(threadRow.payload_json, nowMs, {
      includePinned: options.includePinned,
      expectTopLevel: options.expectTopLevel,
    })
  ) {
    return { idle: true, eligible: false };
  }

  const pendingMergeBack = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_context_transfers
    WHERE status = 'pending'
      AND type = 'merge_back'
      AND (
        target_thread_id = ${threadId}
        OR (
          source_thread_id = ${threadId}
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS target
            WHERE target.thread_id = orchestration_v2_projection_context_transfers.target_thread_id
              AND target.deleted_at IS NULL
          )
        )
      )
    LIMIT 1
  `;
  if (pendingMergeBack.length > 0) {
    return { idle: true, eligible: false };
  }

  if (yield* isThreadInRecovery(sql, threadId, now)) {
    return { idle: true, eligible: false };
  }

  if (yield* hasPendingExtraTableHold(sql, threadId, options.holdTables)) {
    return { idle: true, eligible: false };
  }

  return { idle: true, eligible: true };
});

/**
 * In-memory descendant inspection for dry-run planning over one read snapshot.
 * Classifies live subagent/side-chat descendants as cascaded children and detects any live
 * non-cascaded descendants (such as forks, workflow steps, or live nodes behind deleted tombstones).
 */
function inspectDescendantsInMemory(
  rootId: string,
  byId: ReadonlyMap<string, ThreadDagRow>,
  parentChildrenOf: ReadonlyMap<string, ReadonlyArray<string>>,
  forkChildrenOf: ReadonlyMap<string, ReadonlyArray<string>>,
  simulatedDeleted: ReadonlySet<string>,
): {
  readonly blockedByLiveDescendant: boolean;
  readonly cascadedIds: ReadonlyArray<ThreadId>;
} {
  const visited = new Set<string>([rootId]);
  const cascadeReachable = new Set<string>([rootId]);
  const cascadedIds: Array<ThreadId> = [];
  const queue: Array<string> = [rootId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const canCascadeFromCurrent = cascadeReachable.has(currentId);

    for (const childId of parentChildrenOf.get(currentId) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      const childRow = byId.get(childId);
      if (childRow === undefined) continue;
      const isEffectivelyDeleted = childRow.deleted_at !== null || simulatedDeleted.has(childId);
      if (!isEffectivelyDeleted && canCascadeFromCurrent && isLiveCascadedChild(childRow)) {
        cascadeReachable.add(childId);
        cascadedIds.push(ThreadId.make(childId));
        queue.push(childId);
        continue;
      }
      if (!isEffectivelyDeleted) {
        return { blockedByLiveDescendant: true, cascadedIds };
      }
      // Traverse through deleted tombstones to detect live descendants behind them.
      queue.push(childId);
    }

    for (const childId of forkChildrenOf.get(currentId) ?? []) {
      if (cascadeReachable.has(childId)) continue;
      if (visited.has(childId)) continue;
      visited.add(childId);
      const childRow = byId.get(childId);
      if (childRow === undefined) continue;
      const isEffectivelyDeleted = childRow.deleted_at !== null || simulatedDeleted.has(childId);
      if (!isEffectivelyDeleted) {
        return { blockedByLiveDescendant: true, cascadedIds };
      }
      queue.push(childId);
    }
  }

  return { blockedByLiveDescendant: false, cascadedIds };
}

/**
 * Two-query iterative BFS over `fork_threads_parent_idx` and `fork_threads_fork_source_idx`,
 * traversing deleted tombstones. Safe to run inside BEGIN IMMEDIATE with zero full-table scans.
 */
const inspectDescendantsInDb = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  rootId: string,
) {
  const visited = new Set<string>([rootId]);
  const cascadeReachable = new Set<string>([rootId]);
  const cascadedIds: Array<ThreadId> = [];
  const queue: Array<string> = [rootId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const canCascadeFromCurrent = cascadeReachable.has(currentId);

    const parentChildren = yield* sql<ThreadDagRow>`
      SELECT
        thread_id,
        deleted_at,
        json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
        json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
        json_extract(payload_json, '$.creationSource') AS creation_source,
        json_extract(payload_json, '$.forkedFrom.threadId') AS fork_source_thread_id,
        json_extract(payload_json, '$.lineage.sideChat') AS side_chat,
        json_extract(payload_json, '$.lineage.workflowStep') AS workflow_step,
        CASE WHEN json_extract(payload_json, '$.delegatedFrom') IS NOT NULL THEN 1 ELSE 0 END AS has_delegated_from
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND json_extract(payload_json, '$.lineage.parentThreadId') = ${currentId}
      ORDER BY thread_id ASC
    `;

    for (const child of parentChildren) {
      if (visited.has(child.thread_id)) continue;
      visited.add(child.thread_id);
      if (child.deleted_at === null && canCascadeFromCurrent && isLiveCascadedChild(child)) {
        cascadeReachable.add(child.thread_id);
        cascadedIds.push(ThreadId.make(child.thread_id));
        queue.push(child.thread_id);
        continue;
      }
      if (child.deleted_at === null) {
        return { blockedByLiveDescendant: true, cascadedIds };
      }
      queue.push(child.thread_id);
    }

    const forkChildren = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
        AND json_extract(payload_json, '$.forkedFrom.threadId') = ${currentId}
      ORDER BY thread_id ASC
    `;

    for (const child of forkChildren) {
      if (cascadeReachable.has(child.thread_id)) continue;
      if (visited.has(child.thread_id)) continue;
      visited.add(child.thread_id);
      if (child.deleted_at === null) {
        return { blockedByLiveDescendant: true, cascadedIds };
      }
      queue.push(child.thread_id);
    }
  }

  return { blockedByLiveDescendant: false, cascadedIds };
});

const sameThreadIdSet = (
  left: ReadonlyArray<ThreadId>,
  right: ReadonlyArray<ThreadId>,
): boolean => {
  if (left.length !== right.length) return false;
  const rightSet = new Set<string>(right);
  return left.every((id) => rightSet.has(id));
};

const readDeletedRunForkAncestors = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  startIds: ReadonlyArray<string>,
) {
  const visited = new Set<string>(startIds);
  const queue = [...startIds];
  const deletedAncestors: Array<string> = [];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const rows = yield* sql<{
      readonly source_id: string | null;
      readonly source_deleted_at: string | null;
    }>`
      SELECT
        src.thread_id AS source_id,
        src.deleted_at AS source_deleted_at
      FROM orchestration_v2_projection_threads AS fork
      JOIN orchestration_v2_projection_threads AS src
        ON src.thread_id = json_extract(fork.payload_json, '$.forkedFrom.threadId')
      WHERE fork.thread_id = ${currentId}
        AND json_valid(fork.payload_json)
        AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.source_id === null || visited.has(row.source_id)) continue;
    visited.add(row.source_id);
    if (row.source_deleted_at !== null) {
      deletedAncestors.push(row.source_id);
    }
    queue.push(row.source_id);
  }

  return deletedAncestors;
});

const areDeletedRunForkAncestorsVerified = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  startIds: ReadonlyArray<string>,
  verifiedTargets: VerifiedPruneTargets | undefined,
) {
  if (verifiedTargets === undefined) return true;
  const deletedAncestors = yield* readDeletedRunForkAncestors(sql, startIds);
  for (const ancestorId of deletedAncestors) {
    if (!(yield* isThreadVerifiedAtSequence(sql, ancestorId, verifiedTargets))) {
      return false;
    }
  }
  return true;
});

/**
 * Atomic in-transaction safety verification for removing a top-level thread and its exact cascaded
 * children. Runs inside BEGIN IMMEDIATE so concurrent runs, forks, schedules, or holds cannot slip
 * through between planning and commit.
 */
const canPruneTopLevelThreadInTransaction = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  expectedCascadeIds: ReadonlyArray<ThreadId>,
  now: DateTime.Utc,
  idleDays: number,
  includePinned: boolean,
  holdTables: HoldTablesInfo,
  verifiedTargets?: VerifiedPruneTargets,
) {
  if (!(yield* isThreadVerifiedAtSequence(sql, threadId, verifiedTargets))) return false;
  const rootCheck = yield* checkSingleThreadEligibility(sql, threadId, now, idleDays, {
    includePinned,
    expectTopLevel: true,
    holdTables,
  });
  if (!rootCheck.eligible) return false;

  const descendants = yield* inspectDescendantsInDb(sql, threadId);
  if (descendants.blockedByLiveDescendant) return false;
  if (!sameThreadIdSet(descendants.cascadedIds, expectedCascadeIds)) return false;

  for (const childId of descendants.cascadedIds) {
    if (!(yield* isThreadVerifiedAtSequence(sql, childId, verifiedTargets))) return false;
    const childCheck = yield* checkSingleThreadEligibility(sql, childId, now, idleDays, {
      includePinned,
      expectTopLevel: false,
      holdTables,
    });
    if (!childCheck.eligible) return false;
  }

  if (
    !(yield* areDeletedRunForkAncestorsVerified(
      sql,
      [threadId, ...descendants.cascadedIds],
      verifiedTargets,
    ))
  ) {
    return false;
  }

  return true;
});

const buildTypedChildrenMaps = (rows: ReadonlyArray<ThreadDagRow>) => {
  const parentChildrenOf = new Map<string, Array<string>>();
  const forkChildrenOf = new Map<string, Array<string>>();
  const addEdge = (map: Map<string, Array<string>>, from: string | null, to: string) => {
    if (from === null || from === to) return;
    let list = map.get(from);
    if (list === undefined) {
      list = [];
      map.set(from, list);
    }
    if (!list.includes(to)) list.push(to);
  };
  for (const row of rows) {
    addEdge(parentChildrenOf, row.parent_thread_id, row.thread_id);
    addEdge(forkChildrenOf, row.fork_source_thread_id, row.thread_id);
  }
  for (const list of parentChildrenOf.values()) list.sort();
  for (const list of forkChildrenOf.values()) list.sort();
  return { parentChildrenOf, forkChildrenOf };
};

/**
 * Plans removal of top-level threads idle beyond `idleDays` (default 7) over one read-only
 * snapshot. Simulates post-order deletion so dry-run fork chains match live execution.
 */
export const planTopLevelThreadPrune = Effect.fn("TopLevelThreadPrune.plan")(function* (
  options?: TopLevelThreadPruneOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const idleDays = normalizeIdleDays(options?.idleDays);
  const includePinned = options?.includePinned ?? false;
  const verifiedTargets = options?.verifiedTargets;
  const now = yield* DateTime.now;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const dagRows = yield* readThreadDagRows(sql);
        const { postOrder, byId } = buildPostOrderThreadDag(dagRows);
        const { parentChildrenOf, forkChildrenOf } = buildTypedChildrenMaps(dagRows);
        const holdTables = yield* readHoldTablesInfo(sql);

        const existingContentTables = new Set(
          (yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_schema
              WHERE type = 'table' AND name IN ${sql.in(TOP_LEVEL_CONTENT_TABLES)}
            `).map((row) => row.name),
        );
        const columns = new Map<TopLevelContentTable, string>();
        for (const table of TOP_LEVEL_CONTENT_TABLES) {
          if (!existingContentTables.has(table)) continue;
          const info = yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info(${table})
          `;
          columns.set(
            table,
            info.map(({ name }) => `COALESCE(LENGTH(CAST("${name}" AS BLOB)), 0)`).join(" + "),
          );
        }

        const simulatedDeleted = new Set<string>();
        let topLevelThreadCount = 0;
        let keptThreadCount = 0;
        let cascadedChildCount = 0;
        const rows = emptyContentRows();
        let rowBytes = 0;
        const threadIds: Array<ThreadId> = [];

        for (const threadId of postOrder) {
          const row = byId.get(threadId);
          if (row === undefined || !isLiveTopLevelThread(row)) continue;
          topLevelThreadCount += 1;

          const base = yield* checkSingleThreadEligibility(sql, threadId, now, idleDays, {
            includePinned,
            expectTopLevel: true,
            holdTables,
          });
          if (!base.idle) continue;

          if (!(yield* isThreadVerifiedAtSequence(sql, threadId, verifiedTargets))) {
            continue;
          }

          if (!base.eligible) {
            keptThreadCount += 1;
            continue;
          }

          const descendants = inspectDescendantsInMemory(
            threadId,
            byId,
            parentChildrenOf,
            forkChildrenOf,
            simulatedDeleted,
          );
          if (descendants.blockedByLiveDescendant) {
            keptThreadCount += 1;
            continue;
          }

          let childUnverified = false;
          let childBlocked = false;
          for (const childId of descendants.cascadedIds) {
            if (!(yield* isThreadVerifiedAtSequence(sql, childId, verifiedTargets))) {
              childUnverified = true;
              break;
            }
            const childCheck = yield* checkSingleThreadEligibility(sql, childId, now, idleDays, {
              includePinned,
              expectTopLevel: false,
              holdTables,
            });
            if (!childCheck.eligible) {
              childBlocked = true;
              break;
            }
          }
          if (childUnverified) {
            continue;
          }
          if (childBlocked) {
            keptThreadCount += 1;
            continue;
          }

          const groupIds = [ThreadId.make(threadId), ...descendants.cascadedIds];
          if (!(yield* areDeletedRunForkAncestorsVerified(sql, groupIds, verifiedTargets))) {
            continue;
          }
          for (const table of TOP_LEVEL_CONTENT_TABLES) {
            const expr = columns.get(table);
            if (expr === undefined) continue;
            const [measured] = yield* sql<{
              readonly count: number;
              readonly bytes: number | null;
            }>`
              SELECT COUNT(*) AS count, SUM(${sql.literal(expr)}) AS bytes
              FROM ${sql(table)} WHERE thread_id IN ${sql.in(groupIds)}
            `;
            rows[table] += measured?.count ?? 0;
            rowBytes += measured?.bytes ?? 0;
          }

          threadIds.push(ThreadId.make(threadId));
          cascadedChildCount += descendants.cascadedIds.length;
          for (const id of groupIds) simulatedDeleted.add(id);
        }

        return {
          now,
          idleDays,
          includePinned,
          ...(verifiedTargets === undefined ? {} : { verifiedTargets }),
          topLevelThreadCount,
          keptThreadCount,
          threadIds,
          cascadedChildCount,
          rows,
          rowBytes,
        } satisfies TopLevelThreadPrunePlan;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

/**
 * Reclaims freelist pages in bounded batches on `auto_vacuum = INCREMENTAL` databases.
 * Uses `PRAGMA incremental_vacuum(1)` inside short transactions because `node:sqlite` steps
 * column-less pragmas once per statement. Stops early if `freelist_count` stops decreasing.
 */
export const reclaimFreelistPages = Effect.fn("TopLevelThreadPrune.reclaimFreelistPages")(
  function* (
    sql: SqlClient.SqlClient,
    options?: {
      readonly batchPages?: number;
      readonly maxPages?: number;
      readonly deadlineNanos?: bigint | undefined;
      readonly pauseBetweenBatches?: Duration.Duration;
      readonly checkpoint?: boolean;
    },
  ) {
    const [modeRow] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
    const [sizeRow] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
    const [initialFreeRow] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    const pageSize = sizeRow?.page_size ?? 0;
    const incrementalVacuum = modeRow?.auto_vacuum === 2;
    let remaining = initialFreeRow?.freelist_count ?? 0;

    if (!incrementalVacuum) {
      return {
        incrementalVacuum: false,
        reclaimedPages: 0,
        reclaimedBytes: 0,
        remainingFreelistPages: remaining,
        checkpointed: false,
      } satisfies DatabaseReclaimResult;
    }

    const batchPages = Math.max(1, options?.batchPages ?? RECLAIM_BATCH_PAGES);
    const maxPages = options?.maxPages ?? Number.MAX_SAFE_INTEGER;
    const deadlineNanos = options?.deadlineNanos;
    const pause = options?.pauseBetweenBatches ?? Duration.zero;
    let reclaimedPages = 0;

    while (remaining > 0 && reclaimedPages < maxPages) {
      if (deadlineNanos !== undefined && (yield* Clock.monotonicTimeNanos) >= deadlineNanos) break;
      const stepCount = Math.min(remaining, batchPages, maxPages - reclaimedPages);
      const before = remaining;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < stepCount; i += 1) {
            yield* sql`PRAGMA incremental_vacuum(1)`;
          }
        }),
      );
      const [afterRow] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
      const after = afterRow?.freelist_count ?? 0;
      if (after >= before) {
        remaining = after;
        break;
      }
      reclaimedPages += before - after;
      remaining = after;
      yield* Effect.yieldNow;
      if (Duration.toMillis(pause) > 0 && remaining > 0) {
        yield* Effect.sleep(pause);
      }
    }

    let checkpointed = false;
    if (options?.checkpoint !== false) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const [ckpt] = yield* sql<{
          readonly busy: number;
          readonly log: number;
          readonly checkpointed: number;
        }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        if ((ckpt?.busy ?? 1) === 0) {
          checkpointed = true;
          break;
        }
        yield* Effect.yieldNow;
        if (attempt < 4) {
          yield* Effect.sleep(Duration.millis(25));
        }
      }
    }

    return {
      incrementalVacuum: true,
      reclaimedPages,
      reclaimedBytes: reclaimedPages * pageSize,
      remainingFreelistPages: remaining,
      checkpointed,
    } satisfies DatabaseReclaimResult;
  },
);

const readFileSizeOrNull = Effect.fnUntraced(function* (dbPath: string | undefined) {
  if (dbPath === undefined) return null;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(dbPath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.orElseSucceed(() => null),
  );
});

const orderPlannedThreadIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  plannedIds: ReadonlyArray<ThreadId>,
) {
  const dagRows = yield* readThreadDagRows(sql).pipe(NodeSqliteClient.readOnly);
  const { postOrder } = buildPostOrderThreadDag(dagRows);
  const plannedSet = new Set<string>(plannedIds);
  const orderedIds: Array<ThreadId> = [];
  for (const id of postOrder) {
    if (plannedSet.has(id)) {
      orderedIds.push(ThreadId.make(id));
      plannedSet.delete(id);
    }
  }
  for (const remaining of plannedSet) {
    orderedIds.push(ThreadId.make(remaining));
  }
  return orderedIds;
});

const measureContentRowsForThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const counts = emptyContentRows();
  if (threadIds.length === 0) return counts;
  const existingTables = new Set(
    (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name IN ${sql.in(TOP_LEVEL_CONTENT_TABLES)}
      `).map((row) => row.name),
  );
  for (const table of TOP_LEVEL_CONTENT_TABLES) {
    if (!existingTables.has(table)) continue;
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id IN ${sql.in(threadIds)}
    `;
    counts[table] = row?.count ?? 0;
  }
  return counts;
});

const waitForThreadCleanupEffects = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId>,
) {
  if (threadIds.length === 0) return;
  const deadline = (yield* Clock.currentTimeMillis) + ONLINE_EFFECT_DRAIN_TIMEOUT_MS;
  while ((yield* Clock.currentTimeMillis) < deadline) {
    const pending = yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE thread_id IN ${sql.in(threadIds)}
        AND status IN ('pending', 'running')
        AND effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (pending.length === 0) return;
    yield* Effect.sleep(ONLINE_EFFECT_DRAIN_POLL);
  }
});

const cleanupOfflineAttachments = Effect.fnUntraced(function* (
  attachmentsDir: string | undefined,
  attachmentIds: ReadonlyArray<string>,
) {
  if (attachmentsDir === undefined || attachmentIds.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  for (const attachmentId of new Set(attachmentIds)) {
    const filePath = resolveAttachmentPathById({ attachmentsDir, attachmentId });
    if (filePath === null) continue;
    yield* fs.remove(filePath, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(`${filePath}.txt`, { force: true }).pipe(Effect.ignore);
  }
});

const buildDeletionPlanForGroup = Effect.fnUntraced(function* (input: {
  readonly projectionStore: ProjectionStore.ProjectionStoreV2Shape;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly cascadeIds: ReadonlyArray<ThreadId>;
  readonly now: DateTime.Utc;
}) {
  const planOne = Effect.fnUntraced(function* (targetId: ThreadId, cmdId: CommandId) {
    const projection = yield* input.projectionStore.getThreadRecords(
      targetId,
      [
        "runs",
        "attempts",
        "nodes",
        "runtimeRequests",
        "subagents",
        "providerThreads",
        "providerSessions",
        "providerTurns",
      ],
      { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
    );
    const attachmentIds = yield* input.projectionStore.getThreadAttachmentIds(targetId);
    const plan = yield* planThreadDeletion({
      command: { type: "thread.delete", commandId: cmdId, threadId: targetId },
      projection,
      attachmentIds,
      now: input.now,
      idAllocator: input.idAllocator,
    });
    return { plan, attachmentIds };
  });

  const root = yield* planOne(input.threadId, input.commandId);
  const cascaded = yield* Effect.forEach(input.cascadeIds, (cascadeId) =>
    planOne(cascadeId, CommandId.make(`${input.commandId}:cascade:${cascadeId}`)),
  );
  return {
    events: [root.plan, ...cascaded.map((item) => item.plan)].flatMap((item) => item.events),
    effects: [root.plan, ...cascaded.map((item) => item.plan)].flatMap((item) => item.effects),
    attachmentIds: [root, ...cascaded].flatMap((item) => item.attachmentIds),
  };
});

export type ExecuteTopLevelThreadPruneDeps = {
  readonly sql: SqlClient.SqlClient;
  readonly eventSink: EventSink.EventSinkV2Shape;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2Shape;
  readonly projectionMaintenance: ProjectionMaintenance.ProjectionMaintenanceV2Shape;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly dbPath?: string;
  readonly attachmentsDir?: string;
  readonly pauseBetweenThreads?: Duration.Duration;
  readonly pauseBetweenReclaimBatches?: Duration.Duration;
  readonly waitForCleanupEffects?: boolean;
} & (
  | { readonly mode: "online"; readonly reclaimDeadlineNanos: bigint }
  | { readonly mode: "offline" }
);

/**
 * Re-verifies holds inside BEGIN IMMEDIATE, commits `thread.deleted` via EventSink,
 * purges deleted content tables and stale session bindings, and reclaims freed pages.
 */
export const executeTopLevelThreadPrune = Effect.fn("TopLevelThreadPrune.execute")(function* (
  plan: TopLevelThreadPrunePlan,
  deps: ExecuteTopLevelThreadPruneDeps,
) {
  const { sql, eventSink, projectionStore, projectionMaintenance, idAllocator } = deps;
  yield* ensureSealedWorkerThreadsSchema(sql);
  const holdTables = yield* readHoldTablesInfo(sql);
  const usedBytesBefore = yield* readUsedBytes.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const fileBytesBefore = yield* readFileSizeOrNull(deps.dbPath);

  const orderedIds = yield* orderPlannedThreadIds(sql, plan.threadIds);
  const preTotalRows = emptyContentRows();
  let prunedThreadCount = 0;
  let cascadedChildCount = 0;
  let skippedThreadCount = 0;
  const deletedGroupIds: Array<ThreadId> = [];
  const offlineAttachmentsToClean: Array<{
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly attachmentIds: ReadonlyArray<string>;
  }> = [];

  const threadPause =
    deps.pauseBetweenThreads ?? (deps.mode === "online" ? LOCK_HANDOFF_PAUSE : Duration.zero);

  for (let index = 0; index < orderedIds.length; index += 1) {
    const threadId = orderedIds[index]!;

    const deleteUnderLock = Effect.gen(function* () {
      const descendants = yield* inspectDescendantsInDb(sql, threadId).pipe(
        NodeSqliteClient.readOnly,
      );
      if (descendants.blockedByLiveDescendant) {
        return { committed: false as const, cascadeIds: [] as ReadonlyArray<ThreadId> };
      }
      const cascadeIds = descendants.cascadedIds;

      const doCommit = Effect.gen(function* () {
        const groupIds = [threadId, ...cascadeIds];
        const preCounts = yield* measureContentRowsForThreads(sql, groupIds).pipe(
          NodeSqliteClient.readOnly,
        );
        const now = yield* DateTime.now;
        const commandId = CommandId.make(
          `fork:prune-top-level:${DateTime.toEpochMillis(plan.now)}:${index}:${threadId}`,
        );
        const deletion = yield* buildDeletionPlanForGroup({
          projectionStore,
          idAllocator,
          commandId,
          threadId,
          cascadeIds,
          now,
        });

        const committed = yield* eventSink.commitCommand({
          commandId,
          threadId,
          commandType: "thread.delete",
          acceptedAt: now,
          targetThreadIds: groupIds,
          allowedOnSealed: true,
          onlyIf: canPruneTopLevelThreadInTransaction(
            sql,
            threadId,
            cascadeIds,
            plan.now,
            plan.idleDays,
            plan.includePinned,
            holdTables,
            plan.verifiedTargets,
          ),
          events: deletion.events,
          // Offline mode has no EffectWorker running, so it purges and cleans attachments directly
          // instead of leaving pending runtime teardown effects in the outbox.
          effects: deps.mode === "online" ? deletion.effects : [],
          cancelUnsettledEffects: {
            threadIds: groupIds,
            effectTypes: DELETION_CANCELLED_EFFECT_TYPES,
            reason: "Thread pruned after idle retention period.",
          },
        });

        if (!committed.committed) {
          return { committed: false as const, cascadeIds: [] as ReadonlyArray<ThreadId> };
        }

        // Clean up any stopped/error provider session bindings so deleted threads never linger as
        // shared-session representatives.
        yield* sql`
          DELETE FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id IN ${sql.in(groupIds)}
        `;

        // Sync legacy projection_threads.deleted_at if a legacy row still exists.
        const deletedAtIso = DateTime.formatIso(now);
        yield* sql`
          UPDATE projection_threads
          SET deleted_at = ${deletedAtIso}
          WHERE thread_id IN ${sql.in(groupIds)} AND deleted_at IS NULL
        `;

        return {
          committed: true as const,
          cascadeIds,
          preCounts,
          attachmentIds: deletion.attachmentIds,
        };
      });

      if (deps.threadCommands === undefined) {
        return yield* doCommit;
      }
      // Lock order matches Orchestrator: deletion lock -> parent -> cascaded children (parent before child).
      return yield* cascadeIds.reduceRight(
        (locked, cascadeId) => deps.threadCommands!.withLock(cascadeId, locked),
        doCommit,
      );
    });

    const outcome =
      deps.threadCommands === undefined
        ? yield* deleteUnderLock
        : yield* deps.threadCommands.withDeletionLock(
            deps.threadCommands.withLock(threadId, deleteUnderLock),
          );

    if (!outcome.committed) {
      skippedThreadCount += 1;
      continue;
    }

    const groupIds = [threadId, ...outcome.cascadeIds];
    prunedThreadCount += 1;
    cascadedChildCount += outcome.cascadeIds.length;
    for (const table of TOP_LEVEL_CONTENT_TABLES) {
      preTotalRows[table] += outcome.preCounts[table];
    }
    deletedGroupIds.push(...outcome.cascadeIds, threadId);

    if (deps.mode === "offline" && outcome.attachmentIds.length > 0) {
      offlineAttachmentsToClean.push({
        threadIds: groupIds,
        attachmentIds: outcome.attachmentIds,
      });
    }

    if (Duration.toMillis(threadPause) > 0) {
      yield* Effect.sleep(threadPause);
    }
  }

  if (deletedGroupIds.length > 0) {
    if (deps.mode === "online") {
      if (deps.waitForCleanupEffects !== false) {
        yield* waitForThreadCleanupEffects(sql, deletedGroupIds);
      }
    } else if (deps.attachmentsDir !== undefined && offlineAttachmentsToClean.length > 0) {
      for (const batch of offlineAttachmentsToClean) {
        const referenced = new Set<string>();
        for (const id of batch.threadIds) {
          const kept = yield* projectionStore.getThreadAttachmentIds(id, {
            includeShownByLiveFork: true,
          });
          for (const attachmentId of kept) referenced.add(attachmentId);
        }
        yield* cleanupOfflineAttachments(
          deps.attachmentsDir,
          batch.attachmentIds.filter((id) => !referenced.has(id)),
        );
      }
    }

    // Ensure every deleted thread (and any deleted run-fork source it unlocked) is purged now
    // before reclaiming database space.
    for (const id of deletedGroupIds) {
      const [statusRow] = yield* sql<{ readonly title: string }>`
        SELECT title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${id} AND deleted_at IS NOT NULL
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      if (
        statusRow !== undefined &&
        statusRow.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
      ) {
        yield* projectionMaintenance.purgeDeletedThread(id);
      }
    }
  }

  const postTotalRows = yield* measureContentRowsForThreads(sql, deletedGroupIds).pipe(
    NodeSqliteClient.readOnly,
  );
  const rows = emptyContentRows();
  let purgedRowCount = 0;
  for (const table of TOP_LEVEL_CONTENT_TABLES) {
    const cleared = Math.max(0, preTotalRows[table] - postTotalRows[table]);
    rows[table] = cleared;
    purgedRowCount += cleared;
  }

  const reclaim =
    prunedThreadCount > 0
      ? yield* reclaimFreelistPages(sql, {
          deadlineNanos: deps.mode === "online" ? deps.reclaimDeadlineNanos : undefined,
          pauseBetweenBatches:
            deps.pauseBetweenReclaimBatches ??
            (deps.mode === "online" ? ONLINE_RECLAIM_PAUSE : Duration.zero),
        })
      : {
          incrementalVacuum:
            ((yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`)[0]?.auto_vacuum ??
              0) === 2,
          reclaimedPages: 0,
          reclaimedBytes: 0,
          remainingFreelistPages:
            (yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`)[0]
              ?.freelist_count ?? 0,
          checkpointed: false,
        };

  const usedBytesAfter = yield* readUsedBytes.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const fileBytesAfter = yield* readFileSizeOrNull(deps.dbPath);

  return {
    prunedThreadCount,
    cascadedChildCount,
    skippedThreadCount,
    purgedRowCount,
    rows,
    usedBytesBefore,
    usedBytesAfter,
    fileBytesBefore,
    fileBytesAfter,
    reclaim,
  } satisfies TopLevelThreadPruneResult;
});
