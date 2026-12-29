import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  hasCommonActivePayloadHold,
  hasScheduledTaskHold,
  readScheduledTasksSchemaInfo,
  readThreadIdleState,
  type ScheduledTasksSchemaInfo,
  type ThreadDagRow,
} from "../workerThreadPrune/threadPruneCore.ts";
import { isThreadInRecovery } from "../workerThreadPrune/threadRecoveryCheck.ts";
import {
  isThreadVerifiedAtSequence,
  type VerifiedPruneTargets,
} from "../workerThreadPrune/verifiedPruneTargets.ts";

interface HoldTablesInfo {
  readonly scheduledTasks: ScheduledTasksSchemaInfo;
  readonly hasPendingSettleScriptsTable: boolean;
  readonly hasWorkflowStepsTable: boolean;
}

export const isLiveTopLevelThread = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.relationship_to_parent !== "subagent" &&
  row.side_chat !== 1 &&
  row.workflow_step !== 1 &&
  row.has_delegated_from === 0;

const isLiveCascadedChild = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.parent_thread_id !== null &&
  row.workflow_step !== 1 &&
  row.has_delegated_from === 0 &&
  (row.relationship_to_parent === "subagent" || row.side_chat === 1);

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

    if (hasCommonActivePayloadHold(parsed)) return true;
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

export const readHoldTablesInfo = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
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

const hasPendingExtraTableHold = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  info: HoldTablesInfo,
) {
  if (yield* hasScheduledTaskHold(sql, threadId, info.scheduledTasks, { includePaused: true })) {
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
export const checkSingleThreadEligibility = Effect.fnUntraced(function* (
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
  const idleState = yield* readThreadIdleState(sql, threadId, now, idleDays);
  if (!idleState.idle) {
    return { idle: false, eligible: false };
  }

  const nowMs = DateTime.toEpochMillis(now);
  if (
    hasThreadActiveHoldFromPayload(idleState.payloadJson, nowMs, {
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
export function inspectDescendantsInMemory(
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

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head]!;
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
export const inspectDescendantsInDb = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  rootId: string,
) {
  const visited = new Set<string>([rootId]);
  const cascadeReachable = new Set<string>([rootId]);
  const cascadedIds: Array<ThreadId> = [];
  const queue: Array<string> = [rootId];

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head]!;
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

/**
 * Matches `ProjectionMaintenance`'s `shownThreads` rule using `fork_threads_fork_source_idx`:
 * returns true if a deleted ancestor (or a deleted run-fork descendant of it) is still displayed
 * by a live run fork or a pending merge-back to a live target outside `excludedIds`.
 */
const isStillShownOutside = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ancestorId: string,
  excludedIds: ReadonlySet<string>,
) {
  const visited = new Set<string>([ancestorId]);
  const queue: Array<string> = [ancestorId];

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head]!;
    const mergeTargets = yield* sql<{ readonly target_thread_id: string }>`
      SELECT transfer.target_thread_id
      FROM orchestration_v2_projection_context_transfers AS transfer
      JOIN orchestration_v2_projection_threads AS target
        ON target.thread_id = transfer.target_thread_id
      WHERE transfer.source_thread_id = ${currentId}
        AND transfer.type = 'merge_back'
        AND transfer.status = 'pending'
        AND target.deleted_at IS NULL
    `;
    if (mergeTargets.some((row) => !excludedIds.has(row.target_thread_id))) {
      return true;
    }

    const runForks = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
        AND json_extract(payload_json, '$.forkedFrom.threadId') = ${currentId}
        AND json_extract(payload_json, '$.forkedFrom.type') = 'run'
    `;
    for (const child of runForks) {
      if (excludedIds.has(child.thread_id) || visited.has(child.thread_id)) continue;
      if (child.deleted_at === null) return true;
      visited.add(child.thread_id);
      queue.push(child.thread_id);
    }
  }

  return false;
});

/**
 * Finds deleted run-fork ancestors whose transcript purge would actually be unlocked by deleting
 * `excludedIds`. Ancestors still shown by another live fork or pending merge-back stay untouched.
 */
const readUnlockedDeletedRunForkAncestors = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  startIds: ReadonlyArray<string>,
  excludedIds: ReadonlySet<string>,
) {
  const visited = new Set<string>(startIds);
  const queue = [...startIds];
  const unlockedAncestors: Array<string> = [];

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head]!;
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
    if (row.source_deleted_at === null) {
      if (excludedIds.has(row.source_id)) {
        queue.push(row.source_id);
      }
      continue;
    }
    if (yield* isStillShownOutside(sql, row.source_id, excludedIds)) {
      continue;
    }
    unlockedAncestors.push(row.source_id);
    queue.push(row.source_id);
  }

  return unlockedAncestors;
});

// Pending merge-backs and active subagents are not serialized by EffectOutbox FIFO,
// so keep forks until those holds on deleted run-fork ancestors clear.
export const hasNonOutboxHeldDeletedRunForkAncestor = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  startIds: ReadonlyArray<string>,
  excludedIds: ReadonlySet<string> = new Set(startIds),
) {
  if (startIds.length === 0) return false;
  const visited = new Set<string>(startIds);
  const queue = [...startIds];
  const deletedAncestors: Array<string> = [];

  for (let head = 0; head < queue.length; head += 1) {
    const currentId = queue[head]!;
    const rows = yield* sql<{
      readonly source_id: string | null;
      readonly source_deleted_at: string | null;
    }>`
      SELECT
        src.thread_id AS source_id,
        src.deleted_at AS source_deleted_at
      FROM orchestration_v2_projection_threads AS fork
      JOIN orchestration_v2_projection_threads AS src
        ON src.thread_id = CASE WHEN json_valid(fork.payload_json)
          THEN CASE WHEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
          ELSE (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = fork.thread_id
          ) END
      WHERE fork.thread_id = ${currentId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined || row.source_id === null || visited.has(row.source_id)) continue;
    visited.add(row.source_id);
    if (row.source_deleted_at === null) {
      if (excludedIds.has(row.source_id)) {
        queue.push(row.source_id);
      }
      continue;
    }
    deletedAncestors.push(row.source_id);
    queue.push(row.source_id);
  }

  if (deletedAncestors.length === 0) return false;
  const excludedList = [...excludedIds];
  const notExcluded = (column: string) =>
    excludedList.length === 0
      ? sql`1 = 1`
      : sql`${sql.literal(column)} NOT IN ${sql.in(excludedList)}`;

  const held = yield* sql`
    WITH RECURSIVE merge_back_shown(thread_id) AS (
      SELECT transfer.source_thread_id
      FROM orchestration_v2_projection_context_transfers AS transfer
      JOIN orchestration_v2_projection_threads AS target
        ON target.thread_id = transfer.target_thread_id
      WHERE transfer.type = 'merge_back'
        AND transfer.status = 'pending'
        AND target.deleted_at IS NULL
        AND ${notExcluded("target.thread_id")}
      UNION
      SELECT CASE WHEN json_valid(fork.payload_json)
        THEN CASE WHEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
          THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
        ELSE (
          SELECT transfer.source_thread_id
          FROM orchestration_v2_projection_context_transfers AS transfer
          WHERE transfer.type = 'fork' AND transfer.target_thread_id = fork.thread_id
        ) END
      FROM merge_back_shown
      JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = merge_back_shown.thread_id
    )
    SELECT 1
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.thread_id IN ${sql.in(deletedAncestors)}
      AND thread.deleted_at IS NOT NULL
      AND (
        thread.thread_id IN (SELECT thread_id FROM merge_back_shown WHERE thread_id IS NOT NULL)
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
            AND ${notExcluded("parent.thread_id")}
        )
      )
    LIMIT 1
  `;
  return held.length > 0;
});

export const areDeletedRunForkAncestorsVerified = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  startIds: ReadonlyArray<string>,
  verifiedTargets: VerifiedPruneTargets | undefined,
  excludedIds: ReadonlySet<string> = new Set(startIds),
) {
  if (verifiedTargets === undefined) return true;
  const unlockedAncestors = yield* readUnlockedDeletedRunForkAncestors(sql, startIds, excludedIds);
  for (const ancestorId of unlockedAncestors) {
    if (!(yield* isThreadVerifiedAtSequence(sql, ancestorId, verifiedTargets))) {
      return false;
    }
  }
  return true;
});

