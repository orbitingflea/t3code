import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  VOICE_FAST_ID_PREFIX,
  type VoiceDuplexTrack,
  type VoiceDuplexUpdate,
  type VoiceDuplexUpdateKind,
} from "@t3tools/contracts/fork/voiceDuplex";
import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const MAX_ACTIVITY_MESSAGE_CHARS = 2_000;
const MAX_ACTIVITY_CHARS = 8_000;
const MAX_ACTIVITY_MESSAGES = 20;
const MAX_ACTIVITY_FILES = 20;

interface StoredUpdate {
  readonly seq: number;
  readonly update: VoiceDuplexUpdate;
}

interface UpdateRow {
  readonly seq: number;
  readonly kind: VoiceDuplexUpdateKind;
  readonly text: string;
  readonly heard: string | null;
}

const draftIdOf = (seq: number) => `draft-${seq}`;

const updateFromRow = ({ seq, kind, text, heard }: UpdateRow): StoredUpdate => ({
  seq,
  update: {
    kind,
    text,
    ...(heard === null ? {} : { heard }),
    ...(kind === "draft" ? { draftId: draftIdOf(seq) } : {}),
  },
});

const excerpt = (text: string) =>
  text.length <= MAX_ACTIVITY_MESSAGE_CHARS
    ? text
    : `${text.slice(0, MAX_ACTIVITY_MESSAGE_CHARS - 1)}…`;

