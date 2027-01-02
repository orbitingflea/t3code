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
  plainSearchText,
  rebuildMessageSearch,
  recreateMessageSearchTriggers,
} from "../orchestration-v2/messageSearchIndex.ts";
import { ensureLogicalSessionSchema } from "./logicalSession/LogicalSessionStore.ts";
import { ensureTreeChatSchema } from "./treeChat/TreeChatStore.ts";
import { ensureSealedWorkerThreadsSchema } from "./workerThreadPrune/sealedWorkerThreads.ts";

export const LEGACY_CHAT_GUEST_SHARE_MIGRATION_KEY = "legacy_chat_guest_shares_v1";

interface CapturedTriggerDefinition {
  readonly name: string;
  readonly sql: string;
}

const CREATE_TRIGGER_NAME_PATTERN = /^\s*CREATE\s+TRIGGER\s+(\S+)/i;
const DROP_TRIGGER_PATTERN = /^\s*DROP\s+TRIGGER\b/i;
const SPOKEN_INLINE_BACKFILL_NAME = "spoken_inline_work_output_v1";
const SPOKEN_INLINE_BACKFILL_SINCE = "2026-12-24";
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
  yield* recreateMessageSearchTriggers(capturingSql);
  return captured;
});

const normalizeTriggerSql = (source: string): string =>
  source
    .trim()
    .replace(/;+$/, "")
    .replace(/'(?:''|[^'])*'|\s+/g, (token) => (token.startsWith("'") ? token : " "));

export const syncMessageSearchTriggers = Effect.fn("ForkSqliteStartup.syncMessageSearchTriggers")(
  function* (sql: SqlClient.SqlClient) {
    const expected = yield* captureCanonicalMessageSearchTriggers(sql);
    if (expected.length === 0) return;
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

const runForkMigrationOnce = Effect.fn("ForkSqliteStartup.runForkMigrationOnce")(function* <E, R>(
  sql: SqlClient.SqlClient,
  name: string,
  migrate: (now: string) => Effect.Effect<void, E, R>,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;
  const done = yield* sql`
    SELECT 1 FROM fork_migrations
    WHERE name = ${name}
  `;
  if (done.length > 0) return;

  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* migrate(now);
      yield* sql`
        INSERT OR IGNORE INTO fork_migrations (name, applied_at)
        VALUES (${name}, ${now})
      `;
    }),
  );
});

/**
 * Expires, once per database, the guest links made while Chat mode still hid thinking, tool calls
 * and unsent replies, so they never start to show them. Chat threads kept the `t3:chat` tag.
 * The share itself stays, because guest messages in it can still wait for the owner.
 */
