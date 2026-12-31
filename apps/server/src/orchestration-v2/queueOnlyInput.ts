import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/**
 * `isQueueOnlyInput` for the `user_message` turn item at `row`. The intent test stays spelled as
 * migration 92 spells it, so its partial index serves these reads.
 */
export const isQueueOnlyInputSql = (sql: SqlClient.SqlClient, row: Statement.Fragment) => sql`
  json_extract(${row}.payload_json, '$.inputIntent') = 'queued_turn'
  AND json_extract(${row}.payload_json, '$.shownWhileQueued') IS NULL`;
