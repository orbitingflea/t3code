import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../../orchestration-v2/ThreadDeletion.ts";
import { ensureSealedWorkerThreadsSchema } from "../workerThreadPrune/sealedWorkerThreads.ts";
import {
  buildContentTableSizeExpressions,
  buildPostOrderThreadDag,
  LOCK_HANDOFF_PAUSE,
  normalizeIdleDays,
  orderPlannedThreadIds,
  readThreadDagRows,
  readUsedBytes,
} from "../workerThreadPrune/threadPruneCore.ts";
import {
  isThreadVerifiedAtSequence,
  type VerifiedPruneTargets,
} from "../workerThreadPrune/verifiedPruneTargets.ts";
import {
  areDeletedRunForkAncestorsVerified,
  buildTypedChildrenMaps,
  canPruneTopLevelThreadInTransaction,
  checkSingleThreadEligibility,
  inspectDescendantsInDb,
  inspectDescendantsInMemory,
  isLiveTopLevelThread,
  readHoldTablesInfo,
} from "./topLevelThreadPruneEligibility.ts";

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
type TopLevelContentTable = (typeof TOP_LEVEL_CONTENT_TABLES)[number];
type TopLevelContentRows = Readonly<Record<TopLevelContentTable, number>>;

interface TopLevelThreadPruneOptions {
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

interface DatabaseReclaimResult {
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

const emptyContentRows = (): Record<TopLevelContentTable, number> =>
  Object.fromEntries(TOP_LEVEL_CONTENT_TABLES.map((table) => [table, 0])) as Record<
    TopLevelContentTable,
    number
  >;

/**
 * Plans removal of top-level threads idle beyond `idleDays` (default 7) over one read-only
 * snapshot. Simulates post-order deletion so dry-run fork chains match live execution.
 */
export const planTopLevelThreadPrune = Effect.fn("TopLevelThreadPrune.plan")(function* (
  options?: TopLevelThreadPruneOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const idleDays = normalizeIdleDays(options?.idleDays, DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS);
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
        const columns = yield* buildContentTableSizeExpressions(sql, TOP_LEVEL_CONTENT_TABLES);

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

type ExecuteTopLevelThreadPruneDeps = {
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
