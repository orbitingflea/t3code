import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SUBSCRIPTION_IDLE_MINUTES,
  DEFAULT_SUBSCRIPTION_TURNS,
  FAST_VOICE_RUNNER_NAME,
  LOGICAL_TURN_CONTEXT_KIND,
  type LogicalRunnerId,
  type LogicalRunnerRole,
  type LogicalRunnerStatus,
  type LogicalSessionRunner,
  type LogicalSessionState,
  PRIMARY_RUNNER_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import type { VoiceDuplexUpdate, VoiceDuplexUpdateKind } from "@t3tools/contracts/fork/voiceDuplex";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { RUNNER_POST_MESSAGE_ID_PREFIX } from "./logicalRunnerMessages.ts";
import { makeLogicalSessionActivity, unseenBy } from "./logicalSessionActivity.ts";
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
  readonly name: string;
  readonly receives_user_messages: number;
  readonly can_manage_runners: number;
  readonly task: string | null;
  readonly created_in_run_id: RunId | null;
  readonly caught_up_from: string;
  readonly subscribed_until_turn: number | null;
  readonly subscribed_until_at: string | null;
}

export interface RunnerPost {
  readonly from: string;
  readonly text: string;
  readonly mentions: ReadonlyArray<string>;
  readonly at: string;
}

interface PostRow {
  readonly seq: number;
  readonly author_name: string;
  readonly text: string;
  readonly mentions_json: string;
  readonly created_at: string;
}

const Mentions = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeMentions = Schema.decodeUnknownSync(Mentions);
const encodeMentions = Schema.encodeSync(Mentions);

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
  name:
    row.role === "primary"
      ? PRIMARY_RUNNER_NAME
      : row.role === "fast"
        ? FAST_VOICE_RUNNER_NAME
        : row.name,
  receivesUserMessages: row.role !== "worker" || row.receives_user_messages === 1,
  subscribedUntilTurn: row.subscribed_until_turn as LogicalSessionRunner["subscribedUntilTurn"],
  subscribedUntilAt: row.subscribed_until_at,
  canManageRunners: row.role === "primary" || row.can_manage_runners === 1,
  task: row.task,
  createdInRunId: row.created_in_run_id,
  caughtUpFrom: row.caught_up_from,
});

/** What a runner's read marks name: one logged update, one chat message or item, or one input of its own. */
export const seenKey = {
  update: (seq: number) => `update:${seq}`,
  item: (id: string) => `item:${id}`,
  input: (messageId: string) => `input:${messageId}`,
};

/**
 * Durable N-runner coordination store for one logical session thread: fencing generations,
 * runner offsets, broadcast speech metadata, private handoffs, and main-thread activity catch-up.
 */
