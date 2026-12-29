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

  /** The rows a purged thread keeps for their position: its stream head and its transcript head. */
  const heldSequences = (threadId: string) => sql`(
    SELECT MAX(sequence) FROM orchestration_events
    WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
    UNION ALL
    SELECT sequence FROM ${sequenceOf(sql`'thread'`, sql`${threadId}`)}
  )`;

  /** The type a held row takes with the tombstone payload, keeping a deletion event for replay. */
  const heldType = (threadId: string) => sql`CASE
    WHEN ${isTranscriptEvent} AND EXISTS (
      SELECT 1 FROM orchestration_events AS deletion
      WHERE deletion.application_event_version = 2
        AND deletion.aggregate_kind = 'thread'
        AND deletion.stream_id = ${threadId}
        AND (
          deletion.event_type = 'thread.deleted'
          OR (
            deletion.event_type = 'provider-session.detached'
            AND deletion.sequence = (
              SELECT MAX(sequence) FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            )
          )
        )
    )
      THEN 'thread.metadata-updated'
    ELSE 'thread.deleted'
  END`;

  /** Matches a transcript head that holds only the tombstone. */
  const isEmptied = sql`(
    event_type = 'thread.metadata-updated'
    AND CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.title') IS ${purgedTitle}
        AND json_extract(payload_json, '$.deletedAt') IS NOT NULL
        AND json_type(payload_json, '$.guestShare') IS NULL
      ELSE 0 END
  )`;

  return { isTranscriptEvent, sequenceOf, heldSequences, heldType, isEmptied };
};
