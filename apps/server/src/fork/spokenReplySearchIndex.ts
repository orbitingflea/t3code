import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import { VOICE_RELEASE_DRAFT_TOOL_NAME } from "@t3tools/contracts/fork/voiceDuplex";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import { cjkSearchPairs, plainSearchText } from "../orchestration-v2/messageSearchIndex.ts";

const SPOKEN_SEARCH_BACKFILL_NAME = "spoken_reply_search_docs_v1";
const BACKFILL_PAGE_SIZE = 500;
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isSpokenCandidateTool = (toolName: string | null | undefined): boolean => {
  if (toolName === OPENCODE_CODE_MODE_TOOL_NAME) return true;
  const id = resolveT3McpToolId(toolName);
  return id === VOICE_SPEAK_TOOL_NAME || id === VOICE_RELEASE_DRAFT_TOOL_NAME;
};

const foldApostrophesSql = (column: string) => `replace(replace(${column}, '’', ''''), '‘', '''')`;

const hasTable = (sql: SqlClient.SqlClient, name: string) =>
  sql`SELECT 1 FROM sqlite_master WHERE name = ${name}`.pipe(Effect.map((rows) => rows.length > 0));

const createFtsTable = Effect.fn("SpokenReplySearchIndex.createFtsTable")(function* (
  sql: SqlClient.SqlClient,
  tableName: string,
  tokenizer: string,
) {
  if (yield* hasTable(sql, tableName)) return true;
  return yield* sql`
    CREATE VIRTUAL TABLE ${sql.literal(tableName)} USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = '${sql.literal(tokenizer)}'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          `Spoken reply search index ${tableName} unavailable; search will scan spoken replies.`,
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
});

const createSpokenSearchTriggers = Effect.fn("SpokenReplySearchIndex.createTriggers")(function* (
  sql: SqlClient.SqlClient,
  hasTrigram: boolean,
  hasCjk: boolean,
) {
  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_search_docs_turn_item_delete`;
  yield* sql`
    CREATE TRIGGER fork_spoken_reply_search_docs_turn_item_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      DELETE FROM fork_spoken_reply_search_docs WHERE turn_item_id = old.turn_item_id;
    END
  `;

  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_search_insert`;
  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_search_delete`;
  if (hasTrigram) {
    const newText = sql.literal(foldApostrophesSql("new.search_text"));
    const oldText = sql.literal(foldApostrophesSql("old.search_text"));
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_search_insert
      AFTER INSERT ON fork_spoken_reply_search_docs
      BEGIN
        INSERT INTO fork_spoken_reply_search (rowid, text)
        VALUES (new.rowid, ${newText});
      END
    `;
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_search_update
      AFTER UPDATE ON fork_spoken_reply_search_docs
      WHEN ${oldText} IS NOT ${newText}
      BEGIN
        DELETE FROM fork_spoken_reply_search WHERE rowid = old.rowid;
        INSERT INTO fork_spoken_reply_search (rowid, text)
        VALUES (new.rowid, ${newText});
      END
    `;
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_search_delete
      AFTER DELETE ON fork_spoken_reply_search_docs
      BEGIN
        DELETE FROM fork_spoken_reply_search WHERE rowid = old.rowid;
      END
    `;
  }

  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_cjk_search_insert`;
  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_cjk_search_update`;
  yield* sql`DROP TRIGGER IF EXISTS fork_spoken_reply_cjk_search_delete`;
  if (hasCjk) {
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_cjk_search_insert
      AFTER INSERT ON fork_spoken_reply_search_docs
      WHEN new.cjk_bigrams IS NOT NULL
      BEGIN
        INSERT INTO fork_spoken_reply_cjk_search (rowid, text)
        VALUES (new.rowid, new.cjk_bigrams);
      END
    `;
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_cjk_search_update
      AFTER UPDATE ON fork_spoken_reply_search_docs
      WHEN old.cjk_bigrams IS NOT new.cjk_bigrams
      BEGIN
        DELETE FROM fork_spoken_reply_cjk_search
        WHERE rowid = old.rowid AND old.cjk_bigrams IS NOT NULL;
        INSERT INTO fork_spoken_reply_cjk_search (rowid, text)
        SELECT new.rowid, new.cjk_bigrams
        WHERE new.cjk_bigrams IS NOT NULL;
      END
    `;
    yield* sql`
      CREATE TRIGGER fork_spoken_reply_cjk_search_delete
      AFTER DELETE ON fork_spoken_reply_search_docs
      WHEN old.cjk_bigrams IS NOT NULL
      BEGIN
        DELETE FROM fork_spoken_reply_cjk_search WHERE rowid = old.rowid;
      END
    `;
  }
});

/** Rebuilds the contentless spoken-reply FTS5 indexes from `fork_spoken_reply_search_docs`. */
export const rebuildSpokenReplySearch = Effect.fn("SpokenReplySearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  if (!(yield* hasTable(sql, "fork_spoken_reply_search_docs"))) return;
  if (yield* hasTable(sql, "fork_spoken_reply_search")) {
    yield* sql`
      INSERT INTO fork_spoken_reply_search (fork_spoken_reply_search)
      VALUES ('delete-all')
    `;
    yield* sql`
      INSERT INTO fork_spoken_reply_search (rowid, text)
      SELECT docs.rowid, ${sql.literal(foldApostrophesSql("docs.search_text"))}
      FROM fork_spoken_reply_search_docs AS docs
    `;
  }
  if (yield* hasTable(sql, "fork_spoken_reply_cjk_search")) {
    yield* sql`
      INSERT INTO fork_spoken_reply_cjk_search (fork_spoken_reply_cjk_search)
      VALUES ('delete-all')
    `;
    yield* sql`
      INSERT INTO fork_spoken_reply_cjk_search (rowid, text)
      SELECT docs.rowid, docs.cjk_bigrams
      FROM fork_spoken_reply_search_docs AS docs
      WHERE docs.cjk_bigrams IS NOT NULL
    `;
  }
});

/** Returns the SQL statement to keep `fork_spoken_reply_search_docs` aligned with a turn item write. */
export function spokenReplySearchDocWrite(
  sql: SqlClient.SqlClient,
  item: OrchestrationV2TurnItem,
  updatedAt: string,
): Statement.Statement<unknown> | undefined {
  if (item.type !== "dynamic_tool" || !isSpokenCandidateTool(item.toolName)) return undefined;
  const spoken = spokenMessageFromToolItem(item);
  if (spoken === undefined || spoken.status === "speaking") {
    return item.status === "running"
      ? undefined
      : sql`DELETE FROM fork_spoken_reply_search_docs WHERE turn_item_id = ${item.id}`;
  }
  const searchText = plainSearchText(spoken.text);
  const cjkBigrams = cjkSearchPairs(searchText);
  const startedAt = item.startedAt === null ? updatedAt : DateTime.formatIso(item.startedAt);
  return sql`
    INSERT INTO fork_spoken_reply_search_docs (
      turn_item_id,
      thread_id,
      run_id,
      started_at,
      updated_at,
      search_text,
      cjk_bigrams
    ) VALUES (
      ${item.id},
      ${item.threadId},
      ${item.runId},
      ${startedAt},
      ${updatedAt},
      ${searchText},
      ${cjkBigrams}
    )
    ON CONFLICT(turn_item_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      run_id = excluded.run_id,
      started_at = excluded.started_at,
      updated_at = excluded.updated_at,
      search_text = excluded.search_text,
      cjk_bigrams = excluded.cjk_bigrams
  `;
}

/** Ensures the spoken-reply search table, FTS5 indexes, triggers, and one-time backfill exist. */
export const ensureSpokenReplySearchSchema = Effect.fn("SpokenReplySearchIndex.ensureSchema")(
  function* (
    sql: SqlClient.SqlClient,
    runOnce: <A, E, R>(
      name: string,
      effect: () => Effect.Effect<A, E, R>,
    ) => Effect.Effect<void, E | SqlError.SqlError, R>,
  ) {
    if (!(yield* hasTable(sql, "orchestration_v2_projection_turn_items"))) return;
    const inlineColumn = yield* sql`
      SELECT 1 FROM pragma_table_info('orchestration_v2_projection_turn_items')
      WHERE name = 'inline_work_output'
    `;
    if (inlineColumn.length === 0) return;

    yield* sql`
      CREATE TABLE IF NOT EXISTS fork_spoken_reply_search_docs (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        search_text TEXT NOT NULL,
        cjk_bigrams TEXT
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_spoken_reply_search_docs_thread_idx
      ON fork_spoken_reply_search_docs(thread_id)
    `;
    const hasTrigram = yield* createFtsTable(
      sql,
      "fork_spoken_reply_search",
      "trigram remove_diacritics 1",
    );
    const hasCjk = yield* createFtsTable(sql, "fork_spoken_reply_cjk_search", "unicode61");
    yield* createSpokenSearchTriggers(sql, hasTrigram, hasCjk);

    yield* runOnce(SPOKEN_SEARCH_BACKFILL_NAME, () =>
      Effect.gen(function* () {
        let afterRowid: string | undefined;
        while (true) {
          const rows = yield* sql<{
            readonly cursor: string;
            readonly turn_item_id: string;
            readonly thread_id: string;
            readonly run_id: string | null;
            readonly status: string;
            readonly updated_at: string;
            readonly payload_json: string;
          }>`
            SELECT
              CAST(rowid AS TEXT) AS cursor,
              turn_item_id,
              thread_id,
              run_id,
              status,
              updated_at,
              payload_json
            FROM orchestration_v2_projection_turn_items
            WHERE type = 'dynamic_tool'
              AND inline_work_output = 1
              AND status NOT IN ('running', 'failed')
              ${afterRowid === undefined ? sql`` : sql`AND rowid > ${afterRowid}`}
            ORDER BY rowid
            LIMIT ${BACKFILL_PAGE_SIZE}
          `;
          for (const row of rows) {
            const decoded = decodeJsonUnknown(row.payload_json);
            if (Option.isNone(decoded) || !Predicate.isObject(decoded.value)) continue;
            const parsed = decoded.value;
            const toolName = typeof parsed.toolName === "string" ? parsed.toolName : null;
            if (!isSpokenCandidateTool(toolName)) continue;
            const spoken = spokenMessageFromToolItem({
              toolName,
              status: row.status,
              output: parsed.output,
            });
            if (spoken === undefined || spoken.status === "speaking") continue;
            const searchText = plainSearchText(spoken.text);
            const cjkBigrams = cjkSearchPairs(searchText);
            const startedAt =
              typeof parsed.startedAt === "string" && parsed.startedAt.length > 0
                ? parsed.startedAt
                : row.updated_at;
            yield* sql`
              INSERT INTO fork_spoken_reply_search_docs (
                turn_item_id,
                thread_id,
                run_id,
                started_at,
                updated_at,
                search_text,
                cjk_bigrams
              ) VALUES (
                ${row.turn_item_id},
                ${row.thread_id},
                ${row.run_id},
                ${startedAt},
                ${row.updated_at},
                ${searchText},
                ${cjkBigrams}
              )
              ON CONFLICT(turn_item_id) DO NOTHING
            `;
          }
          if (rows.length < BACKFILL_PAGE_SIZE) break;
          afterRowid = rows.at(-1)!.cursor;
        }
      }),
    );
  },
);