export const checkCascadedChildren = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  childIds: ReadonlyArray<ThreadId>,
  now: DateTime.Utc,
  idleDays: number,
  includePinned: boolean,
  holdTables: HoldTablesInfo,
  verifiedTargets?: VerifiedPruneTargets,
) {
  for (const childId of childIds) {
    if (!(yield* isThreadVerifiedAtSequence(sql, childId, verifiedTargets))) {
      return "unverified" as const;
    }
    const childCheck = yield* checkSingleThreadEligibility(sql, childId, now, idleDays, {
      includePinned,
      expectTopLevel: false,
      holdTables,
    });
    if (!childCheck.eligible) return "blocked" as const;
  }
  return "ok" as const;
});

/**
 * Atomic in-transaction safety verification for removing a top-level thread and its exact cascaded
 * children. Runs inside BEGIN IMMEDIATE so concurrent runs, forks, schedules, or holds cannot slip
 * through between planning and commit.
 */
export const canPruneTopLevelThreadInTransaction = Effect.fnUntraced(function* (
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

  if (
    (yield* checkCascadedChildren(
      sql,
      descendants.cascadedIds,
      now,
      idleDays,
      includePinned,
      holdTables,
      verifiedTargets,
    )) !== "ok"
  ) {
    return false;
  }

  if (yield* hasNonOutboxHeldDeletedRunForkAncestor(sql, [threadId, ...descendants.cascadedIds])) {
    return false;
  }

  return yield* areDeletedRunForkAncestorsVerified(
    sql,
    [threadId, ...descendants.cascadedIds],
    verifiedTargets,
  );
});
