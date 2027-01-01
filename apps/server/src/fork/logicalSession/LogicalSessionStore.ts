import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LogicalRunnerId,
  LogicalRunnerRole,
  LogicalRunnerStatus,
  LogicalSessionRunner,
  LogicalSessionState,
} from "@t3tools/contracts/fork/logicalSession";
import type { VoiceDuplexUpdate, VoiceDuplexUpdateKind } from "@t3tools/contracts/fork/voiceDuplex";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { makeLogicalSessionActivity } from "./logicalSessionActivity.ts";

export interface UndeliveredBatch {
  readonly updates: ReadonlyArray<StoredLogicalUpdate>;
  readonly throughSeq: number;
}

export interface StoredLogicalUpdate {
  readonly seq: number;
  readonly directed: boolean;
  readonly update: VoiceDuplexUpdate;
}

interface UpdateRow {
  readonly seq: number;
  readonly target_runner_id: LogicalRunnerId | null;
  readonly kind: VoiceDuplexUpdateKind;
  readonly text: string;
  readonly heard: string | null;
}

interface RunnerRow {
  readonly thread_id: ThreadId;
  readonly runner_id: LogicalRunnerId;
  readonly role: LogicalRunnerRole;
  readonly physical_thread_id: ThreadId;
  readonly generation: number;
  readonly cursor_seq: number;
  readonly acknowledged_seq: number;
  readonly status: LogicalRunnerStatus;
}

const draftIdOf = (seq: number) => `draft-${seq}`;

const updateFromRow = ({
  seq,
  target_runner_id,
  kind,
  text,
  heard,
}: UpdateRow): StoredLogicalUpdate => ({
  seq,
  directed: target_runner_id !== null,
  update: {
    kind,
    text,
    ...(heard === null ? {} : { heard }),
    ...(kind === "draft" ? { draftId: draftIdOf(seq) } : {}),
  },
});

const runnerFromRow = (row: RunnerRow): LogicalSessionRunner => ({
  threadId: row.thread_id,
  runnerId: row.runner_id,
  role: row.role,
  physicalThreadId: row.physical_thread_id,
  generation: row.generation as LogicalSessionRunner["generation"],
  cursorSeq: row.cursor_seq as LogicalSessionRunner["cursorSeq"],
  acknowledgedSeq: row.acknowledged_seq as LogicalSessionRunner["acknowledgedSeq"],
  status: row.status,
});

