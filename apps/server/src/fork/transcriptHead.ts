import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/**
 * SQL for a stream's transcript head: its newest event that is not deletion or detach bookkeeping.
 * Transcript archives record its sequence as the published position, so cleanup must keep the row.
 */
export const makeTranscriptHead = (sql: SqlClient.SqlClient, purgedTitle: string) => {
  const isTranscriptEvent = sql`event_type NOT IN ('thread.deleted', 'provider-session.detached')`;

  const sequenceOf = (aggregateKind: Statement.Fragment, streamId: Statement.Fragment) => sql`(
    SELECT sequence FROM orchestration_events
    WHERE aggregate_kind = ${aggregateKind} AND stream_id = ${streamId} AND ${isTranscriptEvent}
    ORDER BY stream_version DESC
    LIMIT 1
  )`;

  /** Matches a head that `purge` already emptied. */
  const isPurged = sql`(
    event_type = 'thread.metadata-updated'
    AND CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.title') IS ${purgedTitle}
        AND json_extract(payload_json, '$.deletedAt') IS NOT NULL
      ELSE 0 END
  )`;

  /** Replaces a deleted thread's head with its tombstone, keeping only the row's position. */
  const purge = (input: {
    readonly threadId: string;
    readonly tombstone: Statement.Fragment;
    readonly when: Statement.Fragment;
  }) => sql`
    UPDATE orchestration_events
    SET event_type = 'thread.metadata-updated',
      payload_json = ${input.tombstone},
      metadata_json = '{}'
    WHERE sequence = ${sequenceOf(sql`'thread'`, sql`${input.threadId}`)}
      AND application_event_version = 2
      AND event_type <> 'thread.created'
      AND ${input.when}
  `;

  return { isTranscriptEvent, sequenceOf, isPurged, purge };
};
