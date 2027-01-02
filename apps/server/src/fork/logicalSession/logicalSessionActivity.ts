import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LogicalRunnerId, LogicalSessionRunner } from "@t3tools/contracts/fork/logicalSession";
import { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import { LIVE_VOICE_CONTEXT_KIND } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { speakingPolicyOfContext } from "@t3tools/shared/fork/logicalTurnPrompt";
import { rewriteVoiceMessageForNonAudioModel } from "@t3tools/shared/fork/voiceTranscription";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  MESSAGE_USER_TOOL_NAME,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
  spokenMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Struct from "effect/Struct";

import { heardOf } from "../voiceDuplex/voiceDuplexContext.ts";

const MAX_ACTIVITY_MESSAGE_CHARS = 2_000;
const MAX_ACTIVITY_CHARS = 8_000;
const MAX_ACTIVITY_MESSAGES = 20;
const MAX_ACTIVITY_FILES = 20;
/** A catch-up message carries whole messages, so its limits only bound a runaway one. */
const MAX_UNREAD_MESSAGE_CHARS = 8_000;
const MAX_UNREAD_CHARS = 32_000;
const MAX_UNREAD_MESSAGES = 200;

interface ActivityRow {
  readonly key: string;
  readonly at: string;
  readonly payload_json: string;
}

interface MessageActivityRow extends ActivityRow {
  readonly run_id: string | null;
  readonly run_user_message_id: string | null;
}

/**
 * Whether a runner has not read what `key` names. What a message carries is read once a turn has
 * taken that message, which one that waits or was cancelled in the queue has not.
 */
export const unseenBy = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runnerId: LogicalRunnerId;
    readonly key: Statement.Fragment;
  },
) => sql`NOT EXISTS (
  SELECT 1 FROM fork_logical_session_seen AS seen
  WHERE seen.thread_id = ${input.threadId}
    AND seen.runner_id = ${input.runnerId}
    AND seen.item_key = ${input.key}
    AND (
      seen.via_message_id IS NULL
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS via
        LEFT JOIN orchestration_v2_projection_runs AS via_run ON via_run.run_id = via.run_id
        WHERE via.message_id = seen.via_message_id
          AND via_run.status IS NOT 'queued'
          AND NOT (
            via_run.status IS 'cancelled'
            AND json_extract(via_run.payload_json, '$.startedAt') IS NULL
            AND json_extract(via_run.payload_json, '$.restartContinuationOfRunId') IS NULL
          )
      )
    )
)`;

const excerpt = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;

