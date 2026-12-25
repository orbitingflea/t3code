import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isServerOwnershipHeld } from "../../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";
import {
  ensureSealedWorkerThreadsSchema,
  getPrunedWorkerRecord,
  hasPrunedWorkerLedgerTable,
} from "./sealedWorkerThreads.ts";
import {
  buildContentTableSizeExpressions,
  buildPostOrderThreadDag,
  hasCommonActivePayloadHold,
  hasScheduledTaskHold,
  LOCK_HANDOFF_PAUSE,
  normalizeIdleDays,
  orderPlannedThreadIds,
  readScheduledTasksSchemaInfo,
  readThreadDagRows,
  readThreadIdleState,
  readUsedBytes,
  tryAcquireOfflineServerOwnership,
  type ScheduledTasksSchemaInfo,
  type ThreadDagRow,
} from "./threadPruneCore.ts";
import { isThreadInRecovery } from "./threadRecoveryCheck.ts";
import { isThreadVerifiedAtSequence, type VerifiedPruneTargets } from "./verifiedPruneTargets.ts";

export const DEFAULT_WORKER_THREAD_IDLE_DAYS = 7;

/**
 * The transcript of a worker thread. The thread row, runs, run attempts, subagent records, provider
 * and checkpoint records, and pull request links stay, so lists, parents, and usage still read them.
 */
export const WORKER_CONTENT_TABLES = [
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_runtime_requests",
] as const;
type WorkerContentTable = (typeof WORKER_CONTENT_TABLES)[number];
export type WorkerContentRows = Readonly<Record<WorkerContentTable, number>>;

export class WorkerThreadPruneOwnershipError extends Schema.TaggedError<WorkerThreadPruneOwnershipError>()(
  "WorkerThreadPruneOwnershipError",
  {
    reason: Schema.Literals(["live_server_required", "incompatible_live_server"]),
    statePath: Schema.String,
  },
) {
  override get message(): string {
    return this.reason === "live_server_required"
      ? `No live T3 Code server with sealed-pruned-worker support is running for ${this.statePath}. Start or restart the server, or omit --require-live-server for an offline prune.`
      : `The running T3 Code server for ${this.statePath} does not advertise sealed-pruned-worker support (sealedPrunedWorkers: true). Restart the server on the current build before pruning worker threads.`;
  }
}

interface WorkerThreadPruneOptions {
  readonly idleDays?: number;
  readonly verifiedTargets?: VerifiedPruneTargets;
}

interface WorkerThreadPrunePlan {
  readonly now: DateTime.Utc;
  readonly idleDays: number;
  readonly verifiedTargets?: VerifiedPruneTargets;
  readonly workerThreadCount: number;
  /** Idle workers that keep their transcript because recovery, holds, schedules, a child, or a fork reads it. */
  readonly keptThreadCount: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly rows: WorkerContentRows;
  /** Bytes of the rows' own values; index entries and page slack free more. */
  readonly rowBytes: number;
}

interface WorkerThreadPruneResult {
  readonly prunedThreadCount: number;
  /** Planned threads whose transcript the check at delete time kept. */
  readonly skippedThreadCount: number;
  readonly rows: WorkerContentRows;
  readonly usedBytesBefore: number;
  readonly usedBytesAfter: number;
  /** A running server returns freed pages to disk only in incremental auto_vacuum mode. */
  readonly incrementalVacuum: boolean;
}

const emptyRows = (): Record<WorkerContentTable, number> =>
  Object.fromEntries(WORKER_CONTENT_TABLES.map((table) => [table, 0])) as Record<
    WorkerContentTable,
    number
  >;

/** Verifies a live Slice-1 server holds the ownership lock and advertises sealedPrunedWorkers: true. */
export const verifyLiveSlice1Server = Effect.fn("WorkerThreadPrune.verifyLiveSlice1Server")(
  function* (serverRuntimeStatePath: string) {
    if (!isServerOwnershipHeld(serverRuntimeStatePath)) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "live_server_required",
        statePath: serverRuntimeStatePath,
      });
    }
    const state = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
    if (Option.isNone(state)) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "live_server_required",
        statePath: serverRuntimeStatePath,
      });
    }
    if (state.value.sealedPrunedWorkers !== true) {
      return yield* new WorkerThreadPruneOwnershipError({
        reason: "incompatible_live_server",
        statePath: serverRuntimeStatePath,
      });
    }
  },
);

