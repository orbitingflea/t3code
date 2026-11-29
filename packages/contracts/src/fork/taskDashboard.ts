import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { IsoDateTime } from "../baseSchemas.ts";

/** Task states in display priority order. */
export const DASHBOARD_TASK_STATES = ["blocked", "in_progress", "todo", "done"] as const;
export const DashboardTaskState = Schema.Literals(DASHBOARD_TASK_STATES);
export type DashboardTaskState = typeof DashboardTaskState.Type;

export const DASHBOARD_TASK_STATE_TITLES: Readonly<Record<DashboardTaskState, string>> = {
  blocked: "Blocked",
  in_progress: "In progress",
  todo: "Todo",
  done: "Done",
};

/** Maximum number of recently completed tasks shown in the Done section. */
export const DASHBOARD_DONE_LIMIT = 10;

export const DashboardTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: DashboardTaskState,
  projects: Schema.Array(Schema.String),
  threadKey: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  ask: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  body: Schema.String,
});
export type DashboardTask = typeof DashboardTask.Type;

/** All tasks read from the server's configured task directory, sorted by `updatedAt` descending. */
export const TaskDashboardSnapshot = Schema.Struct({
  configured: Schema.Boolean,
  tasks: Schema.Array(DashboardTask),
});
export type TaskDashboardSnapshot = typeof TaskDashboardSnapshot.Type;

export const TASK_DASHBOARD_WS_METHODS = {
  subscribe: "fork.taskDashboard.subscribe",
} as const;

export const WsSubscribeTaskDashboardRpc = Rpc.make(TASK_DASHBOARD_WS_METHODS.subscribe, {
  payload: Schema.Struct({}),
  success: TaskDashboardSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});
