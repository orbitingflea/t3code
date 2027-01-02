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
export { ensureLogicalSessionSchema } from "./logicalSessionSchema.ts";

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

/**
 * Durable N-runner coordination store for one logical session thread: fencing generations,
 * runner offsets, broadcast speech metadata, private handoffs, and main-thread activity catch-up.
 */
export const makeLogicalSessionStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const activitySince = makeLogicalSessionActivity(sql);

  const hasSession = (threadId: ThreadId) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM fork_logical_sessions WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

  const nonPrimaryPhysicalThreads = (threadId: ThreadId) =>
    sql<{ readonly physical_thread_id: ThreadId }>`
      SELECT physical_thread_id FROM fork_logical_session_runners
      WHERE thread_id = ${threadId}
        AND role <> 'primary'
        AND physical_thread_id <> ${threadId}
      ORDER BY runner_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(({ physical_thread_id }) => physical_thread_id)),
    );

  const ensureVersions = Effect.fn("LogicalSessionStore.ensureVersions")(function* (
    threadId: ThreadId,
  ) {
    const existing = yield* sql<{
      readonly generation: number;
      readonly reset_generation: number;
    }>`
      SELECT generation, reset_generation FROM fork_logical_sessions WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    if (existing[0] !== undefined) {
      return {
        generation: existing[0].generation,
        resetGeneration: existing[0].reset_generation,
      };
    }
    const now = yield* nowIso;
    yield* sql`
      INSERT INTO fork_logical_sessions (thread_id, generation, reset_generation, updated_at)
      VALUES (${threadId}, 1, 1, ${now})
      ON CONFLICT (thread_id) DO NOTHING
    `.pipe(Effect.asVoid);
    const rows = yield* sql<{
      readonly generation: number;
      readonly reset_generation: number;
    }>`
      SELECT generation, reset_generation FROM fork_logical_sessions WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    return {
      generation: rows[0]?.generation ?? 1,
      resetGeneration: rows[0]?.reset_generation ?? 1,
    };
  });

  const ensureGeneration = (threadId: ThreadId) =>
    Effect.map(ensureVersions(threadId), ({ generation }) => generation);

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
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const rows = yield* sql<{ readonly generation: number }>`
          INSERT INTO fork_logical_sessions (thread_id, generation, updated_at)
          VALUES (${threadId}, 2, ${now})
          ON CONFLICT (thread_id) DO UPDATE SET
            generation = generation + 1,
            updated_at = ${now}
          RETURNING generation
        `;
        const next = rows[0]!.generation;
        yield* sql`
          UPDATE fork_logical_session_runners
          SET status = ${nextStatus}, updated_at = ${now}
          WHERE thread_id = ${threadId} AND status = 'active' AND generation < ${next}
        `.pipe(Effect.asVoid);
        return next;
      }),
    );
  });

  const resetForRollback = Effect.fn("LogicalSessionStore.resetForRollback")(function* (
    threadId: ThreadId,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* nowIso;
        const rows = yield* sql<{ readonly generation: number }>`
          INSERT INTO fork_logical_sessions (thread_id, generation, reset_generation, updated_at)
          VALUES (${threadId}, 2, 2, ${now})
          ON CONFLICT (thread_id) DO UPDATE SET
            generation = generation + 1,
            reset_generation = reset_generation + 1,
            updated_at = ${now}
          RETURNING generation
        `;
        const generation = rows[0]!.generation;
        yield* sql`DELETE FROM fork_logical_session_updates WHERE thread_id = ${threadId}`.pipe(
          Effect.asVoid,
        );
        yield* sql`DELETE FROM fork_logical_session_cursors WHERE thread_id = ${threadId}`.pipe(
          Effect.asVoid,
        );
        yield* sql`
          UPDATE fork_logical_session_runners
          SET cursor_seq = 0,
              acknowledged_seq = 0,
              status = 'retired',
              updated_at = ${now}
          WHERE thread_id = ${threadId}
        `.pipe(Effect.asVoid);
        return generation;
      }),
    );
  });

  const recordSpeech = Effect.fn("LogicalSessionStore.recordSpeech")(function* (input: {
    readonly threadId: ThreadId;
    readonly authorRunnerId: LogicalRunnerId;
    readonly text: string;
    readonly heard?: string | undefined;
    readonly selfUnseen?: boolean | undefined;
    readonly expectedResetGeneration?: number | undefined;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.expectedResetGeneration !== undefined) {
          const current = yield* sql<{ readonly reset_generation: number }>`
            SELECT reset_generation FROM fork_logical_sessions WHERE thread_id = ${input.threadId}
          `;
          if ((current[0]?.reset_generation ?? 1) !== input.expectedResetGeneration) {
            return null;
          }
        }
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
      }),
    );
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
    hasSession,
    nonPrimaryPhysicalThreads,
    ensureVersions,
    ensureGeneration,
    getRunner,
    listRunners,
    resolveRunnerByPhysicalThread,
    getState,
    activateRunner,
    bumpGeneration,
    resetForRollback,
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
