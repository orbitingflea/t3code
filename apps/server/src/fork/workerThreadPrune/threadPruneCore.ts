import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import {
  clearPersistedServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../../serverRuntimeState.ts";
import { PROJECTION_RECOVERY_PREDICATES } from "./threadRecoveryCheck.ts";

// SQLite's busy handler sleeps up to 100 ms between tries, so a writer that waits on one
// transaction would otherwise keep missing the lock between back-to-back transactions.
export const LOCK_HANDOFF_PAUSE = Duration.millis(100);

export const IdleDaysSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const normalizeIdleDays = (idleDays: number | undefined, defaultDays: number): number => {
  const days = idleDays ?? defaultDays;
  if (!Number.isInteger(days) || days < 1) {
    throw new RangeError(`idleDays must be an integer >= 1 (received ${String(days)}).`);
  }
  return days;
};

export const emptyContentRows = <T extends string>(tables: ReadonlyArray<T>): Record<T, number> =>
  Object.fromEntries(tables.map((table) => [table, 0])) as Record<T, number>;

export const formatMiB = (bytes: number): string => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

export type ThreadDagRow = {
  readonly thread_id: string;
  readonly deleted_at: string | null;
  readonly parent_thread_id: string | null;
  readonly relationship_to_parent: string | null;
  readonly creation_source: string | null;
  readonly fork_source_thread_id: string | null;
  readonly side_chat: number | null;
  readonly workflow_step: number | null;
  readonly has_delegated_from: number;
};

export interface ScheduledTasksSchemaInfo {
  readonly hasTable: boolean;
  readonly hasPendingOutcomeColumn: boolean;
}

export const readThreadDagRows = (sql: SqlClient.SqlClient) =>
  sql<ThreadDagRow>`
    SELECT
      thread_id,
      deleted_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END AS relationship_to_parent,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.creationSource') END AS creation_source,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END AS fork_source_thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END AS side_chat,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END AS workflow_step,
      CASE WHEN json_valid(payload_json) AND json_extract(payload_json, '$.delegatedFrom') IS NOT NULL THEN 1 ELSE 0 END AS has_delegated_from
    FROM orchestration_v2_projection_threads
    ORDER BY thread_id ASC
  `;

function prepareOrderedDagRows(rows: ReadonlyArray<ThreadDagRow>): {
  readonly byId: Map<string, ThreadDagRow>;
  readonly orderedRows: ReadonlyArray<ThreadDagRow>;
} {
  const byId = new Map<string, ThreadDagRow>();
  let orderedAndUnique = true;
  let prevId: string | undefined;
  for (const row of rows) {
    const id = row.thread_id;
    if (prevId !== undefined && id <= prevId) {
      orderedAndUnique = false;
    }
    prevId = id;
    byId.set(id, row);
  }
  if (orderedAndUnique) {
    return { byId, orderedRows: rows };
  }
  const sortedIds = [...byId.keys()].sort();
  return { byId, orderedRows: sortedIds.map((id) => byId.get(id)!) };
}

function pushEdge(map: Map<string, Array<string>>, ancestor: string | null, child: string): void {
  if (ancestor === null || ancestor === child) return;
  let list = map.get(ancestor);
  if (list === undefined) {
    list = [];
    map.set(ancestor, list);
  }
  list.push(child);
}

function computePostOrder(
  orderedRows: ReadonlyArray<ThreadDagRow>,
  pushChildrenDescending: (current: string, visitChild: (child: string) => void) => void,
): ReadonlyArray<string> {
  const visited = new Set<string>();
  const expanded = new Set<string>();
  const postOrder: Array<string> = [];
  const stack: Array<string> = [];
  const pushIfUnseen = (child: string) => {
    if (!visited.has(child) && !expanded.has(child)) {
      stack.push(child);
    }
  };

  for (const row of orderedRows) {
    const rootId = row.thread_id;
    if (visited.has(rootId)) continue;
    stack.push(rootId);
    while (stack.length > 0) {
      const current = stack[stack.length - 1]!;
      if (expanded.has(current)) {
        stack.pop();
        if (!visited.has(current)) {
          visited.add(current);
          postOrder.push(current);
        }
        continue;
      }
      expanded.add(current);
      pushChildrenDescending(current, pushIfUnseen);
    }
  }

  return postOrder;
}

/**
 * Computes iterative post-order over all rows in `orchestration_v2_projection_threads`
 * (including deleted tombstones) with a single combined adjacency map.
 */
export function buildPostOrderThreadDag(rows: ReadonlyArray<ThreadDagRow>): {
  readonly postOrder: ReadonlyArray<string>;
  readonly byId: ReadonlyMap<string, ThreadDagRow>;
  readonly childrenOf: ReadonlyMap<string, ReadonlyArray<string>>;
} {
  const { byId, orderedRows } = prepareOrderedDagRows(rows);
  const childrenOf = new Map<string, Array<string>>();

  for (const row of orderedRows) {
    pushEdge(childrenOf, row.parent_thread_id, row.thread_id);
    if (row.fork_source_thread_id !== row.parent_thread_id) {
      pushEdge(childrenOf, row.fork_source_thread_id, row.thread_id);
    }
  }

  const postOrder = computePostOrder(orderedRows, (current, visitChild) => {
    const children = childrenOf.get(current);
    if (children === undefined) return;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      visitChild(children[i]!);
    }
  });

  return { postOrder, byId, childrenOf };
}

