import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Deadline polling and open-question counts/lists read only unsignalled waits; without these
// partial indexes, each poll walks every historical signalled wait.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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
});