/**
 * Ownership fence for non-dry-run pruning:
 * - `--require-live-server`: verifies a live Slice-1 server initially and before each transaction.
 * - Otherwise: acquires the exclusive offline lock (clearing any stale owned server-runtime.json)
 *   for the full prune run, or if busy falls back to verifying the live Slice-1 server.
 */
export const withPruneOwnershipFence = <A, E, R>(
  options: {
    readonly serverRuntimeStatePath: string;
    readonly requireLiveServer: boolean;
  },
  body: (context: {
    readonly mode: "live" | "offline";
    readonly beforeEachTransaction: Effect.Effect<
      void,
      WorkerThreadPruneOwnershipError,
      Effect.Services<ReturnType<typeof verifyLiveSlice1Server>>
    >;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { serverRuntimeStatePath, requireLiveServer } = options;
      if (requireLiveServer) {
        yield* verifyLiveSlice1Server(serverRuntimeStatePath);
        return yield* body({
          mode: "live",
          beforeEachTransaction: verifyLiveSlice1Server(serverRuntimeStatePath),
        });
      }
      if (yield* tryAcquireOfflineServerOwnership(serverRuntimeStatePath)) {
        return yield* body({
          mode: "offline",
          beforeEachTransaction: Effect.void,
        });
      }
      yield* verifyLiveSlice1Server(serverRuntimeStatePath);
      return yield* body({
        mode: "live",
        beforeEachTransaction: verifyLiveSlice1Server(serverRuntimeStatePath),
      });
    }),
  );

/** A T3-controlled worker is a live subagent thread started by T3 (not provider-native). */
const isLiveT3ControlledWorker = (row: ThreadDagRow): boolean =>
  row.deleted_at === null &&
  row.relationship_to_parent === "subagent" &&
  row.parent_thread_id !== null &&
  row.creation_source !== "provider";

function hasWorkerActiveHoldFromPayload(payloadJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!Predicate.isObject(parsed)) return true;
    const lineage = Predicate.isObject(parsed.lineage) ? parsed.lineage : null;
    if (
      lineage === null ||
      lineage.relationshipToParent !== "subagent" ||
      typeof lineage.parentThreadId !== "string" ||
      lineage.parentThreadId.length === 0
    ) {
      return true;
    }
    if (parsed.creationSource === "provider") return true;
    return hasCommonActivePayloadHold(parsed);
  } catch {
    return true;
  }
}

/** Single-thread base eligibility check (PK + indexed queries, zero table scans). */
const checkBaseWorkerEligibility = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
  options?: { readonly sealedOverride?: ReadonlySet<string> },
) {
  const isSealed =
    options?.sealedOverride !== undefined
      ? options.sealedOverride.has(threadId)
      : (yield* getPrunedWorkerRecord(sql, threadId)) !== null;
  if (isSealed) return { idle: false, eligible: false };

  const idleState = yield* readThreadIdleState(sql, threadId, now, idleDays);
  if (!idleState.idle) {
    return { idle: false, eligible: false };
  }

  if (hasWorkerActiveHoldFromPayload(idleState.payloadJson)) {
    return { idle: true, eligible: false };
  }

  const pendingMergeBack = yield* sql`
    SELECT 1
    FROM orchestration_v2_projection_context_transfers
    WHERE target_thread_id = ${threadId}
      AND status = 'pending'
      AND type = 'merge_back'
    LIMIT 1
  `;
  if (pendingMergeBack.length > 0) {
    return { idle: true, eligible: false };
  }

  return { idle: true, eligible: true };
});

/**
 * Two-query iterative TypeScript BFS over `fork_threads_parent_idx` and `fork_threads_fork_source_idx`,
 * traversing deleted intermediate tombstones to verify zero live unsealed descendants exist.
 */
