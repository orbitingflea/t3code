import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const LEGACY_CHAT_GUEST_SHARE_MIGRATION_KEY = "legacy_chat_guest_shares_v1";

/**
 * Expires, once per database, the guest links made while Chat mode still hid thinking, tool calls
 * and unsent replies, so they never start to show them. Chat threads kept the `t3:chat` tag.
 * The share itself stays, because guest messages in it can still wait for the owner.
 */
export const expireLegacyChatGuestShares = Effect.fn("ForkGuestShare.expireLegacyChatGuestShares")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE TABLE IF NOT EXISTS fork_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `;
    const applied = yield* sql`
      SELECT 1 FROM fork_migrations WHERE name = ${LEGACY_CHAT_GUEST_SHARE_MIGRATION_KEY}
    `;
    if (applied.length > 0) return;

    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // The guest share id expression is the one its partial index covers.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.guestShare.expiresAt', ${now})
          WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
            AND json_extract(payload_json, '$.guestShare.expiresAt') > ${now}
            AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.tags') WHERE value = 't3:chat')
        `;
        yield* sql`
          INSERT OR IGNORE INTO fork_migrations (name, applied_at)
          VALUES (${LEGACY_CHAT_GUEST_SHARE_MIGRATION_KEY}, ${now})
        `;
      }),
    );
  },
);