const expireLegacyChatGuestShares = Effect.fn("ForkSqliteStartup.expireLegacyChatGuestShares")(
  function* (sql: SqlClient.SqlClient) {
    yield* runForkMigrationOnce(sql, LEGACY_CHAT_GUEST_SHARE_MIGRATION_KEY, (now) =>
      // The guest share id expression is the one its partial index covers.
      sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.guestShare.expiresAt', ${now})
        WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
          AND json_extract(payload_json, '$.guestShare.expiresAt') > ${now}
          AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.tags') WHERE value = 't3:chat')
      `.pipe(Effect.asVoid),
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

  yield* runForkMigrationOnce(sql, SPOKEN_INLINE_BACKFILL_NAME, () =>
    sql`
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
    `.pipe(Effect.asVoid),
  );
});

const ensureSpokenReplySearchIndex = Effect.fn("ForkSqliteStartup.ensureSpokenReplySearchIndex")(
  function* (sql: SqlClient.SqlClient) {
    const column = yield* sql`
    SELECT 1 FROM pragma_table_info('orchestration_v2_projection_turn_items')
    WHERE name = 'inline_work_output'
  `;
    if (column.length === 0) return;

    yield* sql`
    CREATE INDEX IF NOT EXISTS fork_projection_turn_items_spoken_reply_idx
    ON orchestration_v2_projection_turn_items(updated_at DESC, thread_id, run_id)
    WHERE type = 'dynamic_tool'
      AND inline_work_output = 1
      AND status NOT IN ('running', 'failed')
      AND json_valid(payload_json)
      AND instr(json_quote(json_extract(payload_json, '$.output')), 'spokenMessage') > 0
  `;
  },
);

const backfillVoiceMessageSearchText = Effect.fn(
  "ForkSqliteStartup.backfillVoiceMessageSearchText",
)(function* (sql: SqlClient.SqlClient) {
  const columns = yield* sql`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_messages')
    WHERE name IN ('search_text', 'cjk_bigrams')
  `;
  if (columns.length < 2) return;

  const [latestMigration] = yield* sql<{ readonly id: number }>`
    SELECT MAX(migration_id) AS id FROM effect_sql_migrations
  `;
  const backfillName = `voice_message_search_text_v1:${latestMigration!.id}`;
  const pageSize = 500;
  yield* runForkMigrationOnce(sql, backfillName, () =>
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

export const ensureWorkflowIndexes = Effect.fn("ForkSqliteStartup.ensureWorkflowIndexes")(
  function* (sql: SqlClient.SqlClient) {
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('workflow_waits', 'workflow_runs')
    `;
    const present = new Set(tables.map((row) => row.name));

    if (present.has("workflow_waits")) {
      yield* sql`
        CREATE INDEX IF NOT EXISTS workflow_waits_open_deadline
        ON workflow_waits (deadline)
        WHERE signalled_at IS NULL AND deadline IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS workflow_waits_open_requests
        ON workflow_waits (opened_at, run_id, name)
        WHERE signalled_at IS NULL AND request_json IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS workflow_waits_claimed
        ON workflow_waits (signalled_at, run_id)
        WHERE woke_json IS NOT NULL
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS workflow_waits_open_watches
        ON workflow_waits (opened_at)
        WHERE signalled_at IS NULL AND watch_json IS NOT NULL
      `;
    }
    if (present.has("workflow_runs")) {
      yield* sql`
        CREATE INDEX IF NOT EXISTS workflow_runs_cancelled_tag
        ON workflow_runs (status, engine_tag, run_id)
        WHERE status = 'cancelled'
      `;
    }
  },
);

const ensureRuntimeScanPartialIndexes = Effect.fn(
  "ForkSqliteStartup.ensureRuntimeScanPartialIndexes",
)(function* (sql: SqlClient.SqlClient) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema
    WHERE type = 'table'
      AND name IN (
        'orchestration_v2_projection_provider_sessions',
        'orchestration_v2_projection_provider_threads',
        'orchestration_v2_projection_subagents',
        'orchestration_v2_projection_nodes'
      )
  `;
  const present = new Set(tables.map((row) => row.name));

  if (present.has("orchestration_v2_projection_provider_sessions")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_live_idx
      ON orchestration_v2_projection_provider_sessions(status, provider_session_id, thread_id)
      WHERE status <> 'stopped'
    `;
  }
  if (present.has("orchestration_v2_projection_provider_threads")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_active_idx
      ON orchestration_v2_projection_provider_threads(thread_id, owner_node_id, provider_thread_id)
      WHERE status = 'active'
    `;
  }
  if (present.has("orchestration_v2_projection_subagents")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_live_native_idx
      ON orchestration_v2_projection_subagents(thread_id, status)
      WHERE origin = 'provider_native'
        AND status IN ('pending', 'running', 'waiting')
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_owed_delivery_idx
      ON orchestration_v2_projection_subagents(
        thread_id, origin, run_id, subagent_id, status, completion_delivery_state
      )
      WHERE status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND completion_delivery_state IN ('claimed', 'pending')
    `;
  }
  if (present.has("orchestration_v2_projection_nodes")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_rebuilt_step_idx
      ON orchestration_v2_projection_nodes(node_id, run_id, root_node_id, status, kind)
      WHERE kind IN ('tool_call', 'assistant_message', 'reasoning')
        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
    `;
  }
});

/**
 * Serves external read-only lookups by native session ID; SQLite uses these indexes only when a
 * query repeats the indexed expression.
 */
const ensureNativeSessionIdIndexes = Effect.fn("ForkSqliteStartup.ensureNativeSessionIdIndexes")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_provider_threads_normalized_native_id_idx
      ON orchestration_v2_projection_provider_threads(
        lower(trim(
          CASE
            WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
          END
        ))
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_run_attempts_normalized_native_id_idx
      ON orchestration_v2_projection_run_attempts(
        lower(trim(
          CASE
            WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadId')
          END
        ))
      )
    `;
  },
);