const hasLiveUnsealedDescendant = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  sealedOverride?: ReadonlySet<string>,
) {
  const hasLedger = sealedOverride === undefined ? yield* hasPrunedWorkerLedgerTable(sql) : false;
  const visited = new Set<string>([threadId]);
  const queue: Array<string> = [threadId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const parentChildren = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND json_extract(payload_json, '$.lineage.parentThreadId') = ${currentId}
    `;
    const forkChildren = yield* sql<{
      readonly thread_id: string;
      readonly deleted_at: string | null;
    }>`
      SELECT thread_id, deleted_at
      FROM orchestration_v2_projection_threads
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
        AND json_extract(payload_json, '$.forkedFrom.threadId') = ${currentId}
    `;

    for (const child of [...parentChildren, ...forkChildren]) {
      if (visited.has(child.thread_id)) continue;
      visited.add(child.thread_id);
      if (child.deleted_at === null) {
        const childSealed =
          sealedOverride !== undefined
            ? sealedOverride.has(child.thread_id)
            : hasLedger &&
              (yield* sql`
                SELECT 1 FROM fork_pruned_worker_threads
                WHERE thread_id = ${child.thread_id}
                LIMIT 1
              `).length > 0;
        if (!childSealed) return true;
      }
      queue.push(child.thread_id);
    }
  }

  return false;
});

function hasLiveUnsealedDescendantInMemory(
  threadId: string,
  byId: ReadonlyMap<string, ThreadDagRow>,
  childrenOf: ReadonlyMap<string, ReadonlyArray<string>>,
  sealedSet: ReadonlySet<string>,
): boolean {
  const visited = new Set<string>([threadId]);
  const queue: Array<string> = [threadId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    for (const childId of childrenOf.get(currentId) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      const childRow = byId.get(childId);
      if (childRow !== undefined && childRow.deleted_at === null && !sealedSet.has(childId)) {
        return true;
      }
      queue.push(childId);
    }
  }
  return false;
}

/** Atomic single-thread eligibility check (`canPrune`) run inside BEGIN IMMEDIATE. */
const canPruneWorkerInTransaction = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  now: DateTime.Utc,
  idleDays: number,
  scheduledTasksSchema: ScheduledTasksSchemaInfo,
  verifiedTargets?: VerifiedPruneTargets,
) {
  if (!(yield* isThreadVerifiedAtSequence(sql, threadId, verifiedTargets))) return false;
  const base = yield* checkBaseWorkerEligibility(sql, threadId, now, idleDays);
  if (!base.eligible) return false;
  if (yield* hasLiveUnsealedDescendant(sql, threadId)) return false;
  if (yield* isThreadInRecovery(sql, threadId, now)) return false;
  if (yield* hasScheduledTaskHold(sql, threadId, scheduledTasksSchema, { includePaused: false })) {
    return false;
  }
  return true;
});

/**
 * Finds T3-controlled worker threads idle for `idleDays` (default 7) whose transcript nothing
 * still reads. Simulates each eligible `content_rows > 0` worker's seal in post-order across one
 * read snapshot so dry-run parent+child pairs match live prune.
 */
export const planWorkerThreadPrune = Effect.fn("WorkerThreadPrune.plan")(function* (
  options?: WorkerThreadPruneOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const idleDays = normalizeIdleDays(options?.idleDays, DEFAULT_WORKER_THREAD_IDLE_DAYS);
  const verifiedTargets = options?.verifiedTargets;
  const now = yield* DateTime.now;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const dagRows = yield* readThreadDagRows(sql);
        const { postOrder, byId, childrenOf } = buildPostOrderThreadDag(dagRows);
        const scheduledTasksSchema = yield* readScheduledTasksSchemaInfo(sql);

        const existingSealed = new Set<string>();
        if (yield* hasPrunedWorkerLedgerTable(sql)) {
          const sealedRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM fork_pruned_worker_threads
          `;
          for (const row of sealedRows) existingSealed.add(row.thread_id);
        }
        const simulatedSealed = new Set(existingSealed);
        const columns = yield* buildContentTableSizeExpressions(sql, WORKER_CONTENT_TABLES);

        let workerThreadCount = 0;
        let keptThreadCount = 0;
        const rows = emptyRows();
        let rowBytes = 0;
        const threadIds: Array<ThreadId> = [];

        for (const threadId of postOrder) {
          const row = byId.get(threadId);
          if (row === undefined || !isLiveT3ControlledWorker(row)) continue;
          workerThreadCount += 1;
          if (existingSealed.has(threadId)) continue;

          const base = yield* checkBaseWorkerEligibility(sql, threadId, now, idleDays, {
            sealedOverride: simulatedSealed,
          });
          if (!base.idle) continue;
          if (!(yield* isThreadVerifiedAtSequence(sql, threadId, verifiedTargets))) {
            continue;
          }
          const blocked =
            !base.eligible ||
            hasLiveUnsealedDescendantInMemory(threadId, byId, childrenOf, simulatedSealed) ||
            (yield* isThreadInRecovery(sql, threadId, now)) ||
            (yield* hasScheduledTaskHold(sql, threadId, scheduledTasksSchema, {
              includePaused: false,
            }));
          if (blocked) {
            keptThreadCount += 1;
            continue;
          }

          let threadRows = 0;
          let threadBytes = 0;
          const measuredCounts = emptyRows();
          for (const table of WORKER_CONTENT_TABLES) {
            const expr = columns.get(table);
            if (expr === undefined) continue;
            const [measured] = yield* sql<{
              readonly count: number;
              readonly bytes: number | null;
            }>`
              SELECT COUNT(*) AS count, SUM(${sql.literal(expr)}) AS bytes
              FROM ${sql(table)} WHERE thread_id = ${threadId}
            `;
            const count = measured?.count ?? 0;
            measuredCounts[table] = count;
            threadRows += count;
            threadBytes += measured?.bytes ?? 0;
          }
          if (threadRows > 0) {
            threadIds.push(ThreadId.make(threadId));
            simulatedSealed.add(threadId);
            for (const table of WORKER_CONTENT_TABLES) rows[table] += measuredCounts[table];
            rowBytes += threadBytes;
          }
        }

        return {
          now,
          idleDays,
          ...(verifiedTargets === undefined ? {} : { verifiedTargets }),
          workerThreadCount,
          keptThreadCount,
          threadIds,
          rows,
          rowBytes,
        } satisfies WorkerThreadPrunePlan;
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
});

