import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import {
  completedVoiceMessageText,
  hasVoiceTranscripts,
} from "@t3tools/shared/fork/voiceTranscription";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import {
  cjkSearchPairs,
  createMessageSearchTriggers,
  plainSearchText,
  rebuildMessageSearch,
  recreateMessageSearchTriggers,
} from "../orchestration-v2/messageSearchIndex.ts";
import { expireLegacyChatGuestShares } from "./guestShare/legacyChatGuestShare.ts";
import { ensureTreeChatSchema } from "./treeChat/TreeChatStore.ts";
import { ensureSealedWorkerThreadsSchema } from "./workerThreadPrune/sealedWorkerThreads.ts";

interface CapturedTriggerDefinition {
  readonly name: string;
  readonly sql: string;
}

const CREATE_TRIGGER_NAME_PATTERN = /^\s*CREATE\s+TRIGGER\s+(\S+)/i;
const DROP_TRIGGER_PATTERN = /^\s*DROP\s+TRIGGER\b/i;
const SPOKEN_INLINE_BACKFILL_NAME = "spoken_inline_work_output_v1";
const SPOKEN_INLINE_BACKFILL_SINCE = "2026-12-24";
const VOICE_SEARCH_TEXT_BACKFILL_NAME = "voice_message_search_text_v1";
const decodeConversationMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const captureCanonicalMessageSearchTriggers = Effect.fn(
  "ForkSqliteStartup.captureCanonicalMessageSearchTriggers",
)(function* (sql: SqlClient.SqlClient) {
  const captured: Array<CapturedTriggerDefinition> = [];
  const capturingSql = new Proxy(sql, {
    apply(target, thisArg, argArray) {
      if (
        Array.isArray(argArray[0]) &&
        DROP_TRIGGER_PATTERN.test((argArray[0] as ReadonlyArray<string>).join(""))
      ) {
        return Effect.succeed([]);
      }
      const result: unknown = Reflect.apply(target, thisArg, argArray);
      if (
        typeof result === "object" &&
        result !== null &&
        "compile" in result &&
        typeof (result as Statement.Statement<unknown>).compile === "function"
      ) {
        const [compiledSql] = (result as Statement.Statement<unknown>).compile();
        if (DROP_TRIGGER_PATTERN.test(compiledSql)) {
          return Effect.succeed([]);
        }
        const match = CREATE_TRIGGER_NAME_PATTERN.exec(compiledSql);
        if (match?.[1]) {
          captured.push({ name: match[1], sql: compiledSql });
          return Effect.succeed([]);
        }
      }
      return result;
    },
  });
  yield* createMessageSearchTriggers(capturingSql);
  return captured;
});

const normalizeTriggerSql = (source: string): string =>
  source
    .trim()
    .replace(/;+$/, "")
    .replace(/'(?:''|[^'])*'|\s+/g, (token) => (token.startsWith("'") ? token : " "));

export const syncMessageSearchTriggers = Effect.fn("ForkSqliteStartup.syncMessageSearchTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const index = yield* sql`
      SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
    `;
    if (index.length === 0) return;

    const expected = yield* captureCanonicalMessageSearchTriggers(sql);
    const triggers = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_schema
      WHERE type = 'trigger'
        AND name IN ${sql.in(expected.map((trigger) => trigger.name))}
    `;
    const byName = new Map(triggers.map((row) => [row.name, row.sql] as const));
    const needsSync = expected.some((trigger) => {
      const liveSql = byName.get(trigger.name);
      return (
        typeof liveSql !== "string" ||
        normalizeTriggerSql(liveSql) !== normalizeTriggerSql(trigger.sql)
      );
    });
    if (!needsSync) return;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* recreateMessageSearchTriggers(sql);
        yield* rebuildMessageSearch(sql);
      }),
    );
  },
);

const cleanupLegacyFyiIndex = Effect.fn("ForkSqliteStartup.cleanupLegacyFyiIndex")(function* (
  sql: SqlClient.SqlClient,
) {
  const index = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND name = 'fork_fyi_turn_items_idx'
  `;
  if (index.length === 0) return;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items INDEXED BY fork_fyi_turn_items_idx
        SET status = 'cancelled',
            payload_json = json_set(payload_json, '$.status', 'cancelled')
        WHERE type = 'user_message'
          AND json_extract(payload_json, '$.fyi') = 1
          AND status = 'pending'
          AND run_id IS NULL
      `;
      yield* sql`DROP INDEX IF EXISTS fork_fyi_turn_items_idx`;
    }),
  );
});

