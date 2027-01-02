import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import { LIVE_VOICE_CONTEXT_KIND } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import {
  extractLiveVoiceContext,
  speakingPolicyOfLiveVoice,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { rewriteVoiceMessageForNonAudioModel } from "@t3tools/shared/fork/voiceTranscription";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";

import { heardOf } from "../voiceDuplex/voiceDuplexContext.ts";

const MAX_ACTIVITY_MESSAGE_CHARS = 2_000;
const MAX_ACTIVITY_CHARS = 8_000;
const MAX_ACTIVITY_MESSAGES = 20;
const MAX_ACTIVITY_FILES = 20;

interface ActivityRow {
  readonly at: string;
  readonly payload_json: string;
}

interface MessageActivityRow extends ActivityRow {
  readonly run_id: string | null;
  readonly run_user_message_id: string | null;
}

const excerpt = (text: string) =>
  text.length <= MAX_ACTIVITY_MESSAGE_CHARS
    ? text
    : `${text.slice(0, MAX_ACTIVITY_MESSAGE_CHARS - 1)}…`;

const ActivityMessage = OrchestrationV2ConversationMessageJson.mapFields(
  Struct.pick(["id", "role", "text", "attachments", "context", "voiceTranscripts"]),
);
const decodeActivityMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ActivityMessage));
const SeedUserMessage = OrchestrationV2ConversationMessageJson.mapFields(
  Struct.pick(["id", "context"]),
);
const decodeSeedUserMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(SeedUserMessage));
const PolicyTurnItem = Schema.Struct({
  type: Schema.Literals(["user_message", "assistant_message"]),
  runId: Schema.NullOr(Schema.String),
  messageId: Schema.String,
  status: Schema.String,
  steerDropped: Schema.optional(Schema.Boolean),
  context: OrchestrationV2ConversationMessageJson.fields.context,
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodePolicyTurnItem = Schema.decodeUnknownEffect(Schema.fromJsonString(PolicyTurnItem));
const SpeechItem = Schema.Struct({
  toolName: Schema.String,
  output: Schema.optionalKey(Schema.Unknown),
});
const decodeSpeechItem = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechItem));

const withheldToolOnlyMessageIds = Effect.fn("LogicalSessionActivity.withheldToolOnlyMessageIds")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    decodedMessages: ReadonlyArray<{
      readonly runId: string | null;
      readonly runUserMessageId: string | null;
      readonly message: typeof ActivityMessage.Type;
    }>,
  ) {
    const assistantRows = decodedMessages.filter(
      ({ runId, message }) =>
        runId !== null && message.role === "assistant" && !message.attachments?.length,
    );
    const withheld = new Set<string>();
    if (assistantRows.length === 0) return withheld;

    const runIds = [...new Set(assistantRows.map(({ runId }) => runId!))];
    const seedUserMessageIdByRun = new Map<string, string>();
    for (const { runId, runUserMessageId } of assistantRows) {
      if (runId !== null && runUserMessageId !== null) {
        seedUserMessageIdByRun.set(runId, runUserMessageId);
      }
    }

    const policyByRun = new Map<string, LogicalSpeakingPolicy>();
    const seedMessageIds = [...new Set(seedUserMessageIdByRun.values())];
    if (seedMessageIds.length > 0) {
      const seedRows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${threadId}
          AND message_id IN ${sql.in(seedMessageIds)}
      `.pipe(NodeSqliteClient.readOnly);
      const seedPolicyByMessageId = new Map<string, LogicalSpeakingPolicy>();
      for (const { payload_json } of seedRows) {
        const seed = yield* decodeSeedUserMessage(payload_json);
        seedPolicyByMessageId.set(
          seed.id,
          speakingPolicyOfLiveVoice(extractLiveVoiceContext(seed.context)),
        );
      }
      for (const [runId, userMessageId] of seedUserMessageIdByRun) {
        const policy = seedPolicyByMessageId.get(userMessageId);
        if (policy !== undefined) policyByRun.set(runId, policy);
      }
    }

    const turnItemRows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND run_id IN ${sql.in(runIds)}
        AND type IN ('user_message', 'assistant_message')
      ORDER BY ordinal ASC
    `.pipe(NodeSqliteClient.readOnly);
    const seenAssistantItems = new Set<string>();
    for (const { payload_json } of turnItemRows) {
      const item = yield* decodePolicyTurnItem(payload_json);
      if (item.runId === null) continue;
      if (item.type === "user_message") {
        if (item.steerDropped === true || item.status === "pending") continue;
        policyByRun.set(
          item.runId,
          speakingPolicyOfLiveVoice(extractLiveVoiceContext(item.context)),
        );
      } else {
        seenAssistantItems.add(item.messageId);
        if (!item.attachments?.length && policyByRun.get(item.runId) === "tool_only") {
          withheld.add(item.messageId);
        }
      }
    }
    for (const { runId, message } of assistantRows) {
      if (!seenAssistantItems.has(message.id) && policyByRun.get(runId!) === "tool_only") {
        withheld.add(message.id);
      }
    }
    return withheld;
  },
);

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