export const prunePlannedThreads = Effect.fnUntraced(function* <R = never>(
  plan: WorkerThreadPrunePlan,
  beforeEachTransaction: Effect.Effect<void, WorkerThreadPruneOwnershipError, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureSealedWorkerThreadsSchema(sql);
  const usedBytesBefore = yield* readUsedBytes;
  const scheduledTasksSchema = yield* readScheduledTasksSchemaInfo(sql);
  const orderedIds = yield* orderPlannedThreadIds(sql, plan.threadIds);

  const rows = emptyRows();
  let prunedThreadCount = 0;
  let skippedThreadCount = 0;

  for (const threadId of orderedIds) {
    yield* beforeEachTransaction;
    const deleted = yield* sql.withTransaction(
      Effect.gen(function* () {
        if (
          !(yield* canPruneWorkerInTransaction(
            sql,
            threadId,
            plan.now,
            plan.idleDays,
            scheduledTasksSchema,
            plan.verifiedTargets,
          ))
        ) {
          return null;
        }
        const counts = emptyRows();
        let totalDeleted = 0;
        for (const table of WORKER_CONTENT_TABLES) {
          yield* sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`;
          // changes() leaves out the message search rows the delete trigger removes.
          const [result] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
          const count = result?.count ?? 0;
          counts[table] = count;
          totalDeleted += count;
        }
        if (totalDeleted === 0) {
          return null;
        }
        const prunedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT OR IGNORE INTO fork_pruned_worker_threads (thread_id, pruned_at)
          VALUES (${threadId}, ${prunedAt})
        `;
        yield* sql`
          DELETE FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = ${threadId}
        `;
        return counts;
      }),
    );
    yield* Effect.sleep(LOCK_HANDOFF_PAUSE);
    if (deleted === null) {
      skippedThreadCount += 1;
      continue;
    }
    prunedThreadCount += 1;
    for (const table of WORKER_CONTENT_TABLES) rows[table] += deleted[table];
  }

  const [mode] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  return {
    prunedThreadCount,
    skippedThreadCount,
    rows,
    usedBytesBefore,
    usedBytesAfter: yield* readUsedBytes,
    incrementalVacuum: mode?.auto_vacuum === 2,
  } satisfies WorkerThreadPruneResult;
});

/**
 * Deletes and permanently seals each planned worker's transcript in its own BEGIN IMMEDIATE
 * transaction after re-verifying all single-thread indexed eligibility checks.
 */
export const pruneWorkerThreads = Effect.fn("WorkerThreadPrune.prune")(function* (
  plan: WorkerThreadPrunePlan,
) {
  return yield* prunePlannedThreads(plan, Effect.void);
});
