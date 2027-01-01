import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export interface PrunedWorkerRecord {
  readonly threadId: ThreadId;
  readonly prunedAt: string;
}

const formatPrunedWorkerMessage = (threadId: ThreadId, prunedAt: string): string =>
  `Worker thread ${threadId} history was pruned at ${prunedAt} and is sealed. Start a new thread instead.`;

export class OrchestratorWorkerHistoryPrunedError extends Schema.TaggedError<OrchestratorWorkerHistoryPrunedError>()(
  "OrchestratorWorkerHistoryPrunedError",
  {
    threadId: ThreadId,
    prunedAt: Schema.String,
  },
) {
  override get message(): string {
    return formatPrunedWorkerMessage(this.threadId, this.prunedAt);
  }
}

export class PrunedWorkerHistoryError extends Schema.TaggedError<PrunedWorkerHistoryError>()(
  "PrunedWorkerHistoryError",
  {
    threadId: ThreadId,
    prunedAt: Schema.String,
  },
) {
  override get message(): string {
    return formatPrunedWorkerMessage(this.threadId, this.prunedAt);
  }
}

export const isOrchestratorWorkerHistoryPrunedError = Schema.is(
  OrchestratorWorkerHistoryPrunedError,
);
export const isPrunedWorkerHistoryError = Schema.is(PrunedWorkerHistoryError);

export function toOrchestratorWorkerHistoryPrunedError(
  error: PrunedWorkerRecord,
): OrchestratorWorkerHistoryPrunedError {
  return new OrchestratorWorkerHistoryPrunedError({
    threadId: error.threadId,
    prunedAt: error.prunedAt,
  });
}