const backfillSpokenInlineWorkOutput = Effect.fn(
  "ForkSqliteStartup.backfillSpokenInlineWorkOutput",
)(function* (sql: SqlClient.SqlClient) {
  const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_turn_items')
    WHERE name = 'inline_work_output'
  `;
  if (column.length === 0) return;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;
  const done = yield* sql`
    SELECT 1 FROM fork_migrations
    WHERE name = ${SPOKEN_INLINE_BACKFILL_NAME}
  `;
  if (done.length > 0) return;

  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET inline_work_output = 1
        WHERE thread_id IN (
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE updated_at >= ${SPOKEN_INLINE_BACKFILL_SINCE}
          )
          AND updated_at >= ${SPOKEN_INLINE_BACKFILL_SINCE}
          AND type = 'dynamic_tool'
          AND inline_work_output = 0
          AND (
            payload_json LIKE '%spokenMessage%'
            OR payload_json LIKE '%"toolName":"%voice_speak"%'
          )
      `;
      yield* sql`
        INSERT OR IGNORE INTO fork_migrations (name, applied_at)
        VALUES (${SPOKEN_INLINE_BACKFILL_NAME}, ${now})
      `;
    }),
  );
});

const backfillVoiceMessageSearchText = Effect.fn(
  "ForkSqliteStartup.backfillVoiceMessageSearchText",
)(function* (sql: SqlClient.SqlClient) {
  const columns = yield* sql`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name IN ('search_text', 'cjk_bigrams')
  `;
  if (columns.length < 2) return;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;
  const done = yield* sql`
    SELECT 1 FROM fork_migrations
    WHERE name = ${VOICE_SEARCH_TEXT_BACKFILL_NAME}
  `;
  if (done.length > 0) return;

  const now = DateTime.formatIso(yield* DateTime.now);
  const pageSize = 500;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      let afterRowid: string | undefined;
      while (true) {
        const rows = yield* sql<{
          readonly cursor: string;
          readonly payload_json: string;
          readonly search_text: string | null;
          readonly cjk_bigrams: string | null;
        }>`
          SELECT
            CAST(rowid AS TEXT) AS cursor,
            payload_json,
            search_text,
            cjk_bigrams
          FROM orchestration_v2_projection_messages
          WHERE streaming = 0
            AND role = 'user'
            ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
            AND payload_json LIKE '%"voiceTranscripts":{%'
            AND json_valid(payload_json)
            AND json_type(payload_json, '$.voiceTranscripts') = 'object'
          ORDER BY rowid
          LIMIT ${pageSize}
        `;
        for (const row of rows) {
          const decoded = decodeConversationMessage(row.payload_json);
          if (Option.isNone(decoded)) continue;
          const message = decoded.value;
          if (!hasVoiceTranscripts(message.voiceTranscripts)) continue;
          const searchText = plainSearchText(completedVoiceMessageText(message));
          const cjkBigrams = cjkSearchPairs(searchText);
          if (searchText === row.search_text && cjkBigrams === row.cjk_bigrams) continue;
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET search_text = ${searchText}, cjk_bigrams = ${cjkBigrams}
            WHERE rowid = ${row.cursor}
          `;
        }
        if (rows.length < pageSize) break;
        afterRowid = rows.at(-1)!.cursor;
      }
      yield* sql`
        INSERT OR IGNORE INTO fork_migrations (name, applied_at)
        VALUES (${VOICE_SEARCH_TEXT_BACKFILL_NAME}, ${now})
      `;
    }),
  );
});

const ensureVoiceTranscriptIndex = Effect.fn("ForkSqliteStartup.ensureVoiceTranscriptIndex")(
  function* (sql: SqlClient.SqlClient) {
    const messagesTable = yield* sql`
      SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name = 'orchestration_v2_projection_messages'
    `;
    if (messagesTable.length === 0) return;

    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_messages_voice_transcripts_idx
      ON orchestration_v2_projection_messages(thread_id)
      WHERE role = 'user'
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.voiceTranscripts') = 'object'
    `;
  },
);

export const runForkSqliteStartup = Effect.fn("ForkSqliteStartup.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_display_mode_told;`;
  yield* sql`DROP TABLE IF EXISTS fork_thread_dashboard;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wakes;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wake_inflight;`;
  yield* cleanupLegacyFyiIndex(sql);
  yield* expireLegacyChatGuestShares(sql);
  yield* ensureVoiceTranscriptIndex(sql);
  yield* backfillSpokenInlineWorkOutput(sql);
  yield* backfillVoiceMessageSearchText(sql);
  yield* syncMessageSearchTriggers(sql);
  yield* ensureSealedWorkerThreadsSchema(sql);
  yield* ensureTreeChatSchema(sql);
});
