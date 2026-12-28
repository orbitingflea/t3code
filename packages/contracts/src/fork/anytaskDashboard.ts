import * as Effect from "effect/Effect";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";

export const AnytaskState = Schema.Literals(["todo", "in_progress", "blocked", "done"]);
export type AnytaskState = typeof AnytaskState.Type;

const ANYTASK_STATUS_PRIORITY: Readonly<Record<AnytaskState, number>> = {
  blocked: 0,
  in_progress: 1,
  todo: 2,
  done: 3,
};

const AnytaskThreadRollup = Schema.Record(Schema.String, AnytaskState);

export function rollupAnytaskThreadStatuses(
  tasks: ReadonlyArray<{
    readonly state: AnytaskState;
    readonly threadKey: string | null;
  }>,
): Record<string, AnytaskState> {
  const rolled = new Map<string, AnytaskState>();
  for (const task of tasks) {
    const key = task.threadKey;
    if (key === null || key.length === 0) continue;
    const current = rolled.get(key);
    if (
      current === undefined ||
      ANYTASK_STATUS_PRIORITY[task.state] < ANYTASK_STATUS_PRIORITY[current]
    ) {
      rolled.set(key, task.state);
    }
  }
  return Object.fromEntries(
    Array.from(rolled.entries()).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export const AnytaskTaskId = Schema.String.check(Schema.isPattern(/^t-[1-9][0-9]*$/));
export type AnytaskTaskId = typeof AnytaskTaskId.Type;

/** Summary streamed over RPC without the Markdown body; full body is loaded on demand. */
export const AnytaskSummary = Schema.Struct({
  id: AnytaskTaskId,
  title: Schema.String,
  /** Older servers omit `overview`; decode missing keys as `null`. */
  overview: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  state: AnytaskState,
  projects: Schema.Array(Schema.String),
  threadKey: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  ask: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  hasBody: Schema.Boolean,
});
export type AnytaskSummary = typeof AnytaskSummary.Type;

export const AnytaskSnapshotStatus = Schema.Literals(["ready", "unavailable", "error"]);

export const AnytaskSnapshot = Schema.Struct({
  status: AnytaskSnapshotStatus,
  tasks: Schema.Array(AnytaskSummary),
  /** Total completed task count across the store, or `null` when done tasks were omitted. */
  totalDoneCount: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Rolled-up status per bound thread across all listed tasks; omitted by older servers. */
  threadRollup: Schema.NullOr(AnytaskThreadRollup).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  /** Opaque digest of `threadRollup` for conditional `rollupOnly` polls. */
  rollupVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** True when a conditional `rollupOnly` poll matched `knownRollupVersion` and omitted `threadRollup`. */
  unchanged: Schema.optionalKey(Schema.Boolean),
  message: Schema.NullOr(Schema.String),
});
export type AnytaskSnapshot = typeof AnytaskSnapshot.Type;

export const AnytaskTaskDetail = Schema.Struct({
  id: AnytaskTaskId,
  updatedAt: Schema.String,
  body: Schema.String,
});

export const AnytaskTaskReadStatus = Schema.Literals(["ok", "not_found", "error"]);

export const AnytaskTaskReadResult = Schema.Struct({
  status: AnytaskTaskReadStatus,
  detail: Schema.NullOr(AnytaskTaskDetail),
  message: Schema.NullOr(Schema.String),
});
export type AnytaskTaskReadResult = typeof AnytaskTaskReadResult.Type;

export const ANYTASK_WS_METHODS = {
  getBoard: "fork.anytask.getBoard",
  subscribeBoard: "fork.anytask.subscribeBoard",
  readTask: "fork.anytask.readTask",
} as const;

export const AnytaskGetBoardInput = Schema.Struct({
  /** Omit full task summaries when the caller only needs per-thread status rollups. */
  rollupOnly: Schema.optionalKey(Schema.Boolean),
  /** Skip resending `threadRollup` when the server's current rollup matches this version. */
  knownRollupVersion: Schema.optionalKey(Schema.String),
});
export type AnytaskGetBoardInput = typeof AnytaskGetBoardInput.Type;

export const AnytaskSubscribeBoardInput = Schema.Struct({
  /** Omit full task summaries when the caller only needs per-thread status rollups. */
  rollupOnly: Schema.optionalKey(Schema.Boolean),
});
export type AnytaskSubscribeBoardInput = typeof AnytaskSubscribeBoardInput.Type;

export const AnytaskReadTaskInput = Schema.Struct({
  id: AnytaskTaskId,
});
export type AnytaskReadTaskInput = typeof AnytaskReadTaskInput.Type;

export const WsAnytaskGetBoardRpc = Rpc.make(ANYTASK_WS_METHODS.getBoard, {
  payload: AnytaskGetBoardInput,
  success: AnytaskSnapshot,
  error: EnvironmentAuthorizationError,
});

/** The board now and after each change. `getBoard` stays for clients that poll. */
export const WsAnytaskSubscribeBoardRpc = Rpc.make(ANYTASK_WS_METHODS.subscribeBoard, {
  payload: AnytaskSubscribeBoardInput,
  success: AnytaskSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsAnytaskReadTaskRpc = Rpc.make(ANYTASK_WS_METHODS.readTask, {
  payload: AnytaskReadTaskInput,
  success: AnytaskTaskReadResult,
  error: EnvironmentAuthorizationError,
});
