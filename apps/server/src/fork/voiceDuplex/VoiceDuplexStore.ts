import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  VOICE_FAST_ID_PREFIX,
  type VoiceDuplexTrack,
  type VoiceDuplexUpdate,
  type VoiceDuplexUpdateKind,
} from "@t3tools/contracts/fork/voiceDuplex";
import { LIVE_VOICE_CONTEXT_KIND } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { rewriteVoiceMessageForNonAudioModel } from "@t3tools/shared/fork/voiceTranscription";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

import { heardOf } from "./voiceDuplexContext.ts";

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

const ActivityMessage = OrchestrationV2ConversationMessageJson.mapFields(
  Struct.pick(["id", "role", "text", "attachments", "context", "voiceTranscripts"]),
);
const decodeActivityMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ActivityMessage));
const SpeechItem = Schema.Struct({
  toolName: Schema.String,
  output: Schema.optionalKey(Schema.Unknown),
});
const decodeSpeechItem = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechItem));

/** A message in words: a recording is its transcript. */
const messageLine = ({ id, role, voiceTranscripts, ...message }: typeof ActivityMessage.Type) => {
  const text =
    voiceTranscripts === undefined
      ? message.text
      : rewriteVoiceMessageForNonAudioModel({
          ...message,
          messageId: id,
          text: stripAttachmentOnlyBootstrapPrompt(message.text),
          voiceTranscripts,
        }).text;
  return `${role === "user" ? "User" : "Written answer"}: ${excerpt(text)}`;
};

const speechLine = (item: typeof SpeechItem.Type) => {
  const spoken = spokenMessageFromToolItem(item);
  if (spoken === undefined || spoken.heardCount === 0) return undefined;
  const heard = heardOf(spoken);
  return `Spoken answer${heard === undefined ? "" : ` (${heard})`}: ${excerpt(spoken.text)}`;
};

interface ActivityRow {
  readonly at: string;
  readonly payload_json: string;
}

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

  /**
   * What happened in the chat after the fast agent's last message: what it did not hear itself,
   * written and spoken answers, edited files.
   */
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
    // A transcript comes seconds after its message and leaves the message's updated_at alone.
    const messages = yield* sql<ActivityRow>`
      SELECT
        message.payload_json,
        CASE
          WHEN message.role = 'user' AND json_extract(run.payload_json, '$.startedAt') > message.updated_at
            THEN json_extract(run.payload_json, '$.startedAt')
          ELSE message.updated_at
        END AS at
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
          OR (
            message.role = 'user'
            AND EXISTS (
              SELECT 1 FROM json_each(message.payload_json, '$.voiceTranscripts') AS transcript
              WHERE json_extract(transcript.value, '$.status') = 'completed'
                AND json_extract(transcript.value, '$.updatedAt') > ${since}
            )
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
      ORDER BY at DESC, message.created_at DESC, message.message_id DESC
      LIMIT ${MAX_ACTIVITY_MESSAGES}
    `.pipe(NodeSqliteClient.readOnly);
    // Speech that answers a message both agents got is among the stored updates instead.
    const speeches = yield* sql<ActivityRow>`
      SELECT item.updated_at AS at, item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = item.run_id
      WHERE item.thread_id = ${input.threadId}
        AND item.type = 'dynamic_tool'
        AND item.inline_work_output = 1
        AND item.status NOT IN ('running', 'failed')
        AND run.status IS NOT 'rolled_back'
        AND item.updated_at > ${since}
        AND json_extract(item.payload_json, '$.toolName') LIKE ${`%${VOICE_SPEAK_TOOL_NAME}`}
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_messages AS answered,
            json_each(answered.payload_json, '$.context.records') AS record
          WHERE answered.message_id = json_extract(item.payload_json, '$.input.afterMessageId')
            AND json_extract(record.value, '$.kind') = ${LIVE_VOICE_CONTEXT_KIND}
            AND json_extract(record.value, '$.payload.duplex') IS NOT NULL
        )
      ORDER BY item.updated_at DESC, item.ordinal DESC
      LIMIT ${MAX_ACTIVITY_MESSAGES}
    `.pipe(NodeSqliteClient.readOnly);
    const files = yield* sql<{ readonly file_name: string }>`
      SELECT DISTINCT json_extract(payload_json, '$.fileName') AS file_name
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${input.threadId} AND type = 'file_change' AND status = 'completed'
        AND updated_at > ${since}
      LIMIT ${MAX_ACTIVITY_FILES}
    `.pipe(NodeSqliteClient.readOnly);
    const spoken = yield* Effect.forEach(speeches, ({ at, payload_json }) =>
      Effect.map(decodeSpeechItem(payload_json), (item) => ({ at, line: speechLine(item) })),
    );
    const written = yield* Effect.forEach(messages, ({ at, payload_json }) =>
      Effect.map(decodeActivityMessage(payload_json), (message) => ({
        at,
        line: messageLine(message),
      })),
    );
    const newestFirst = [...spoken, ...written]
      .flatMap(({ at, line }) => (line === undefined ? [] : [{ at, line }]))
      .toSorted((left, right) => right.at.localeCompare(left.at))
      .slice(0, MAX_ACTIVITY_MESSAGES);
    const lines: Array<string> = [];
    let length = 0;
    for (const { line } of newestFirst) {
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
