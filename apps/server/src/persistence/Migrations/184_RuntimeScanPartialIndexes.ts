import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Thread-unscoped recovery, shell index, and step-retention queries otherwise scan every
// historical stopped session, idle provider thread, settled subagent, or root_turn node.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_live_idx
    ON orchestration_v2_projection_provider_sessions(status, provider_session_id, thread_id)
    WHERE status <> 'stopped'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_active_idx
    ON orchestration_v2_projection_provider_threads(thread_id, owner_node_id, provider_thread_id)
    WHERE status = 'active'
  `;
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
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_rebuilt_step_idx
    ON orchestration_v2_projection_nodes(node_id, run_id, root_node_id, status, kind)
    WHERE kind IN ('tool_call', 'assistant_message', 'reasoning')
      AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
  `;
});