export const ensureLogicalSessionSchema = Effect.fn("LogicalSessionStore.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_sessions (
      thread_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_session_runners (
      thread_id TEXT NOT NULL,
      runner_id TEXT NOT NULL,
      role TEXT NOT NULL,
      physical_thread_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      cursor_seq INTEGER NOT NULL DEFAULT 0,
      acknowledged_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, runner_id)
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS fork_logical_session_runners_physical_idx
      ON fork_logical_session_runners (physical_thread_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_session_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      author_runner_id TEXT NOT NULL,
      target_runner_id TEXT,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      heard TEXT,
      self_unseen INTEGER NOT NULL DEFAULT 0,
      delivered INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_logical_session_updates_thread_seq_idx
      ON fork_logical_session_updates (thread_id, seq)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_logical_session_updates_target_idx
      ON fork_logical_session_updates (thread_id, target_runner_id, delivered, seq)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_session_cursors (
      thread_id TEXT NOT NULL,
      runner_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      through_seq INTEGER NOT NULL,
      PRIMARY KEY (thread_id, runner_id, message_id)
    )
  `;
  const legacyTables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('fork_voice_duplex_updates', 'fork_voice_duplex_cursors')
  `;
  const hasLegacyUpdates = legacyTables.some(({ name }) => name === "fork_voice_duplex_updates");
  const hasLegacyCursors = legacyTables.some(({ name }) => name === "fork_voice_duplex_cursors");
  if (hasLegacyUpdates) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR IGNORE INTO fork_logical_sessions (thread_id, generation, updated_at)
      SELECT DISTINCT thread_id, 1, ${now} FROM fork_voice_duplex_updates
    `.pipe(Effect.asVoid);
    yield* sql`
      INSERT OR IGNORE INTO fork_logical_session_runners (
        thread_id, runner_id, role, physical_thread_id, generation,
        cursor_seq, acknowledged_seq, status, updated_at
      )
      SELECT DISTINCT thread_id, 'primary', 'primary', thread_id, 1, 0, 0, 'active', ${now}
      FROM fork_voice_duplex_updates
    `.pipe(Effect.asVoid);
    yield* sql`
      INSERT OR IGNORE INTO fork_logical_session_updates (
        seq, thread_id, author_runner_id, target_runner_id, kind, text, heard, delivered
      )
      SELECT
        seq,
        thread_id,
        CASE WHEN recipient = 'fast' THEN 'primary' ELSE 'fast' END,
        CASE WHEN recipient = 'slow' THEN 'primary' ELSE recipient END,
        kind,
        text,
        heard,
        CASE WHEN delivered > 0 THEN 1 ELSE 0 END
      FROM fork_voice_duplex_updates
    `.pipe(Effect.asVoid);
  }
  if (hasLegacyCursors) {
    yield* sql`
      INSERT OR IGNORE INTO fork_logical_session_cursors (
        thread_id, runner_id, message_id, through_seq
      )
      SELECT
        thread_id,
        CASE WHEN recipient = 'slow' THEN 'primary' ELSE recipient END,
        message_id,
        through_seq
      FROM fork_voice_duplex_cursors
    `.pipe(Effect.asVoid);
  }
  yield* sql`DROP TABLE IF EXISTS fork_voice_duplex_updates;`;
  yield* sql`DROP TABLE IF EXISTS fork_voice_duplex_cursors;`;
});

/**
 * Durable N-runner coordination store for one logical session thread: fencing generations,
 * runner offsets, broadcast speech metadata, private handoffs, and main-thread activity catch-up.
 */
export const makeLogicalSessionStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const activitySince = makeLogicalSessionActivity(sql);

  const ensureGeneration = Effect.fn("LogicalSessionStore.ensureGeneration")(function* (
    threadId: ThreadId,
  ) {
    const existing = yield* sql<{ readonly generation: number }>`
      SELECT generation FROM fork_logical_sessions WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    if (existing[0] !== undefined) return existing[0].generation;
    const now = yield* nowIso;
    yield* sql`
      INSERT INTO fork_logical_sessions (thread_id, generation, updated_at)
      VALUES (${threadId}, 1, ${now})
      ON CONFLICT (thread_id) DO NOTHING
    `.pipe(Effect.asVoid);
    const rows = yield* sql<{ readonly generation: number }>`
      SELECT generation FROM fork_logical_sessions WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    return rows[0]?.generation ?? 1;
  });

  const getRunner = (threadId: ThreadId, runnerId: LogicalRunnerId) =>
    sql<RunnerRow>`
      SELECT thread_id, runner_id, role, physical_thread_id, generation,
             cursor_seq, acknowledged_seq, status
      FROM fork_logical_session_runners
      WHERE thread_id = ${threadId} AND runner_id = ${runnerId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => (rows[0] ? runnerFromRow(rows[0]) : undefined)),
    );

  const listRunners = (threadId: ThreadId) =>
    sql<RunnerRow>`
      SELECT thread_id, runner_id, role, physical_thread_id, generation,
             cursor_seq, acknowledged_seq, status
      FROM fork_logical_session_runners
      WHERE thread_id = ${threadId}
      ORDER BY runner_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(runnerFromRow)),
    );

  const resolveRunnerByPhysicalThread = (physicalThreadId: ThreadId) =>
    sql<RunnerRow>`
      SELECT thread_id, runner_id, role, physical_thread_id, generation,
             cursor_seq, acknowledged_seq, status
      FROM fork_logical_session_runners
      WHERE physical_thread_id = ${physicalThreadId}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => (rows[0] ? runnerFromRow(rows[0]) : undefined)),
    );

  const getState = Effect.fn("LogicalSessionStore.getState")(function* (threadId: ThreadId) {
    const generation = yield* ensureGeneration(threadId);
    const runners = yield* listRunners(threadId);
    return {
      threadId,
      generation: generation as LogicalSessionState["generation"],
      runners,
    };
  });

  const activateRunner = Effect.fn("LogicalSessionStore.activateRunner")(function* (input: {
    readonly threadId: ThreadId;
    readonly runnerId: LogicalRunnerId;
    readonly role: LogicalRunnerRole;
    readonly physicalThreadId: ThreadId;
  }) {
    const generation = yield* ensureGeneration(input.threadId);
    const now = yield* nowIso;
    const existing = yield* getRunner(input.threadId, input.runnerId);
    if (existing !== undefined) {
      yield* sql`
        UPDATE fork_logical_session_runners
        SET role = ${input.role},
            physical_thread_id = ${input.physicalThreadId},
            generation = ${generation},
            status = 'active',
            updated_at = ${now}
        WHERE thread_id = ${input.threadId} AND runner_id = ${input.runnerId}
      `.pipe(Effect.asVoid);
      return {
        ...existing,
        role: input.role,
        physicalThreadId: input.physicalThreadId,
        generation: generation as LogicalSessionRunner["generation"],
        status: "active" as const,
      };
    }
    yield* sql`
      INSERT INTO fork_logical_session_runners (
        thread_id, runner_id, role, physical_thread_id, generation,
        cursor_seq, acknowledged_seq, status, updated_at
      )
      VALUES (
        ${input.threadId}, ${input.runnerId}, ${input.role}, ${input.physicalThreadId},
        ${generation}, 0, 0, 'active', ${now}
      )
    `.pipe(Effect.asVoid);
    return (yield* getRunner(input.threadId, input.runnerId))!;
  });

  const bumpGeneration = Effect.fn("LogicalSessionStore.bumpGeneration")(function* (
    threadId: ThreadId,
    nextStatus: Exclude<LogicalRunnerStatus, "active">,
  ) {
    const now = yield* nowIso;
    const rows = yield* sql<{ readonly generation: number }>`
      INSERT INTO fork_logical_sessions (thread_id, generation, updated_at)
      VALUES (${threadId}, 2, ${now})
      ON CONFLICT (thread_id) DO UPDATE SET
        generation = generation + 1,
        updated_at = ${now}
      RETURNING generation
    `;
    yield* sql`
      UPDATE fork_logical_session_runners
      SET status = ${nextStatus}, updated_at = ${now}
      WHERE thread_id = ${threadId} AND status = 'active'
    `.pipe(Effect.asVoid);
    return rows[0]!.generation;
  });

  const recordSpeech = Effect.fn("LogicalSessionStore.recordSpeech")(function* (input: {
    readonly threadId: ThreadId;
    readonly authorRunnerId: LogicalRunnerId;
    readonly text: string;
    readonly heard?: string | undefined;
    readonly selfUnseen?: boolean | undefined;
  }) {
    const rows = yield* sql<UpdateRow>`
      INSERT INTO fork_logical_session_updates (
        thread_id, author_runner_id, target_runner_id, kind, text, heard, self_unseen
      )
      VALUES (
        ${input.threadId}, ${input.authorRunnerId}, NULL, 'speech', ${input.text},
        ${input.heard ?? null}, ${input.selfUnseen === true ? 1 : 0}
      )
      RETURNING seq, target_runner_id, kind, text, heard
    `;
    return updateFromRow(rows[0]!);
  });

  const addHandoff = Effect.fn("LogicalSessionStore.addHandoff")(function* (input: {
    readonly threadId: ThreadId;
    readonly authorRunnerId: LogicalRunnerId;
    readonly targetRunnerId: LogicalRunnerId;
    readonly kind: VoiceDuplexUpdateKind;
    readonly text: string;
    readonly heard?: string | undefined;
  }) {
    const rows = yield* sql<UpdateRow>`
      INSERT INTO fork_logical_session_updates (
        thread_id, author_runner_id, target_runner_id, kind, text, heard
      )
      VALUES (
        ${input.threadId}, ${input.authorRunnerId}, ${input.targetRunnerId}, ${input.kind},
        ${input.text}, ${input.heard ?? null}
      )
      RETURNING seq, target_runner_id, kind, text, heard
    `;
    return updateFromRow(rows[0]!);
  });

  const latestBroadcastSeq = (threadId: ThreadId) =>
    sql<{ readonly seq: number }>`
      SELECT COALESCE(MAX(seq), 0) AS seq
      FROM fork_logical_session_updates
      WHERE thread_id = ${threadId} AND target_runner_id IS NULL
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.seq ?? 0),
    );

  const undelivered = Effect.fn("LogicalSessionStore.undelivered")(function* (
    threadId: ThreadId,
    runnerId: LogicalRunnerId,
  ) {
    const runner = yield* getRunner(threadId, runnerId);
    const effectiveSeq = Math.max(runner?.cursorSeq ?? 0, runner?.acknowledgedSeq ?? 0);
    const throughSeq = Math.max(effectiveSeq, yield* latestBroadcastSeq(threadId));
    const rows = yield* sql<UpdateRow>`
      SELECT seq, target_runner_id, kind, text, heard
      FROM fork_logical_session_updates
      WHERE thread_id = ${threadId}
        AND (
          (target_runner_id = ${runnerId} AND delivered = 0)
          OR (
            target_runner_id IS NULL
            AND seq > ${effectiveSeq}
            AND seq <= ${throughSeq}
            AND (author_runner_id <> ${runnerId} OR self_unseen = 1)
          )
        )
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    return { updates: rows.map(updateFromRow), throughSeq } satisfies UndeliveredBatch;
  });

  const markHandoffsDelivered = (updates: ReadonlyArray<StoredLogicalUpdate>) => {
    const seqs = updates.filter((entry) => entry.directed).map((entry) => entry.seq);
    return seqs.length === 0
      ? Effect.void
      : sql`
          UPDATE fork_logical_session_updates SET delivered = 1
          WHERE seq IN ${sql.in(seqs)}
        `.pipe(Effect.asVoid);
  };

  const recordMessageDelivery = Effect.fn("LogicalSessionStore.recordMessageDelivery")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runnerId: LogicalRunnerId;
      readonly messageId: MessageId;
      readonly updates: ReadonlyArray<StoredLogicalUpdate>;
      readonly snapshotSeq: number;
      readonly truncated?: boolean | undefined;
    }) {
      yield* markHandoffsDelivered(input.updates);
      const runner = yield* getRunner(input.threadId, input.runnerId);
      const prevCursor = runner?.cursorSeq ?? 0;
      const maxDeliveredBroadcast = input.updates.reduce(
        (max, entry) => (entry.directed ? max : Math.max(max, entry.seq)),
        prevCursor,
      );
      const throughSeq =
        input.truncated === true
          ? maxDeliveredBroadcast
          : Math.max(maxDeliveredBroadcast, input.snapshotSeq);
      const now = yield* nowIso;
      yield* sql`
      UPDATE fork_logical_session_runners
      SET cursor_seq = MAX(cursor_seq, ${throughSeq}),
          updated_at = ${now}
      WHERE thread_id = ${input.threadId} AND runner_id = ${input.runnerId}
    `.pipe(Effect.asVoid);
      yield* sql`
      INSERT INTO fork_logical_session_cursors (thread_id, runner_id, message_id, through_seq)
      VALUES (${input.threadId}, ${input.runnerId}, ${input.messageId}, ${throughSeq})
      ON CONFLICT (thread_id, runner_id, message_id) DO NOTHING
    `.pipe(Effect.asVoid);
    },
  );

  const unreadSpeech = Effect.fn("LogicalSessionStore.unreadSpeech")(function* (
    threadId: ThreadId,
    runnerId: LogicalRunnerId,
    afterMessageId: MessageId,
  ) {
    const runner = yield* getRunner(threadId, runnerId);
    const cursorRows = yield* sql<{ readonly through_seq: number }>`
      SELECT through_seq FROM fork_logical_session_cursors
      WHERE thread_id = ${threadId}
        AND runner_id = ${runnerId}
        AND message_id = ${afterMessageId}
    `.pipe(NodeSqliteClient.readOnly);
    const baseSeq = cursorRows[0]?.through_seq ?? runner?.cursorSeq ?? 0;
    const effectiveSeq = Math.max(baseSeq, runner?.acknowledgedSeq ?? 0);
    const rows = yield* sql<UpdateRow>`
      SELECT seq, target_runner_id, kind, text, heard
      FROM fork_logical_session_updates
      WHERE thread_id = ${threadId}
        AND kind = 'speech'
        AND (
          (target_runner_id = ${runnerId} AND delivered = 0)
          OR (
            target_runner_id IS NULL
            AND seq > ${effectiveSeq}
            AND (author_runner_id <> ${runnerId} OR self_unseen = 1)
          )
        )
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    return rows.map(updateFromRow);
  });

  const acknowledgeSpeech = Effect.fn("LogicalSessionStore.acknowledgeSpeech")(function* (
    threadId: ThreadId,
    runnerId: LogicalRunnerId,
    updates: ReadonlyArray<StoredLogicalUpdate>,
  ) {
    if (updates.length === 0) return;
    yield* markHandoffsDelivered(updates);
    const maxBroadcast = updates.reduce(
      (max, entry) => (entry.directed ? max : Math.max(max, entry.seq)),
      0,
    );
    if (maxBroadcast === 0) return;
    const now = yield* nowIso;
    yield* sql`
      UPDATE fork_logical_session_runners
      SET acknowledged_seq = MAX(acknowledged_seq, ${maxBroadcast}),
          updated_at = ${now}
      WHERE thread_id = ${threadId} AND runner_id = ${runnerId}
    `.pipe(Effect.asVoid);
  });

  const draftText = (threadId: ThreadId, runnerId: LogicalRunnerId, draftId: string) =>
    sql<{ readonly text: string }>`
      SELECT text FROM fork_logical_session_updates
      WHERE thread_id = ${threadId}
        AND target_runner_id = ${runnerId}
        AND kind = 'draft'
        AND ('draft-' || seq) = ${draftId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.text),
    );

  const messageRun = (messageId: MessageId) =>
    sql<{ readonly run_id: RunId | null }>`
      SELECT run_id FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.run_id ?? undefined),
    );

  return {
    ensureGeneration,
    getRunner,
    listRunners,
    resolveRunnerByPhysicalThread,
    getState,
    activateRunner,
    bumpGeneration,
    recordSpeech,
    addHandoff,
    undelivered,
    markHandoffsDelivered,
    recordMessageDelivery,
    unreadSpeech,
    acknowledgeSpeech,
    draftText,
    messageRun,
    activitySince,
  };
});

export type LogicalSessionStore = Effect.Success<typeof makeLogicalSessionStore>;
