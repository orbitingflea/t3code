import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const ADDED_SESSION_COLUMNS = [
  ["reset_generation", "INTEGER NOT NULL DEFAULT 1"],
  ["user_turn_count", "INTEGER NOT NULL DEFAULT 0"],
  ["last_turn_ordinal", "INTEGER NOT NULL DEFAULT 0"],
] as const;

const ADDED_RUNNER_COLUMNS = [
  ["name", "TEXT NOT NULL DEFAULT ''"],
  ["receives_user_messages", "INTEGER NOT NULL DEFAULT 0"],
  ["can_manage_runners", "INTEGER NOT NULL DEFAULT 0"],
  ["task", "TEXT"],
  ["created_in_run_id", "TEXT"],
  ["caught_up_from", "TEXT NOT NULL DEFAULT ''"],
  ["subscribed_until_turn", "INTEGER"],
  ["subscribed_until_at", "TEXT"],
] as const;

/** Creates logical session tables and migrates legacy voice duplex tables if present. */
export const ensureLogicalSessionSchema = Effect.fn("LogicalSessionStore.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_sessions (
      thread_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 1,
      reset_generation INTEGER NOT NULL DEFAULT 1,
      user_turn_count INTEGER NOT NULL DEFAULT 0,
      last_turn_ordinal INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
  const sessionColumns = new Set(
    (yield* sql<{ readonly name: string }>`
      PRAGMA table_info(fork_logical_sessions)
    `).map(({ name }) => name),
  );
  for (const [column, definition] of ADDED_SESSION_COLUMNS) {
    if (sessionColumns.has(column)) continue;
    yield* sql`
      ALTER TABLE fork_logical_sessions ADD COLUMN ${sql.literal(`${column} ${definition}`)}
    `.pipe(Effect.asVoid);
  }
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
  const runnerColumns = new Set(
    (yield* sql<{ readonly name: string }>`
      PRAGMA table_info(fork_logical_session_runners)
    `).map(({ name }) => name),
  );
  for (const [column, definition] of ADDED_RUNNER_COLUMNS) {
    if (runnerColumns.has(column)) continue;
    yield* sql`
      ALTER TABLE fork_logical_session_runners ADD COLUMN ${sql.literal(`${column} ${definition}`)}
    `.pipe(Effect.asVoid);
  }
  // What each runner has read. A row whose via_message_id never became a message does not count.
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_session_seen (
      thread_id TEXT NOT NULL,
      runner_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      via_message_id TEXT,
      PRIMARY KEY (thread_id, runner_id, item_key)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_logical_session_posts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      text TEXT NOT NULL,
      mentions_json TEXT NOT NULL,
      main_run_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_logical_session_posts_thread_idx
      ON fork_logical_session_posts (thread_id, seq)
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
  const updateColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(fork_logical_session_updates)
  `;
  if (!updateColumns.some(({ name }) => name === "created_at")) {
    yield* sql`
      ALTER TABLE fork_logical_session_updates ADD COLUMN created_at TEXT NOT NULL DEFAULT ''
    `.pipe(Effect.asVoid);
  }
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