/**
 * Covers latest-activity lookups by thread pruning and external archive tools, so they never read
 * the payload pages between the rows they aggregate.
 */
const ensureThreadActivityIndexes = Effect.fn("ForkSqliteStartup.ensureThreadActivityIndexes")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_turn_items_thread_updated_idx
      ON orchestration_v2_projection_turn_items(thread_id, updated_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_messages_thread_updated_idx
      ON orchestration_v2_projection_messages(thread_id, updated_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_provider_turns_thread_times_idx
      ON orchestration_v2_projection_provider_turns(thread_id, started_at, completed_at)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS fork_projection_runs_thread_times_idx
      ON orchestration_v2_projection_runs(thread_id, requested_at, completed_at)
    `;
  },
);

const RETIRED_FORK_MIGRATIONS: ReadonlyArray<readonly [id: number, name: string]> = [
  [183, "WorkflowWaitIndexes"],
  [184, "RuntimeScanPartialIndexes"],
];

/**
 * Strips retired fork-only migration rows whose IDs upstream later claimed, so checkMigrationHistory
 * lets upstream 183+ run and runForkSqliteStartup re-ensures those indexes idempotently.
 */
export function reconciledForkMigrationHistory<
  Row extends { readonly id: number; readonly name: string },
>(recorded: ReadonlyArray<Row>): ReadonlyArray<Row> {
  const isRetired = (row: Row) =>
    RETIRED_FORK_MIGRATIONS.some(([id, name]) => row.id === id && row.name === name);
  return recorded.some(isRetired) ? recorded.filter((row) => !isRetired(row)) : recorded;
}

export const reconcileRetiredForkMigrations = Effect.fn(
  "ForkSqliteStartup.reconcileRetiredForkMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  yield* sql`
    DELETE FROM effect_sql_migrations
    WHERE (migration_id = 183 AND name = 'WorkflowWaitIndexes')
       OR (migration_id = 184 AND name = 'RuntimeScanPartialIndexes')
  `;
});

export const runForkSqliteStartup = Effect.fn("ForkSqliteStartup.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_display_mode_told;`;
  yield* sql`DROP TABLE IF EXISTS fork_thread_dashboard;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wakes;`;
  yield* sql`DROP TABLE IF EXISTS fork_idle_wake_inflight;`;
  yield* cleanupLegacyFyiIndex(sql);
  yield* expireLegacyChatGuestShares(sql);
  yield* ensureVoiceTranscriptIndex(sql);
  yield* ensureWorkflowIndexes(sql);
  yield* ensureRuntimeScanPartialIndexes(sql);
  yield* ensureNativeSessionIdIndexes(sql);
  yield* ensureThreadActivityIndexes(sql);
  yield* backfillSpokenInlineWorkOutput(sql);
  yield* ensureSpokenReplySearchIndex(sql);
  yield* backfillVoiceMessageSearchText(sql);
  yield* syncMessageSearchTriggers(sql);
  yield* ensureSealedWorkerThreadsSchema(sql);
  yield* ensureTreeChatSchema(sql);
  yield* ensureLogicalSessionSchema(sql);
});