export const makeLogicalSessionStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const activity = makeLogicalSessionActivity(sql);
  const unseen = (threadId: ThreadId, runnerId: LogicalRunnerId, key: Statement.Fragment) =>
    unseenBy(sql, { threadId, runnerId, key });

  const hasSession = (threadId: ThreadId) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM fork_logical_sessions WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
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
      SELECT * FROM fork_logical_session_runners
      WHERE thread_id = ${threadId} AND runner_id = ${runnerId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => (rows[0] ? runnerFromRow(rows[0]) : undefined)),
    );

  const listRunners = (threadId: ThreadId) =>
    sql<RunnerRow>`
      SELECT * FROM fork_logical_session_runners
      WHERE thread_id = ${threadId}
      ORDER BY runner_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(runnerFromRow)),
    );

  const resolveRunnerByPhysicalThread = (physicalThreadId: ThreadId) =>
    sql<RunnerRow>`
      SELECT * FROM fork_logical_session_runners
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
    /** Roles that work on through this stop. */
    keeps: ReadonlyArray<LogicalRunnerRole> = [],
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
        if (keeps.length > 0) {
          yield* sql`
            UPDATE fork_logical_session_runners
            SET generation = ${next}, updated_at = ${now}
            WHERE thread_id = ${threadId} AND status = 'active' AND role IN ${sql.in(keeps)}
          `.pipe(Effect.asVoid);
        }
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
    deleting = false,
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
              caught_up_from = ${now},
              subscribed_until_turn = NULL,
              subscribed_until_at = NULL,
              status = CASE
                WHEN role = 'worker' AND (
                  ${deleting ? 1 : 0} = 1
                  OR created_in_run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId} AND status = 'rolled_back'
                  )
                ) THEN 'removed'
                ELSE 'retired'
              END,
              updated_at = ${now}
          WHERE thread_id = ${threadId} AND status <> 'removed'
        `.pipe(Effect.asVoid);
        yield* sql`DELETE FROM fork_logical_session_seen WHERE thread_id = ${threadId}`.pipe(
          Effect.asVoid,
        );
        if (deleting) {
          yield* sql`DELETE FROM fork_logical_session_posts WHERE thread_id = ${threadId}`.pipe(
            Effect.asVoid,
          );
        }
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
            thread_id, author_runner_id, target_runner_id, kind, text, heard, self_unseen, created_at
          )
          VALUES (
            ${input.threadId}, ${input.authorRunnerId}, NULL, 'speech', ${input.text},
            ${input.heard ?? null}, ${input.selfUnseen === true ? 1 : 0}, ${yield* nowIso}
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
        AND ${unseen(threadId, runnerId, sql`'update:' || seq`)}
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
        AND ${unseen(threadId, runnerId, sql`'update:' || seq`)}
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

  const markSeen = Effect.fn("LogicalSessionStore.markSeen")(function* (input: {
    readonly threadId: ThreadId;
    readonly runnerId: LogicalRunnerId;
    readonly keys: ReadonlyArray<string>;
    /** The message that carries them; they count as read once it exists. */
    readonly viaMessageId: MessageId | null;
  }) {
    if (!Arr.isReadonlyArrayNonEmpty(input.keys)) return;
    yield* sql`
      INSERT INTO fork_logical_session_seen ${sql.insert(
        Arr.map(input.keys, (key) => ({
          thread_id: input.threadId,
          runner_id: input.runnerId,
          item_key: key,
          via_message_id: input.viaMessageId,
        })),
      )}
      ON CONFLICT (thread_id, runner_id, item_key) DO UPDATE SET
        via_message_id = excluded.via_message_id
    `.pipe(Effect.asVoid);
  });

  /** Workers a chat still has, in the order they were created. */
  const listWorkers = (threadId: ThreadId) =>
    sql<RunnerRow>`
      SELECT * FROM fork_logical_session_runners
      WHERE thread_id = ${threadId} AND role = 'worker' AND status <> 'removed'
      ORDER BY rowid
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(runnerFromRow)),
    );

  const addWorker = Effect.fn("LogicalSessionStore.addWorker")(function* (input: {
    readonly threadId: ThreadId;
    readonly runnerId: LogicalRunnerId;
    readonly physicalThreadId: ThreadId;
    readonly name: string;
    readonly task: string;
    readonly receivesUserMessages: boolean;
    readonly canManageRunners: boolean;
  }) {
    const generation = yield* ensureGeneration(input.threadId);
    const now = yield* nowIso;
    yield* sql`
      INSERT INTO fork_logical_session_runners ${sql.insert({
        thread_id: input.threadId,
        runner_id: input.runnerId,
        role: "worker",
        physical_thread_id: input.physicalThreadId,
        generation,
        status: "active",
        updated_at: now,
        name: input.name,
        receives_user_messages: input.receivesUserMessages ? 1 : 0,
        can_manage_runners: input.canManageRunners ? 1 : 0,
        task: input.task,
        created_in_run_id: yield* latestRunId(input.threadId),
        cursor_seq: yield* latestBroadcastSeq(input.threadId),
        caught_up_from: now,
      })}
    `.pipe(Effect.asVoid);
  });

  const removeWorker = Effect.fn("LogicalSessionStore.removeWorker")(function* (
    threadId: ThreadId,
    runnerId: LogicalRunnerId,
  ) {
    const now = yield* nowIso;
    yield* sql`
      UPDATE fork_logical_session_runners
      SET status = 'removed',
          subscribed_until_turn = NULL,
          subscribed_until_at = NULL,
          updated_at = ${now}
      WHERE thread_id = ${threadId} AND runner_id = ${runnerId} AND role = 'worker'
    `.pipe(Effect.asVoid);
  });

  const getUserTurnCount = (threadId: ThreadId) =>
    sql<{ readonly user_turn_count: number }>`
      SELECT user_turn_count FROM fork_logical_sessions WHERE thread_id = ${threadId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.user_turn_count ?? 0),
    );

  const recordUserTurn = Effect.fn("LogicalSessionStore.recordUserTurn")(function* (
    threadId: ThreadId,
    turnOrdinal: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* nowIso;
        yield* sql`
          INSERT INTO fork_logical_sessions (
            thread_id, generation, reset_generation, user_turn_count, last_turn_ordinal, updated_at
          )
          VALUES (${threadId}, 1, 1, 0, 0, ${now})
          ON CONFLICT (thread_id) DO NOTHING
        `.pipe(Effect.asVoid);
        const rows = yield* sql<{
          readonly user_turn_count: number;
          readonly last_turn_ordinal: number;
        }>`
          SELECT user_turn_count, last_turn_ordinal
          FROM fork_logical_sessions
          WHERE thread_id = ${threadId}
        `;
        const current = rows[0];
        if (current !== undefined && turnOrdinal <= current.last_turn_ordinal) {
          return current.user_turn_count;
        }
        const updated = yield* sql<{ readonly user_turn_count: number }>`
          UPDATE fork_logical_sessions
          SET user_turn_count = user_turn_count + 1,
              last_turn_ordinal = ${turnOrdinal},
              updated_at = ${now}
          WHERE thread_id = ${threadId}
          RETURNING user_turn_count
        `;
        return updated[0]?.user_turn_count ?? 1;
      }),
    );
  });

  const setWorkerSubscription = Effect.fn("LogicalSessionStore.setWorkerSubscription")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runnerId: LogicalRunnerId;
      readonly subscribed: boolean;
      readonly turns?: number | undefined;
      readonly idleMinutes?: number | undefined;
      readonly extendOnly?: boolean | undefined;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const nowDate = yield* DateTime.now;
          const now = DateTime.formatIso(nowDate);
          if (!input.subscribed) {
            yield* sql`
              UPDATE fork_logical_session_runners
              SET receives_user_messages = 0,
                  subscribed_until_turn = NULL,
                  subscribed_until_at = NULL,
                  updated_at = ${now}
              WHERE thread_id = ${input.threadId}
                AND runner_id = ${input.runnerId}
                AND role = 'worker'
                AND status <> 'removed'
            `.pipe(Effect.asVoid);
            return { subscribed: false as const, untilTurn: null, untilAt: null };
          }
          const sessionRows = yield* sql<{ readonly user_turn_count: number }>`
            SELECT user_turn_count FROM fork_logical_sessions WHERE thread_id = ${input.threadId}
          `;
          const runnerRows = yield* sql<{
            readonly receives_user_messages: number;
            readonly subscribed_until_turn: number | null;
            readonly subscribed_until_at: string | null;
          }>`
            SELECT receives_user_messages, subscribed_until_turn, subscribed_until_at
            FROM fork_logical_session_runners
            WHERE thread_id = ${input.threadId}
              AND runner_id = ${input.runnerId}
              AND role = 'worker'
              AND status <> 'removed'
          `;
          const current = runnerRows[0];
          if (current === undefined) {
            return { subscribed: false as const, untilTurn: null, untilAt: null };
          }
          if (
            input.extendOnly === true &&
            (current.receives_user_messages === 1 ||
              (current.subscribed_until_turn === null && current.subscribed_until_at === null))
          ) {
            return {
              subscribed: current.receives_user_messages === 1,
              untilTurn: current.subscribed_until_turn,
              untilAt: current.subscribed_until_at,
            };
          }
          const userTurnCount = sessionRows[0]?.user_turn_count ?? 0;
          const turns = input.turns ?? DEFAULT_SUBSCRIPTION_TURNS;
          const idleMinutes = input.idleMinutes ?? DEFAULT_SUBSCRIPTION_IDLE_MINUTES;
          const targetTurn = userTurnCount + turns;
          const targetAtMs = DateTime.toEpochMillis(nowDate) + idleMinutes * 60_000;
          let untilTurn = targetTurn;
          let untilAt = DateTime.formatIso(DateTime.makeUnsafe(targetAtMs));
          if (input.extendOnly === true) {
            if (
              current.subscribed_until_turn !== null &&
              current.subscribed_until_turn > untilTurn
            ) {
              untilTurn = current.subscribed_until_turn;
            }
            if (current.subscribed_until_at !== null) {
              const existingMs = Date.parse(current.subscribed_until_at);
              if (Number.isFinite(existingMs) && existingMs > targetAtMs) {
                untilAt = current.subscribed_until_at;
              }
            }
          }
          yield* sql`
            UPDATE fork_logical_session_runners
            SET receives_user_messages = 0,
                subscribed_until_turn = ${untilTurn},
                subscribed_until_at = ${untilAt},
                updated_at = ${now}
            WHERE thread_id = ${input.threadId}
              AND runner_id = ${input.runnerId}
              AND role = 'worker'
              AND status <> 'removed'
          `.pipe(Effect.asVoid);
          return { subscribed: true as const, untilTurn, untilAt };
        }),
      );
    },
  );

  const latestRunId = (threadId: ThreadId) =>
    sql<{ readonly run_id: RunId }>`
      SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status NOT IN ('queued', 'rolled_back')
      ORDER BY ordinal DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.run_id ?? null),
    );

  /** The newest message in the chat that a run has taken, for a runner's text to stand below. */
  const latestReadMessageId = (threadId: ThreadId) =>
    sql<{ readonly message_id: MessageId }>`
      SELECT json_extract(item.payload_json, '$.messageId') AS message_id
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_message'
        AND item.status <> 'pending'
        AND json_extract(item.payload_json, '$.steerDropped') IS NULL
        AND run.status IS NOT 'rolled_back'
      ORDER BY item.ordinal DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.message_id),
    );

  /**
   * What was sent to a runner that its running turn has not taken yet. Only the user's words and
   * mentions keep it from speaking, and what any message says it `missed`, which counts as read.
   * Of what waits for its next turn, only mentions: the user's words there are for that turn.
   */
  const pendingInput = (runner: LogicalSessionRunner) =>
    sql<{
      readonly message_id: MessageId;
      readonly text: string;
      readonly created_by: string;
      readonly is_post: number;
      readonly missed: string | null;
    }>`
      SELECT message.message_id,
             instr(message.message_id, ${RUNNER_POST_MESSAGE_ID_PREFIX}) > 0 AS is_post,
             (
               SELECT json_extract(record.value, '$.payload.missed')
               FROM json_each(message.payload_json, '$.context.records') AS record
               WHERE json_extract(record.value, '$.kind') = ${LOGICAL_TURN_CONTEXT_KIND}
             ) AS missed,
             json_extract(message.payload_json, '$.text') AS text,
             json_extract(message.payload_json, '$.createdBy') AS created_by
      FROM orchestration_v2_projection_messages AS message
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
      WHERE message.thread_id = ${runner.physicalThreadId}
        AND (
          (run.status IS 'queued' AND is_post)
          OR (
            message.message_id IN (
              SELECT json_extract(item.payload_json, '$.messageId')
              FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${runner.physicalThreadId}
                AND item.type = 'user_message'
                AND item.status = 'pending'
                AND json_extract(item.payload_json, '$.steerDropped') IS NULL
            )
            AND (is_post OR created_by = 'user' OR missed IS NOT NULL)
          )
        )
        AND ${unseen(runner.threadId, runner.runnerId, sql`'input:' || message.message_id`)}
      ORDER BY message.created_at
    `.pipe(NodeSqliteClient.readOnly);

  /** Whether a runner has had no message since it was created or its chat was rolled back. */
  const startsOut = (runner: LogicalSessionRunner) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_messages
      WHERE thread_id = ${runner.physicalThreadId}
        AND role = 'user'
        AND created_at >= ${runner.caughtUpFrom}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length === 0),
    );

  const hasUserMessage = (physicalThreadId: ThreadId) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_messages
      WHERE thread_id = ${physicalThreadId} AND role = 'user' LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

  const messageExists = (messageId: MessageId) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

  const addPost = Effect.fn("LogicalSessionStore.addPost")(function* (input: {
    readonly threadId: ThreadId;
    readonly authorName: string;
    readonly text: string;
    readonly mentions: ReadonlyArray<string>;
  }) {
    const rows = yield* sql<{ readonly seq: number }>`
      INSERT INTO fork_logical_session_posts ${sql.insert({
        thread_id: input.threadId,
        author_name: input.authorName,
        text: input.text,
        mentions_json: encodeMentions(input.mentions),
        main_run_id: yield* latestRunId(input.threadId),
        created_at: yield* nowIso,
      })}
      RETURNING seq
    `;
    return rows[0]!.seq;
  });

  /** Oldest first. A post made in a run that was rolled back is kept but not shown. */
  const recentPosts = (threadId: ThreadId, limit: number) =>
    sql<PostRow>`
      SELECT post.seq, post.author_name, post.text, post.mentions_json, post.created_at
      FROM fork_logical_session_posts AS post
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = post.main_run_id
      WHERE post.thread_id = ${threadId} AND run.status IS NOT 'rolled_back'
      ORDER BY post.seq DESC LIMIT ${limit}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) =>
        rows.toReversed().map((row): RunnerPost => ({
          from: row.author_name,
          text: row.text,
          mentions: decodeMentions(row.mentions_json),
          at: row.created_at,
        })),
      ),
    );

  return {
    hasSession,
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
    activitySince: activity.since,
    unreadConversation: activity.unread,
    markSeen,
    listWorkers,
    addWorker,
    removeWorker,
    getUserTurnCount,
    recordUserTurn,
    setWorkerSubscription,
    latestReadMessageId,
    pendingInput,
    messageExists,
    startsOut,
    hasUserMessage,
    addPost,
    recentPosts,
  };
});

export type LogicalSessionStore = Effect.Success<typeof makeLogicalSessionStore>;