/**
 * Summarizes main-thread conversation activity after a physical runner's last user message:
 * messages it did not hear, written and non-duplex spoken answers, and edited files.
 */
export const makeLogicalSessionActivity = (sql: SqlClient.SqlClient) =>
  Effect.fn("LogicalSessionActivity.since")(function* (input: {
    readonly threadId: ThreadId;
    readonly physicalThreadId: ThreadId;
    readonly messageId: MessageId;
    readonly heardMessageIdPrefix?: string | undefined;
    readonly fromStart?: boolean | undefined;
  }) {
    const since =
      input.fromStart === true
        ? ""
        : (yield* sql<{ readonly created_at: string | null }>`
            SELECT MAX(created_at) AS created_at FROM orchestration_v2_projection_messages
            WHERE thread_id = ${input.physicalThreadId} AND role = 'user'
          `.pipe(NodeSqliteClient.readOnly))[0]?.created_at;
    if (since == null) return undefined;
    const heardClause =
      input.fromStart === true || input.heardMessageIdPrefix === undefined
        ? sql`1 = 1`
        : sql`NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages AS heard
            WHERE heard.message_id = ${input.heardMessageIdPrefix} || message.message_id
          )`;
    // A transcript comes seconds after its message and leaves the message's updated_at alone.
    const messages = yield* sql<MessageActivityRow>`
      SELECT
        message.payload_json,
        message.run_id,
        json_extract(run.payload_json, '$.userMessageId') AS run_user_message_id,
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
        AND ${heardClause}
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
    // Speech that answers a message both runners got is among the stored updates instead,
    // except when rebuilding from start after rollback cleared stored updates.
    const duplexSpeechClause =
      input.fromStart === true
        ? sql`1 = 1`
        : sql`NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_messages AS answered,
              json_each(answered.payload_json, '$.context.records') AS record
            WHERE answered.message_id = json_extract(item.payload_json, '$.input.afterMessageId')
              AND json_extract(record.value, '$.kind') = ${LIVE_VOICE_CONTEXT_KIND}
              AND json_extract(record.value, '$.payload.duplex') IS NOT NULL
          )`;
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
        AND ${duplexSpeechClause}
      ORDER BY item.updated_at DESC, item.ordinal DESC
      LIMIT ${MAX_ACTIVITY_MESSAGES}
    `.pipe(NodeSqliteClient.readOnly);
    const files = yield* sql<{ readonly file_name: string }>`
      SELECT DISTINCT json_extract(item.payload_json, '$.fileName') AS file_name
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = item.run_id
      WHERE item.thread_id = ${input.threadId}
        AND item.type = 'file_change'
        AND item.status = 'completed'
        AND run.status IS NOT 'rolled_back'
        AND item.updated_at > ${since}
      LIMIT ${MAX_ACTIVITY_FILES}
    `.pipe(NodeSqliteClient.readOnly);
    const spoken = yield* Effect.forEach(speeches, ({ at, payload_json }) =>
      Effect.map(decodeSpeechItem(payload_json), (item) => ({ at, line: speechLine(item) })),
    );
    const decodedMessages = yield* Effect.forEach(
      messages,
      ({ at, payload_json, run_id, run_user_message_id }) =>
        Effect.map(decodeActivityMessage(payload_json), (message) => ({
          at,
          runId: run_id,
          runUserMessageId: run_user_message_id,
          message,
        })),
    );
    const withheldIds = yield* withheldToolOnlyMessageIds(sql, input.threadId, decodedMessages);
    const written = decodedMessages.flatMap(({ at, message }) =>
      message.role === "assistant" && withheldIds.has(message.id)
        ? []
        : [{ at, line: messageLine(message) }],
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
