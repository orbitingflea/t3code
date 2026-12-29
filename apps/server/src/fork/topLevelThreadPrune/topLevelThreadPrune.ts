import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import {
  parseAttachmentFileExtension,
  removeAttachmentFiles,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../../orchestration-v2/ThreadDeletion.ts";
import { ensureSealedWorkerThreadsSchema } from "../workerThreadPrune/sealedWorkerThreads.ts";
import {
  buildContentTableSizeExpressions,
  buildSplitPostOrderThreadDag,
  emptyContentRows,
  LOCK_HANDOFF_PAUSE,
  normalizeIdleDays,
  orderPlannedThreadIds,
  readExistingTables,
  readThreadDagRows,
  readUsedBytes,
} from "../workerThreadPrune/threadPruneCore.ts";
import {
  isThreadVerifiedAtSequence,
  type VerifiedPruneTargets,
} from "../workerThreadPrune/verifiedPruneTargets.ts";
import {
  areDeletedRunForkAncestorsVerified,
  canPruneTopLevelThreadInTransaction,
  checkCascadedChildren,
  checkSingleThreadEligibility,
  inspectDescendantsInDb,
  inspectDescendantsInMemory,
  isLiveTopLevelThread,
  readHoldTablesInfo,
} from "./topLevelThreadPruneEligibility.ts";

export const DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS = 7;

const RECLAIM_BATCH_PAGES = 256;
const ONLINE_RECLAIM_PAUSE = Duration.millis(25);
const ONLINE_EFFECT_DRAIN_TIMEOUT_NANOS = Duration.toNanosUnsafe(Duration.seconds(15));

const DELETION_CANCELLED_EFFECT_TYPES = [
  "provider-runtime.continue",
  "thread-title.generate",
  "provider-turn.start",
  "provider-turn.restart",
  "provider-thread.rollback",
] as const;

export const TOP_LEVEL_CONTENT_TABLES = ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES;
type TopLevelContentTable = (typeof TOP_LEVEL_CONTENT_TABLES)[number];
type TopLevelContentRows = Readonly<Record<TopLevelContentTable, number>>;

export interface TopLevelThreadPrunePlan {
  readonly now: DateTime.Utc;
  readonly idleDays: number;
  readonly includePinned: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
  readonly topLevelThreadCount: number;
  readonly keptThreadCount: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly cascadedChildCount: number;
  readonly rows: TopLevelContentRows;
  readonly rowBytes: number;
}

export const serializeTopLevelPrunePlan = (plan: TopLevelThreadPrunePlan) => ({
  now: DateTime.formatIso(plan.now),
  idleDays: plan.idleDays,
  includePinned: plan.includePinned,
  topLevelThreadCount: plan.topLevelThreadCount,
  keptThreadCount: plan.keptThreadCount,
  candidateThreadCount: plan.threadIds.length,
  cascadedChildCount: plan.cascadedChildCount,
  rows: { ...plan.rows },
  rowBytes: plan.rowBytes,
});

export const planTopLevelThreadPrune = Effect.fn("TopLevelThreadPrune.plan")(function* (options?: {
  readonly idleDays?: number;
  readonly includePinned?: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
}) {
  const sql = yield* SqlClient.SqlClient;
  const idleDays = normalizeIdleDays(options?.idleDays, DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS);
  const includePinned = options?.includePinned ?? false;
  const verifiedTargets = options?.verifiedTargets;
  const now = yield* DateTime.now;

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const dagRows = yield* readThreadDagRows(sql);
        const { postOrder, byId, parentChildrenOf, forkChildrenOf } =
          buildSplitPostOrderThreadDag(dagRows);
        const holdTables = yield* readHoldTablesInfo(sql);
        const columns = yield* buildContentTableSizeExpressions(sql, TOP_LEVEL_CONTENT_TABLES);

        const simulatedDeleted = new Set<string>();
        let topLevelThreadCount = 0;
        let keptThreadCount = 0;
        let cascadedChildCount = 0;
        const rows = emptyContentRows(TOP_LEVEL_CONTENT_TABLES);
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
          if (!(yield* isThreadVerifiedAtSequence(sql, threadId, verifiedTargets))) continue;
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

          const childStatus = yield* checkCascadedChildren(
            sql,
            descendants.cascadedIds,
            now,
            idleDays,
            includePinned,
            holdTables,
            verifiedTargets,
          );
          if (childStatus === "unverified") continue;
          if (childStatus === "blocked") {
            keptThreadCount += 1;
            continue;
          }

          const groupIds = [ThreadId.make(threadId), ...descendants.cascadedIds];
          const excludedIds = new Set<string>([...simulatedDeleted, ...groupIds]);
          if (
            !(yield* areDeletedRunForkAncestorsVerified(
              sql,
              groupIds,
              verifiedTargets,
              excludedIds,
            ))
          ) {
            continue;
          }
          for (const [table, expr] of columns) {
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

export const reclaimFreelistPages = Effect.fn("TopLevelThreadPrune.reclaimFreelistPages")(
  function* (
    sql: SqlClient.SqlClient,
    options?: {
      readonly reclaim?: boolean;
      readonly deadlineNanos?: bigint | undefined;
      readonly pauseBetweenBatches?: Duration.Duration;
      readonly checkpoint?: boolean;
    },
  ) {
    const readFreelist = sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`.pipe(
      Effect.map((rows) => rows[0]?.freelist_count ?? 0),
    );
    const [modeRow] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
    const [sizeRow] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
    const pageSize = sizeRow?.page_size ?? 0;
    const incrementalVacuum = modeRow?.auto_vacuum === 2;
    let remaining = yield* readFreelist;

    if (!incrementalVacuum || options?.reclaim === false) {
      return {
        incrementalVacuum,
        reclaimedPages: 0,
        reclaimedBytes: 0,
        remainingFreelistPages: remaining,
        checkpointed: false,
      };
    }

    const deadlineNanos = options?.deadlineNanos;
    const pastDeadline =
      deadlineNanos === undefined
        ? Effect.succeed(false)
        : Clock.monotonicTimeNanos.pipe(Effect.map((now) => now >= deadlineNanos));
    const pause = options?.pauseBetweenBatches ?? Duration.zero;
    let reclaimedPages = 0;

    while (remaining > 0) {
      if (yield* pastDeadline) break;
      const stepCount = Math.min(remaining, RECLAIM_BATCH_PAGES);
      const before = remaining;
      yield* sql.withTransaction(sql.unsafe(`PRAGMA incremental_vacuum(${stepCount})`));
      const after = yield* readFreelist;
      if (after >= before) {
        remaining = after;
        break;
      }
      reclaimedPages += before - after;
      remaining = after;
      yield* Effect.yieldNow;
      if (Duration.toMillis(pause) > 0 && remaining > 0) {
        if (yield* pastDeadline) break;
        yield* Effect.sleep(pause);
      }
    }

    let checkpointed = false;
    if (options?.checkpoint !== false) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (yield* pastDeadline) break;
        const [ckpt] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        if ((ckpt?.busy ?? 1) === 0) {
          checkpointed = true;
          break;
        }
        yield* Effect.yieldNow;
        if (attempt >= 4 || (yield* pastDeadline)) break;
        yield* Effect.sleep(Duration.millis(25));
      }
    }

    return {
      incrementalVacuum: true,
      reclaimedPages,
      reclaimedBytes: reclaimedPages * pageSize,
      remainingFreelistPages: remaining,
      checkpointed,
    };
  },
);

const readFileSizeOrNull = (dbPath: string | undefined) =>
  dbPath === undefined
    ? Effect.succeed(null)
    : Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.stat(dbPath).pipe(
          Effect.map((stat) => Number(stat.size)),
          Effect.orElseSucceed(() => null),
        ),
      );

const measureContentRowsForThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<TopLevelContentTable>,
  threadIds: ReadonlyArray<ThreadId>,
) {
  const counts = emptyContentRows(TOP_LEVEL_CONTENT_TABLES);
  if (threadIds.length === 0) return counts;
  for (const table of tables) {
    const [row] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id IN ${sql.in(threadIds)}
    `;
    counts[table] = row?.count ?? 0;
  }
  return counts;
});

const DELETION_RECORD_KINDS = [
  "runs",
  "attempts",
  "nodes",
  "runtimeRequests",
  "subagents",
  "providerThreads",
  "providerSessions",
  "providerTurns",
] as const;

const buildDeletionPlanForGroup = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2Shape,
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  commandId: CommandId,
  groupIds: ReadonlyArray<ThreadId>,
  now: DateTime.Utc,
) {
  const planned = yield* Effect.forEach(groupIds, (targetId, idx) =>
    Effect.gen(function* () {
      const cmdId = idx === 0 ? commandId : CommandId.make(`${commandId}:cascade:${targetId}`);
      const projection = yield* projectionStore.getThreadRecords(targetId, DELETION_RECORD_KINDS, {
        recentCommandRuns: { keepRunIds: [] },
        runtimeRequestStatuses: ["pending"],
      });
      const attachmentIds = yield* projectionStore.getThreadAttachmentIds(targetId);
      const plan = yield* planThreadDeletion({
        command: { type: "thread.delete", commandId: cmdId, threadId: targetId },
        projection,
        attachmentIds,
        now,
        idAllocator,
      });
      return { plan, attachmentIds };
    }),
  );
  return {
    events: planned.flatMap((item) => item.plan.events),
    effects: planned.flatMap((item) => item.plan.effects),
    attachmentIds: planned.flatMap((item) => item.attachmentIds),
  };
});

type ExecuteTopLevelThreadPruneDeps = {
  readonly sql: SqlClient.SqlClient;
  readonly eventSink: EventSink.EventSinkV2Shape;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2Shape;
  readonly projectionMaintenance: ProjectionMaintenance.ProjectionMaintenanceV2Shape;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly dbPath?: string;
  readonly attachmentsDir?: string;
  readonly waitForCleanupEffects?: boolean;
} & (
  | {
      readonly mode: "online";
      readonly reclaimDeadlineNanos: bigint;
      readonly effectOutbox: EffectOutbox.EffectOutboxV2Shape;
    }
  | {
      readonly mode: "offline";
      readonly effectOutbox?: EffectOutbox.EffectOutboxV2Shape;
    }
);

const readUnpurgedThreadIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
  contentTables: ReadonlyArray<TopLevelContentTable>,
) {
  if (threadIds.length === 0) return new Set<string>();
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.thread_id IN ${sql.in(threadIds)}
      AND ${sql.or([
        sql`thread.title <> ${ProjectionMaintenance.DELETED_THREAD_TITLE}`,
        sql`(CASE WHEN json_valid(thread.payload_json)
          THEN json_type(thread.payload_json, '$.guestShare') END) IS NOT NULL`,
        sql`EXISTS (
          SELECT 1 FROM orchestration_events
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = thread.thread_id
            AND event_type IN ('thread.created', 'thread.deleted')
            AND CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.title') IS NOT ${ProjectionMaintenance.DELETED_THREAD_TITLE} END
        )`,
        sql`EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.effect_type <> 'thread-content.purge'
            AND (
              effect.status IN ('succeeded', 'cancelled')
              OR (effect.status = 'failed' AND effect.last_error IS NOT NULL)
              OR (effect.status IN ('pending', 'running') AND effect.effect_type <> 'thread-title.generate')
            )
        )`,
        ...contentTables.map(
          (table) => sql`EXISTS (SELECT 1 FROM ${sql(table)} WHERE thread_id = thread.thread_id)`,
        ),
      ])}
  `.pipe(NodeSqliteClient.readOnly);
  return new Set(rows.map((row) => row.thread_id));
});

const readHeldDeletedAncestors = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ancestorIds: ReadonlyArray<string>,
) {
  if (ancestorIds.length === 0) return [] as ReadonlyArray<ThreadId>;
  const rows = yield* sql<{ readonly thread_id: ThreadId }>`
    WITH RECURSIVE merge_back_shown(thread_id) AS (
      SELECT transfer.source_thread_id
      FROM orchestration_v2_projection_context_transfers AS transfer
      JOIN orchestration_v2_projection_threads AS target
        ON target.thread_id = transfer.target_thread_id
      WHERE transfer.type = 'merge_back'
        AND transfer.status = 'pending'
        AND target.deleted_at IS NULL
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
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.thread_id IN ${sql.in(ancestorIds)}
      AND thread.deleted_at IS NOT NULL
      AND (
        thread.thread_id IN (SELECT thread_id FROM merge_back_shown WHERE thread_id IS NOT NULL)
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id
            AND effect.status IN ('pending', 'running')
            AND effect.effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        )
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
          WHERE task.child_thread_id = thread.thread_id
            AND task.status IN ('idle', 'pending', 'running', 'waiting')
            AND parent.deleted_at IS NULL
        )
      )
  `.pipe(NodeSqliteClient.readOnly);
  return rows.map((row) => row.thread_id);
});

const readThreadsWithAttachmentSources = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<string>,
  existingTables: ReadonlySet<TopLevelContentTable>,
) {
  if (threadIds.length === 0) return [] as ReadonlyArray<ThreadId>;
  const checks = [
    sql`(CASE WHEN json_valid(thread.payload_json)
      THEN json_type(thread.payload_json, '$.guestShare') END) IS NOT NULL`,
    ...(existingTables.has("orchestration_v2_projection_messages")
      ? [
          sql`EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages
            WHERE thread_id = thread.thread_id
          )`,
        ]
      : []),
    ...(existingTables.has("orchestration_v2_projection_turn_items")
      ? [
          sql`EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items
            WHERE thread_id = thread.thread_id
          )`,
        ]
      : []),
  ];
  const rows = yield* sql<{ readonly thread_id: ThreadId }>`
    SELECT thread.thread_id
    FROM orchestration_v2_projection_threads AS thread
    WHERE thread.thread_id IN ${sql.in(threadIds)}
      AND json_valid(thread.payload_json)
      AND ${sql.or(checks)}
  `.pipe(NodeSqliteClient.readOnly);
  return rows.map((row) => row.thread_id);
});

export const executeTopLevelThreadPrune = Effect.fn("TopLevelThreadPrune.execute")(function* (
  plan: TopLevelThreadPrunePlan,
  deps: ExecuteTopLevelThreadPruneDeps,
) {
  const { sql, eventSink, projectionStore, projectionMaintenance, idAllocator } = deps;
  yield* ensureSealedWorkerThreadsSchema(sql);
  const holdTables = yield* readHoldTablesInfo(sql);
  const existingTables = yield* readExistingTables(sql, TOP_LEVEL_CONTENT_TABLES).pipe(
    NodeSqliteClient.readOnly,
  );
  const usedBytes = readUsedBytes.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const usedBytesBefore = yield* usedBytes;
  const fileBytesBefore = yield* readFileSizeOrNull(deps.dbPath);

  const orderedIds = yield* orderPlannedThreadIds(sql, plan.threadIds);
  const preTotalRows = emptyContentRows(TOP_LEVEL_CONTENT_TABLES);
  let prunedThreadCount = 0;
  let cascadedChildCount = 0;
  let skippedThreadCount = 0;
  const deletedGroupIds: Array<ThreadId> = [];
  const offlineAttachmentIds: Array<string> = [];

  for (let index = 0; index < orderedIds.length; index += 1) {
    const threadId = orderedIds[index]!;

    const deleteUnderLock = Effect.gen(function* () {
      const descendants = yield* inspectDescendantsInDb(sql, threadId).pipe(
        NodeSqliteClient.readOnly,
      );
      if (descendants.blockedByLiveDescendant) {
        return { committed: false as const };
      }
      const cascadeIds = descendants.cascadedIds;

      const doCommit = Effect.gen(function* () {
        const groupIds = [threadId, ...cascadeIds];
        const preCounts = yield* measureContentRowsForThreads(sql, existingTables, groupIds).pipe(
          NodeSqliteClient.readOnly,
        );
        const now = yield* DateTime.now;
        const commandId = CommandId.make(
          `fork:prune-top-level:${DateTime.toEpochMillis(plan.now)}:${index}:${threadId}`,
        );
        const deletion = yield* buildDeletionPlanForGroup(
          projectionStore,
          idAllocator,
          commandId,
          groupIds,
          now,
        );

        const committed = yield* eventSink.commitCommand({
          commandId,
          threadId,
          commandType: "thread.delete",
          acceptedAt: now,
          targetThreadIds: groupIds,
          allowedOnSealed: true,
          onlyIf: Effect.gen(function* () {
            const existingReceipt = yield* sql`
              SELECT 1 FROM orchestration_command_receipts
              WHERE command_id = ${commandId}
              LIMIT 1
            `;
            if (existingReceipt.length > 0) return false;
            const ok = yield* canPruneTopLevelThreadInTransaction(
              sql,
              threadId,
              cascadeIds,
              plan.now,
              plan.idleDays,
              plan.includePinned,
              holdTables,
              plan.verifiedTargets,
            );
            if (!ok) return false;
            yield* sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE thread_id IN ${sql.in(groupIds)}
            `;
            yield* sql`
              UPDATE projection_threads
              SET deleted_at = ${DateTime.formatIso(now)}
              WHERE thread_id IN ${sql.in(groupIds)} AND deleted_at IS NULL
            `;
            return true;
          }),
          events: deletion.events,
          effects: deps.mode === "online" ? deletion.effects : [],
          cancelUnsettledEffects: {
            threadIds: groupIds,
            effectTypes: DELETION_CANCELLED_EFFECT_TYPES,
            reason: "Thread pruned after idle retention period.",
          },
        });

        return committed.committed
          ? {
              committed: true as const,
              cascadeIds,
              preCounts,
              attachmentIds: deletion.attachmentIds,
            }
          : { committed: false as const };
      });

      return yield* deps.threadCommands === undefined
        ? doCommit
        : cascadeIds.reduceRight(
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

    prunedThreadCount += 1;
    cascadedChildCount += outcome.cascadeIds.length;
    for (const table of TOP_LEVEL_CONTENT_TABLES) {
      preTotalRows[table] += outcome.preCounts[table];
    }
    deletedGroupIds.push(...outcome.cascadeIds, threadId);

    if (deps.mode === "offline") {
      offlineAttachmentIds.push(...outcome.attachmentIds);
    } else if (index + 1 < orderedIds.length) {
      yield* Effect.sleep(LOCK_HANDOFF_PAUSE);
    }
  }

  if (deletedGroupIds.length > 0) {
    if (deps.mode === "online" && deps.waitForCleanupEffects !== false) {
      const startNanos = yield* Clock.monotonicTimeNanos;
      const drainDeadline = startNanos + ONLINE_EFFECT_DRAIN_TIMEOUT_NANOS;
      const deadline =
        deps.reclaimDeadlineNanos < drainDeadline ? deps.reclaimDeadlineNanos : drainDeadline;
      if (startNanos < deadline) {
        const pendingEffects = yield* sql<{ readonly effect_id: string }>`
          SELECT effect_id FROM orchestration_v2_effect_outbox
          WHERE thread_id IN ${sql.in(deletedGroupIds)}
            AND status IN ('pending', 'running')
            AND effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
        `.pipe(NodeSqliteClient.readOnly);
        const remainingNanos = deadline - (yield* Clock.monotonicTimeNanos);
        if (pendingEffects.length > 0 && remainingNanos > 0n) {
          yield* Effect.forEach(
            pendingEffects,
            ({ effect_id }) => deps.effectOutbox.awaitSettled(effect_id),
            { discard: true },
          ).pipe(Effect.timeoutOption(Duration.nanos(remainingNanos)));
        }
      }
    }

    const runForkSources = new Map(
      (yield* sql<{ readonly thread_id: string; readonly source_id: string }>`
        WITH RECURSIVE walk(thread_id, source_id) AS (
          SELECT thread_id, json_extract(payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads
          WHERE thread_id IN ${sql.in(deletedGroupIds)}
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
          UNION
          SELECT t.thread_id, json_extract(t.payload_json, '$.forkedFrom.threadId')
          FROM walk
          JOIN orchestration_v2_projection_threads AS t ON t.thread_id = walk.source_id
          WHERE json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(t.payload_json, '$.forkedFrom.threadId') IS NOT NULL
        )
        SELECT thread_id, source_id FROM walk
      `.pipe(NodeSqliteClient.readOnly)).map((row) => [row.thread_id, row.source_id] as const),
    );
    const deletedGroupSet = new Set<string>(deletedGroupIds);
    const purged = new Set<string>();
    const checkedAncestors = new Set<string>();
    for (const id of deletedGroupIds) {
      if (purged.has(id)) continue;
      yield* projectionMaintenance.purgeDeletedThread(id);
      purged.add(id);
      checkedAncestors.add(id);
      const pendingAncestors: Array<string> = [];
      for (
        let cur = runForkSources.get(id);
        cur !== undefined && !checkedAncestors.has(cur);
        cur = runForkSources.get(cur)
      ) {
        checkedAncestors.add(cur);
        if (deletedGroupSet.has(cur) && !purged.has(cur)) {
          pendingAncestors.push(cur);
        }
      }
      if (pendingAncestors.length > 0) {
        const stillUnpurged = yield* readUnpurgedThreadIds(sql, pendingAncestors, existingTables);
        for (const ancestor of pendingAncestors) {
          if (!stillUnpurged.has(ancestor)) {
            purged.add(ancestor);
          }
        }
      }
    }

    if (
      deps.mode === "offline" &&
      deps.attachmentsDir !== undefined &&
      offlineAttachmentIds.length > 0
    ) {
      const deletedAncestorIds = [...new Set(runForkSources.values())].filter(
        (id) => !deletedGroupSet.has(id),
      );
      const heldDeletedAncestors = yield* readHeldDeletedAncestors(sql, deletedAncestorIds);
      const threadsWithRemainingContent = yield* readThreadsWithAttachmentSources(
        sql,
        [...deletedGroupIds, ...heldDeletedAncestors],
        new Set(existingTables),
      );
      const offlineAttachmentIdSet = new Set(offlineAttachmentIds);
      const referenced = new Set<string>();
      const deferredByThread = new Map<ThreadId, Array<string>>();
      for (const id of threadsWithRemainingContent) {
        const retainedForThread: Array<string> = [];
        for (const attachmentId of yield* projectionStore.getThreadAttachmentIds(id, {
          includeShownByLiveFork: true,
        })) {
          if (!offlineAttachmentIdSet.has(attachmentId)) continue;
          referenced.add(attachmentId);
          retainedForThread.push(attachmentId);
        }
        if (retainedForThread.length > 0) {
          deferredByThread.set(id, retainedForThread);
        }
      }
      const fs = yield* FileSystem.FileSystem;
      for (const attachmentId of offlineAttachmentIdSet) {
        if (referenced.has(attachmentId)) continue;
        const extension = parseAttachmentFileExtension(attachmentId);
        const filePath =
          resolveAttachmentPathById({
            attachmentsDir: deps.attachmentsDir,
            attachmentId,
          }) ??
          (extension
            ? resolveAttachmentRelativePath({
                attachmentsDir: deps.attachmentsDir,
                relativePath: `${attachmentId}.${extension}`,
              })
            : null);
        if (filePath === null) continue;
        yield* removeAttachmentFiles(fs, filePath).pipe(Effect.ignore);
      }
      if (deferredByThread.size > 0) {
        const batchMarker = deletedGroupIds[0]!;
        const deferredEffects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
        for (const [threadId, attachmentIds] of deferredByThread) {
          const commandId = CommandId.make(
            `fork:prune-top-level:deferred-cleanup:${DateTime.toEpochMillis(plan.now)}:${batchMarker}:${threadId}`,
          );
          deferredEffects.push(
            {
              id: `effect:${commandId}:attachment.cleanup`,
              commandId,
              threadId,
              request: { type: "attachment.cleanup", attachmentIds },
            },
            {
              id: `effect:${commandId}:thread-content.purge`,
              commandId,
              threadId,
              request: { type: "thread-content.purge" },
            },
          );
        }
        const enqueue = (outbox: EffectOutbox.EffectOutboxV2Shape) =>
          sql.withTransaction(outbox.enqueue(deferredEffects));
        if (deps.effectOutbox !== undefined) {
          yield* enqueue(deps.effectOutbox);
        } else {
          yield* Effect.flatMap(EffectOutbox.EffectOutboxV2, enqueue).pipe(
            Effect.provide(
              EffectOutbox.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
            ),
          );
        }
      }
    }
  }

  const postTotalRows = yield* measureContentRowsForThreads(
    sql,
    existingTables,
    deletedGroupIds,
  ).pipe(NodeSqliteClient.readOnly);
  let purgedRowCount = 0;
  for (const table of TOP_LEVEL_CONTENT_TABLES) {
    const cleared = Math.max(0, preTotalRows[table] - postTotalRows[table]);
    preTotalRows[table] = cleared;
    purgedRowCount += cleared;
  }

  const reclaim = yield* reclaimFreelistPages(sql, {
    reclaim: prunedThreadCount > 0,
    deadlineNanos: deps.mode === "online" ? deps.reclaimDeadlineNanos : undefined,
    pauseBetweenBatches: deps.mode === "online" ? ONLINE_RECLAIM_PAUSE : Duration.zero,
  });

  const usedBytesAfter = yield* usedBytes;
  const fileBytesAfter = yield* readFileSizeOrNull(deps.dbPath);

  return {
    prunedThreadCount,
    cascadedChildCount,
    skippedThreadCount,
    purgedRowCount,
    rows: preTotalRows,
    usedBytesBefore,
    usedBytesAfter,
    fileBytesBefore,
    fileBytesAfter,
    reclaim,
  };
});