const ActivityMessage = OrchestrationV2ConversationMessageJson.mapFields(
  Struct.pick(["id", "role", "text", "attachments", "context", "voiceTranscripts"]),
);
const decodeActivityMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ActivityMessage));
const SeedUserMessage = OrchestrationV2ConversationMessageJson.mapFields(
  Struct.pick(["id", "context"]),
);
const decodeSeedUserMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(SeedUserMessage));
const PolicyTurnItem = Schema.Struct({
  type: Schema.Literals(["user_message", "notification", "assistant_message"]),
  runId: Schema.NullOr(Schema.String),
  messageId: Schema.optional(Schema.String),
  speakingPolicy: Schema.optional(LogicalSpeakingPolicy),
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
        seedPolicyByMessageId.set(seed.id, speakingPolicyOfContext(seed.context));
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
        AND type IN ('user_message', 'notification', 'assistant_message')
      ORDER BY ordinal ASC
    `.pipe(NodeSqliteClient.readOnly);
    const seenAssistantItems = new Set<string>();
    for (const { payload_json } of turnItemRows) {
      const item = yield* decodePolicyTurnItem(payload_json);
      if (item.runId === null) continue;
      if (item.type !== "assistant_message") {
        if (item.steerDropped === true || item.status === "pending") continue;
        policyByRun.set(
          item.runId,
          item.type === "notification"
            ? (item.speakingPolicy ?? "direct")
            : speakingPolicyOfContext(item.context),
        );
      } else if (item.messageId !== undefined) {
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
const messageLine = (
  { id, role, voiceTranscripts, ...message }: typeof ActivityMessage.Type,
  maxChars: number,
) => {
  const text =
    voiceTranscripts === undefined
      ? message.text
      : rewriteVoiceMessageForNonAudioModel({
          ...message,
          messageId: id,
          text: stripAttachmentOnlyBootstrapPrompt(message.text),
          voiceTranscripts,
        }).text;
  return `${role === "user" ? "User" : "Written answer"}: ${excerpt(text, maxChars)}`;
};

const speechLine = (item: typeof SpeechItem.Type, maxChars: number) => {
  const sent = sentMessageFromToolItem(item);
  if (sent !== undefined) return `Written answer: ${excerpt(sent, maxChars)}`;
  const spoken = spokenMessageFromToolItem(item);
  if (spoken === undefined || spoken.heardCount === 0) return undefined;
  const heard = heardOf(spoken);
  return `Spoken answer${heard === undefined ? "" : ` (${heard})`}: ${excerpt(spoken.text, maxChars)}`;
};

interface ConversationEntry {
  readonly key: string;
  readonly at: string;
  readonly line: string;
}

/** The two readers of what the user and the assistant said in a main thread. */
export const makeLogicalSessionActivity = (sql: SqlClient.SqlClient) => {
  const conversation = Effect.fn("LogicalSessionActivity.conversation")(function* (input: {
    readonly threadId: ThreadId;
    readonly exceptMessageId: MessageId | null;
    readonly since: string;
    readonly include: (key: Statement.Fragment) => Statement.Fragment;
    readonly includeSpeech: Statement.Fragment;
    readonly speechTools: ReadonlyArray<string>;
    readonly maxMessages: number;
    readonly maxMessageChars: number;
  }) {
    // A transcript comes seconds after its message and leaves the message's updated_at alone.
    const messages = yield* sql<MessageActivityRow>`
      SELECT
        'item:' || message.message_id AS key,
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
        AND message.message_id IS NOT ${input.exceptMessageId}
        AND (
          message.updated_at > ${input.since}
          OR (
            message.role = 'user'
            AND json_extract(run.payload_json, '$.startedAt') > ${input.since}
          )
          OR (
            message.role = 'user'
            AND EXISTS (
              SELECT 1 FROM json_each(message.payload_json, '$.voiceTranscripts') AS transcript
              WHERE json_extract(transcript.value, '$.status') = 'completed'
                AND json_extract(transcript.value, '$.updatedAt') > ${input.since}
            )
          )
        )
        AND (
          message.role = 'assistant'
          OR (message.role = 'user' AND json_extract(message.payload_json, '$.createdBy') = 'user')
        )
        AND trim(replace(json_extract(message.payload_json, '$.text'), ${SPOKEN_CALL_SILENT_REPLY}, '')) <> ''
        AND ${input.include(sql`'item:' || message.message_id`)}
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
      LIMIT ${input.maxMessages}
    `.pipe(NodeSqliteClient.readOnly);
    const speeches = yield* sql<ActivityRow>`
      SELECT 'item:' || item.turn_item_id AS key, item.updated_at AS at, item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = item.run_id
      WHERE item.thread_id = ${input.threadId}
        AND item.type = 'dynamic_tool'
        AND item.inline_work_output = 1
        AND item.status NOT IN ('running', 'failed')
        AND run.status IS NOT 'rolled_back'
        AND item.updated_at > ${input.since}
        AND (${sql.or(
          input.speechTools.map(
            (tool) => sql`json_extract(item.payload_json, '$.toolName') LIKE ${`%${tool}`}`,
          ),
        )})
        AND ${input.include(sql`'item:' || item.turn_item_id`)}
        AND ${input.includeSpeech}
      ORDER BY item.updated_at DESC, item.ordinal DESC
      LIMIT ${input.maxMessages}
    `.pipe(NodeSqliteClient.readOnly);
    const spoken = yield* Effect.forEach(speeches, ({ key, at, payload_json }) =>
      Effect.map(decodeSpeechItem(payload_json), (item) => ({
        key,
        at,
        line: speechLine(item, input.maxMessageChars),
      })),
    );
    const decodedMessages = yield* Effect.forEach(
      messages,
      ({ key, at, payload_json, run_id, run_user_message_id }) =>
        Effect.map(decodeActivityMessage(payload_json), (message) => ({
          key,
          at,
          runId: run_id,
          runUserMessageId: run_user_message_id,
          message,
        })),
    );
    const withheldIds = yield* withheldToolOnlyMessageIds(sql, input.threadId, decodedMessages);
    const written = decodedMessages.flatMap(({ key, at, message }) =>
      message.role === "assistant" && withheldIds.has(message.id)
        ? []
        : [{ key, at, line: messageLine(message, input.maxMessageChars) }],
    );
    return [...spoken, ...written]
      .flatMap(({ key, at, line }): ReadonlyArray<ConversationEntry> =>
        line === undefined ? [] : [{ key, at, line }],
      )
      .toSorted((left, right) => right.at.localeCompare(left.at))
      .slice(0, input.maxMessages);
  });

  /**
   * Summarizes main-thread conversation activity after a physical runner's last user message:
   * messages it did not hear, written and non-duplex spoken answers, and edited files.
   */
  const since = Effect.fn("LogicalSessionActivity.since")(function* (input: {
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
    const newestFirst = yield* conversation({
      threadId: input.threadId,
      exceptMessageId: input.messageId,
      since,
      include: (key) =>
        input.fromStart === true || input.heardMessageIdPrefix === undefined
          ? sql`1 = 1`
          : sql`NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages AS heard
              WHERE heard.message_id = ${input.heardMessageIdPrefix} || substr(${key}, 6)
            )`,
      includeSpeech: duplexSpeechClause,
      speechTools: [VOICE_SPEAK_TOOL_NAME],
      maxMessages: MAX_ACTIVITY_MESSAGES,
      maxMessageChars: MAX_ACTIVITY_MESSAGE_CHARS,
    });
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

  /** What the other runners told the user, which is logged before their tool call is stored. */
  const loggedSpeech = (runner: LogicalSessionRunner) =>
    sql<{
      readonly key: string;
      readonly at: string;
      readonly text: string;
      readonly heard: string | null;
    }>`
      SELECT 'update:' || seq AS key, created_at AS at, text, heard
      FROM fork_logical_session_updates
      WHERE thread_id = ${runner.threadId}
        AND target_runner_id IS NULL
        AND kind = 'speech'
        AND author_runner_id <> ${runner.runnerId}
        AND seq > ${runner.cursorSeq}
        AND ${unseenBy(sql, {
          threadId: runner.threadId,
          runnerId: runner.runnerId,
          key: sql`'update:' || seq`,
        })}
      ORDER BY seq DESC
      LIMIT ${MAX_UNREAD_MESSAGES}
    `.pipe(NodeSqliteClient.readOnly);

  /**
   * What a worker has not read of the conversation, oldest first. A runner that starts out gets only
   * the most recent part. Whatever does not fit stays unread.
   */
  const unread = Effect.fn("LogicalSessionActivity.unread")(function* (input: {
    readonly runner: LogicalSessionRunner;
    /** The message that is being handed to the runner right now. */
    readonly exceptMessageId: MessageId | null;
    readonly startsOut: boolean;
  }) {
    const { runner, startsOut } = input;
    const { threadId, runnerId } = runner;
    const maxMessages = startsOut ? MAX_ACTIVITY_MESSAGES : MAX_UNREAD_MESSAGES;
    const logged = yield* loggedSpeech(runner);
    const said = yield* conversation({
      threadId,
      exceptMessageId: input.exceptMessageId,
      since: startsOut ? "" : runner.caughtUpFrom,
      include: (key) => unseenBy(sql, { threadId, runnerId, key }),
      includeSpeech: startsOut ? sql`1 = 1` : sql`1 = 0`,
      speechTools: [VOICE_SPEAK_TOOL_NAME, SEND_TO_USER_TOOL_NAME, MESSAGE_USER_TOOL_NAME],
      maxMessages,
      maxMessageChars: startsOut ? MAX_ACTIVITY_MESSAGE_CHARS : MAX_UNREAD_MESSAGE_CHARS,
    });
    const newestFirst = startsOut
      ? said
      : [
          ...said,
          ...logged.map(({ key, at, text, heard }) => ({
            key,
            at,
            line: `${heard === null ? "Answer" : `Answer (${heard})`}: ${excerpt(text, MAX_UNREAD_MESSAGE_CHARS)}`,
          })),
        ].toSorted((left, right) => right.at.localeCompare(left.at));
    const ordered = startsOut ? newestFirst : newestFirst.toReversed();
    const budget = startsOut ? MAX_ACTIVITY_CHARS : MAX_UNREAD_CHARS;
    let length = 0;
    const end = ordered.findIndex(({ line }) => (length += JSON.stringify(line).length) > budget);
    const fitting = end === -1 ? ordered : ordered.slice(0, Math.max(end, 1));
    return {
      lines: (startsOut ? fitting.toReversed() : fitting).map(({ line }) => line),
      keys: [
        ...fitting.map(({ key }) => key),
        // The history a runner starts out with has this speech from the chat itself.
        ...(startsOut ? logged.map(({ key }) => key) : []),
      ],
      truncated: fitting.length < ordered.length || said.length === maxMessages,
    };
  });

  return { since, unread };
};