/**
 * Computes iterative post-order over all rows in `orchestration_v2_projection_threads`
 * with separate parent and fork adjacency maps for top-level cascade planning.
 */
export function buildSplitPostOrderThreadDag(rows: ReadonlyArray<ThreadDagRow>): {
  readonly postOrder: ReadonlyArray<string>;
  readonly byId: ReadonlyMap<string, ThreadDagRow>;
  readonly parentChildrenOf: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly forkChildrenOf: ReadonlyMap<string, ReadonlyArray<string>>;
} {
  const { byId, orderedRows } = prepareOrderedDagRows(rows);
  const parentChildrenOf = new Map<string, Array<string>>();
  const forkChildrenOf = new Map<string, Array<string>>();

  for (const row of orderedRows) {
    pushEdge(parentChildrenOf, row.parent_thread_id, row.thread_id);
    pushEdge(forkChildrenOf, row.fork_source_thread_id, row.thread_id);
  }

  const postOrder = computePostOrder(orderedRows, (current, visitChild) => {
    const parents = parentChildrenOf.get(current);
    const forks = forkChildrenOf.get(current);
    let pi = parents === undefined ? -1 : parents.length - 1;
    let fi = forks === undefined ? -1 : forks.length - 1;
    while (pi >= 0 || fi >= 0) {
      let child: string;
      if (fi < 0 || (pi >= 0 && parents![pi]! > forks![fi]!)) {
        child = parents![pi]!;
        pi -= 1;
      } else if (pi < 0 || forks![fi]! > parents![pi]!) {
        child = forks![fi]!;
        fi -= 1;
      } else {
        child = parents![pi]!;
        pi -= 1;
        fi -= 1;
      }
      visitChild(child);
    }
  });

  return { postOrder, byId, parentChildrenOf, forkChildrenOf };
}

export const orderPlannedThreadIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  plannedIds: ReadonlyArray<ThreadId>,
) {
  if (plannedIds.length <= 1) {
    return [...plannedIds];
  }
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

export function hasCommonActivePayloadHold(parsed: Readonly<Record<string, unknown>>): boolean {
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
  return false;
}

/**
 * Checks whether a single live thread has no open runs and has been idle for at least `idleDays`
 * across thread creation, runs, provider turns, turn items, and messages.
 */
export const readThreadIdleState = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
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
    return { idle: false as const };
  }

  const openRunRows = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND status NOT IN ${sql.in(PROJECTION_RECOVERY_PREDICATES.terminalRunStatuses)}
    LIMIT 1
  `;
  if (openRunRows.length > 0) {
    return { idle: false as const };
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
    return { idle: false as const };
  }

  return { idle: true as const, payloadJson: threadRow.payload_json };
});

export const readScheduledTasksSchemaInfo = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const table = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'scheduled_tasks'
  `;
  if (table.length === 0) {
    return { hasTable: false, hasPendingOutcomeColumn: false } satisfies ScheduledTasksSchemaInfo;
  }
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('scheduled_tasks')
  `;
  return {
    hasTable: true,
    hasPendingOutcomeColumn: columns.some((col) => col.name === "pending_outcome_thread_id"),
  } satisfies ScheduledTasksSchemaInfo;
});

export const hasScheduledTaskHold = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  info: ScheduledTasksSchemaInfo,
  options: { readonly includePaused: boolean },
) {
  if (!info.hasTable) return false;
  const matched = options.includePaused
    ? yield* sql`
        SELECT 1 FROM scheduled_tasks
        WHERE thread_id IS NOT NULL
          AND thread_id = ${threadId}
        LIMIT 1
      `
    : yield* sql`
        SELECT 1 FROM scheduled_tasks
        WHERE thread_id IS NOT NULL
          AND thread_id = ${threadId}
          AND (enabled = 1 OR last_run_status = 'running')
        LIMIT 1
      `;
  if (matched.length > 0) return true;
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

export const readExistingTables = Effect.fnUntraced(function* <T extends string>(
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<T>,
) {
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name IN ${sql.in(tables)}
  `;
  const existing = new Set(rows.map((row) => row.name));
  return tables.filter((table) => existing.has(table));
});

export const buildContentTableSizeExpressions = Effect.fnUntraced(function* <T extends string>(
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<T>,
) {
  const existing = yield* readExistingTables(sql, tables);
  const expressions = new Map<T, string>();
  for (const table of existing) {
    const info = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${table})
    `;
    expressions.set(
      table,
      info.map(({ name }) => `COALESCE(LENGTH(CAST("${name}" AS BLOB)), 0)`).join(" + "),
    );
  }
  return expressions;
});

export const readUsedBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [pages] = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
  const [free] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const [size] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  return ((pages?.page_count ?? 0) - (free?.freelist_count ?? 0)) * (size?.page_size ?? 0);
});

/**
 * Attempts to hold the exclusive offline server lock in the current scope, clearing any stale
 * persisted owner state on success. Returns `false` if a live server already holds the lock.
 */
export const tryAcquireOfflineServerOwnership = Effect.fnUntraced(function* (
  serverRuntimeStatePath: string,
) {
  const acquiredOffline = yield* holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.as(true),
    Effect.catchTags({
      ServerAlreadyRunningError: () => Effect.succeed(false),
    }),
  );
  if (!acquiredOffline) return false;
  const previous = yield* readPersistedServerRuntimeState(serverRuntimeStatePath);
  if (Option.isSome(previous) && previous.value.ownerId !== undefined) {
    yield* clearPersistedServerRuntimeState(serverRuntimeStatePath);
  }
  return true;
});