export const ensureVoiceDuplexSchema = Effect.fn("VoiceDuplexStore.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_voice_duplex_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      heard TEXT,
      delivered INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_voice_duplex_updates_recipient_idx
      ON fork_voice_duplex_updates (thread_id, recipient, delivered, seq)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_voice_duplex_cursors (
      thread_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      message_id TEXT NOT NULL,
      through_seq INTEGER NOT NULL,
      PRIMARY KEY (thread_id, recipient, message_id)
    )
  `;
});

/** What each of the two voice agents still has to be told about the other, kept across restarts. */
export const makeVoiceDuplexStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const add = Effect.fn("VoiceDuplexStore.add")(function* (input: {
    readonly threadId: ThreadId;
    readonly recipient: VoiceDuplexTrack;
    readonly kind: VoiceDuplexUpdateKind;
    readonly text: string;
    readonly heard?: string | undefined;
  }) {
    const rows = yield* sql<UpdateRow>`
      INSERT INTO fork_voice_duplex_updates (thread_id, recipient, kind, text, heard)
      VALUES (${input.threadId}, ${input.recipient}, ${input.kind}, ${input.text}, ${input.heard ?? null})
      RETURNING seq, kind, text, heard
    `;
    return updateFromRow(rows[0]!);
  });

  const undelivered = (threadId: ThreadId, recipient: VoiceDuplexTrack) =>
    sql<UpdateRow>`
      SELECT seq, kind, text, heard FROM fork_voice_duplex_updates
      WHERE thread_id = ${threadId} AND recipient = ${recipient} AND delivered = 0
      ORDER BY seq
    `.pipe(Effect.map((rows) => rows.map(updateFromRow)));

  const markDelivered = (updates: ReadonlyArray<StoredUpdate>) =>
    updates.length === 0
      ? Effect.void
      : sql`
          UPDATE fork_voice_duplex_updates SET delivered = 1
          WHERE seq IN ${sql.in(updates.map(({ seq }) => seq))}
        `.pipe(Effect.asVoid);

  const recordMessageDelivery = Effect.fn("VoiceDuplexStore.recordMessageDelivery")(function* (
    threadId: ThreadId,
    recipient: VoiceDuplexTrack,
    messageId: MessageId,
    updates: ReadonlyArray<StoredUpdate>,
  ) {
    yield* markDelivered(updates);
    yield* sql`
      INSERT INTO fork_voice_duplex_cursors (thread_id, recipient, message_id, through_seq)
      VALUES (
        ${threadId},
        ${recipient},
        ${messageId},
        COALESCE(
          (
            SELECT MAX(seq) FROM fork_voice_duplex_updates
            WHERE thread_id = ${threadId}
              AND recipient = ${recipient}
              AND delivered > 0
          ),
          0
        )
      )
      ON CONFLICT (thread_id, recipient, message_id) DO NOTHING
    `.pipe(Effect.asVoid);
  });

  const unreadSpeech = Effect.fn("VoiceDuplexStore.unreadSpeech")(function* (
    threadId: ThreadId,
    recipient: VoiceDuplexTrack,
    afterMessageId: MessageId,
  ) {
    const cursorRows = yield* sql<{ readonly through_seq: number }>`
      SELECT through_seq FROM fork_voice_duplex_cursors
      WHERE thread_id = ${threadId}
        AND recipient = ${recipient}
        AND message_id = ${afterMessageId}
    `;
    const throughSeq = cursorRows[0]?.through_seq;
    const rows =
      throughSeq === undefined
        ? yield* sql<UpdateRow>`
            SELECT seq, kind, text, heard FROM fork_voice_duplex_updates
            WHERE thread_id = ${threadId}
              AND recipient = ${recipient}
              AND kind = 'speech'
              AND delivered = 0
            ORDER BY seq
          `
        : yield* sql<UpdateRow>`
            SELECT seq, kind, text, heard FROM fork_voice_duplex_updates
            WHERE thread_id = ${threadId}
              AND recipient = ${recipient}
              AND kind = 'speech'
              AND (delivered = 0 OR (delivered = 1 AND seq > ${throughSeq}))
            ORDER BY seq
          `;
    return rows.map(updateFromRow);
  });

  const markAcknowledged = (updates: ReadonlyArray<StoredUpdate>) =>
    updates.length === 0
      ? Effect.void
      : sql`
          UPDATE fork_voice_duplex_updates SET delivered = 2
          WHERE seq IN ${sql.in(updates.map(({ seq }) => seq))}
        `.pipe(Effect.asVoid);

  const draftText = (threadId: ThreadId, draftId: string) =>
    sql<{ readonly text: string }>`
      SELECT text FROM fork_voice_duplex_updates
      WHERE thread_id = ${threadId} AND recipient = 'fast' AND kind = 'draft'
        AND ('draft-' || seq) = ${draftId}
    `.pipe(Effect.map((rows) => rows[0]?.text));

  const messageRun = (messageId: MessageId) =>
    sql<{ readonly run_id: RunId | null }>`
      SELECT run_id FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}
    `.pipe(Effect.map((rows) => rows[0]?.run_id ?? undefined));

  /** What the chat showed after the fast agent's last message: what it did not hear itself, answers, edited files. */
  const activitySince = Effect.fn("VoiceDuplexStore.activitySince")(function* (input: {
    readonly threadId: ThreadId;
    readonly fastThreadId: ThreadId;
    readonly messageId: MessageId;
  }) {
    const since = (yield* sql<{ readonly created_at: string | null }>`
      SELECT MAX(created_at) AS created_at FROM orchestration_v2_projection_messages
      WHERE thread_id = ${input.fastThreadId} AND role = 'user'
    `.pipe(NodeSqliteClient.readOnly))[0]?.created_at;
    if (since == null) return undefined;
    const messages = yield* sql<{ readonly role: string; readonly text: string }>`
      SELECT message.role, json_extract(message.payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages AS message
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = message.run_id
      WHERE message.thread_id = ${input.threadId}
        AND message.streaming = 0
        AND message.message_id <> ${input.messageId}
        AND (
          message.updated_at > ${since}
          OR (
            message.role = 'user'
            AND json_extract(run.payload_json, '$.startedAt') > ${since}
          )
        )
        AND (
          message.role = 'assistant'
          OR (message.role = 'user' AND json_extract(message.payload_json, '$.createdBy') = 'user')
        )
        AND trim(replace(json_extract(message.payload_json, '$.text'), ${SPOKEN_CALL_SILENT_REPLY}, '')) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS heard
          WHERE heard.message_id = ${VOICE_FAST_ID_PREFIX} || message.message_id
        )
        AND (
          run.run_id IS NULL
          OR (
            run.status NOT IN ('queued', 'preparing', 'starting', 'rolled_back')
            AND NOT (
              run.status = 'cancelled'
              AND json_extract(run.payload_json, '$.startedAt') IS NULL
              AND json_extract(run.payload_json, '$.restartContinuationOfRunId') IS NULL
            )
          )
        )
      ORDER BY
        CASE
          WHEN message.role = 'user' AND json_extract(run.payload_json, '$.startedAt') > message.updated_at
            THEN json_extract(run.payload_json, '$.startedAt')
          ELSE message.updated_at
        END DESC,
        message.created_at DESC,
        message.message_id DESC
      LIMIT ${MAX_ACTIVITY_MESSAGES}
    `.pipe(NodeSqliteClient.readOnly);
    const files = yield* sql<{ readonly file_name: string }>`
      SELECT DISTINCT json_extract(payload_json, '$.fileName') AS file_name
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${input.threadId} AND type = 'file_change' AND status = 'completed'
        AND updated_at > ${since}
      LIMIT ${MAX_ACTIVITY_FILES}
    `.pipe(NodeSqliteClient.readOnly);
    const lines: Array<string> = [];
    let length = 0;
    for (const { role, text } of messages) {
      const line = `${role === "user" ? "User" : "Written answer"}: ${excerpt(text)}`;
      length += line.length;
      if (length > MAX_ACTIVITY_CHARS) break;
      lines.unshift(line);
    }
    if (files.length > 0) {
      lines.push(`Files changed: ${files.map(({ file_name }) => file_name).join(", ")}`);
    }
    return lines.length === 0 ? undefined : lines.join("\n");
  });

  return {
    add,
    undelivered,
    markDelivered,
    recordMessageDelivery,
    unreadSpeech,
    markAcknowledged,
    draftText,
    messageRun,
    activitySince,
  };
});

export type VoiceDuplexStore = Effect.Success<typeof makeVoiceDuplexStore>;