export function unwrapPrunedWorkerHistoryError(
  value: unknown,
): OrchestratorWorkerHistoryPrunedError | undefined {
  const seen = new Set<unknown>();
  let current: unknown = value;
  while (Predicate.isObject(current) && !seen.has(current)) {
    seen.add(current);
    if (isOrchestratorWorkerHistoryPrunedError(current)) {
      return current;
    }
    if (isPrunedWorkerHistoryError(current)) {
      return toOrchestratorWorkerHistoryPrunedError(current);
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

export const ignorePrunedWorkerHistoryError = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E | OrchestratorWorkerHistoryPrunedError, R>,
) => effect.pipe(Effect.catchTags({ OrchestratorWorkerHistoryPrunedError: () => Effect.void }));

const sqlClientsWithPrunedLedger = new WeakSet<SqlClient.SqlClient>();

export const ensureSealedWorkerThreadsSchema = Effect.fn("SealedWorkerThreads.ensureSchema")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
    CREATE TABLE IF NOT EXISTS fork_pruned_worker_threads (
      thread_id TEXT PRIMARY KEY,
      pruned_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
    sqlClientsWithPrunedLedger.add(sql);

    const eventsTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'orchestration_events'
  `;
    if (eventsTable.length > 0) {
      yield* sql`
      CREATE TRIGGER IF NOT EXISTS fork_block_sealed_progress_events
      BEFORE INSERT ON orchestration_events
      WHEN NEW.aggregate_kind = 'thread'
        AND NEW.event_type IN (
          'message.updated',
          'node.updated',
          'plan.updated',
          'turn-item.updated',
          'provider-turn.updated'
        )
        AND EXISTS (
          SELECT 1 FROM fork_pruned_worker_threads WHERE thread_id = NEW.stream_id
        )
      BEGIN
        SELECT RAISE(ABORT, 'T3_PRUNED_WORKER_HISTORY');
      END
    `;
    }

    const threadsTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
    if (threadsTable.length > 0) {
      yield* sql`
      CREATE INDEX IF NOT EXISTS fork_threads_parent_idx
      ON orchestration_v2_projection_threads(json_extract(payload_json, '$.lineage.parentThreadId'))
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
    `;
      yield* sql`
      CREATE INDEX IF NOT EXISTS fork_threads_fork_source_idx
      ON orchestration_v2_projection_threads(json_extract(payload_json, '$.forkedFrom.threadId'))
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
    `;
    }

    const scheduledTasksTable = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'scheduled_tasks'
  `;
    if (scheduledTasksTable.length > 0) {
      yield* sql`
      CREATE INDEX IF NOT EXISTS idx_fork_scheduled_tasks_thread
      ON scheduled_tasks(thread_id)
      WHERE thread_id IS NOT NULL
    `;
      const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('scheduled_tasks')
    `;
      if (columns.some((col) => col.name === "pending_outcome_thread_id")) {
        yield* sql`
        CREATE INDEX IF NOT EXISTS idx_fork_scheduled_tasks_pending_outcome
        ON scheduled_tasks(pending_outcome_thread_id)
        WHERE pending_outcome_thread_id IS NOT NULL
      `;
      }
    }
  },
);

export const hasPrunedWorkerLedgerTable = (sql: SqlClient.SqlClient) =>
  sqlClientsWithPrunedLedger.has(sql)
    ? Effect.succeed(true)
    : sql`
        SELECT 1 FROM sqlite_schema
        WHERE type = 'table' AND name = 'fork_pruned_worker_threads'
      `.pipe(
        Effect.map((rows) => {
          const exists = rows.length > 0;
          if (exists) sqlClientsWithPrunedLedger.add(sql);
          return exists;
        }),
      );

export const prepareAtomicSealedThreadGuard = (
  sql: SqlClient.SqlClient,
  threadIds: Iterable<ThreadId | string>,
) => {
  if (!sqlClientsWithPrunedLedger.has(sql)) return [];
  const unique = [...new Set(threadIds)];
  if (unique.length === 0) return [];
  return [
    sql`
      UPDATE fork_pruned_worker_threads
      SET thread_id = NULL
      WHERE thread_id IN ${sql.in(unique)}
    `,
  ];
};

export const isAtomicSealedThreadGuardError = (error: unknown): boolean => {
  if (!Predicate.isObject(error) || !("reason" in error) || !Predicate.isObject(error.reason)) {
    return false;
  }
  const cause = "cause" in error.reason ? error.reason.cause : undefined;
  return (
    Predicate.isObject(cause) &&
    "message" in cause &&
    cause.message === "NOT NULL constraint failed: fork_pruned_worker_threads.thread_id"
  );
};

export const runtimeExcludePrunedBindingFragment = (sql: SqlClient.SqlClient, kind: string) =>
  kind === "runtime"
    ? hasPrunedWorkerLedgerTable(sql).pipe(
        Effect.map((has) =>
          has
            ? sql`AND NOT EXISTS (SELECT 1 FROM fork_pruned_worker_threads AS pruned WHERE pruned.thread_id = bindings.thread_id)`
            : sql``,
        ),
      )
    : Effect.succeed(sql``);

export const getPrunedWorkerRecord = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | string,
) {
  return (yield* getPrunedWorkerRecords(sql, [threadId])).get(threadId) ?? null;
});

export const getPrunedWorkerRecords = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: Iterable<ThreadId | string>,
) {
  const unique = [...new Set(threadIds)];
  const result = new Map<string, PrunedWorkerRecord>();
  if (unique.length === 0) return result;
  if (!(yield* hasPrunedWorkerLedgerTable(sql))) return result;
  const rows = yield* sql<{ readonly thread_id: string; readonly pruned_at: string }>`
    SELECT thread_id, pruned_at
    FROM fork_pruned_worker_threads
    WHERE thread_id IN ${sql.in(unique)}
  `;
  for (const row of rows) {
    result.set(row.thread_id, {
      threadId: ThreadId.make(row.thread_id),
      prunedAt: row.pruned_at,
    });
  }
  return result;
});

export const findFirstPrunedWorkerRecord = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadIds: ReadonlyArray<ThreadId | string>,
) {
  if (threadIds.length === 0) return null;
  const map = yield* getPrunedWorkerRecords(sql, threadIds);
  for (const id of threadIds) {
    const record = map.get(id);
    if (record !== undefined) return record;
  }
  return null;
});

export const assertNotPrunedWorker = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<void, OrchestratorWorkerHistoryPrunedError> {
  const record = yield* getPrunedWorkerRecord(sql, threadId).pipe(Effect.orElseSucceed(() => null));
  if (record !== null) {
    return yield* toOrchestratorWorkerHistoryPrunedError(record);
  }
});

const attachedSqlClients = new WeakMap<object, SqlClient.SqlClient>();

export function attachSqlClient<T extends object>(
  service: T,
  sql: SqlClient.SqlClient | undefined,
): T {
  if (sql !== undefined) {
    attachedSqlClients.set(service, sql);
  }
  return service;
}

export function getAttachedSqlClient(service: object | undefined): SqlClient.SqlClient | undefined {
  return service === undefined ? undefined : attachedSqlClients.get(service);
}

const getPrunedWorkerRecordIfSqlAvailable = (
  threadId: ThreadId | string,
): Effect.Effect<PrunedWorkerRecord | null> =>
  Effect.serviceOption(SqlClient.SqlClient).pipe(
    Effect.flatMap((maybeSql) =>
      Option.isNone(maybeSql)
        ? Effect.succeed(null)
        : getPrunedWorkerRecord(maybeSql.value, threadId).pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed(() => null),
          ),
    ),
  );

export const getPrunedWorkerRecordForService = (
  service: object | undefined,
  threadId: ThreadId | string,
): Effect.Effect<PrunedWorkerRecord | null> => {
  const attached = getAttachedSqlClient(service);
  if (attached !== undefined) {
    return getPrunedWorkerRecord(attached, threadId).pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => null),
    );
  }
  return getPrunedWorkerRecordIfSqlAvailable(threadId);
};

export const isPrunedWorkerReadOnly = (
  sql: SqlClient.SqlClient | undefined,
  threadId: ThreadId | string,
): Effect.Effect<boolean> =>
  sql === undefined
    ? Effect.succeed(false)
    : getPrunedWorkerRecord(sql, threadId).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((record) => record !== null),
        Effect.orElseSucceed(() => false),
      );
