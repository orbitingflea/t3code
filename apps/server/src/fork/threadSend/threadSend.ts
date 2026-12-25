import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IdleOnlySkipReason,
  type OrchestratorMcpThreadSendSkippedResult,
} from "@t3tools/contracts/fork/threadSendOptions";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadSendInput } from "@t3tools/contracts/orchestratorMcp";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementSendMode } from "../../orchestration-v2/ThreadManagementService.ts";
import type * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../../serverSettings.ts";

/** Recorded as no receipt, so an idle-only send skips without creating a message or run. */
export class OrchestratorIdleOnlySkippedError extends Schema.TaggedError<OrchestratorIdleOnlySkippedError>()(
  "OrchestratorIdleOnlySkippedError",
  { commandId: CommandId, threadId: ThreadId, reason: IdleOnlySkipReason },
) {
  override get message(): string {
    return `Thread ${this.threadId} is not idle (${this.reason}).`;
  }
}

type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

type IdleOnlyProjectionSlice = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "turnItems" | "runtimeRequests"
>;

/** Narrow record filter carrying every item needed to evaluate `idleOnlyDispatchRefusal`. */
const IDLE_ONLY_PROJECTION_FILTER = {
  turnItemTypes: ["error", "user_message"] as const,
  turnItemStatuses: ["failed", "pending"] as const,
  runtimeRequestStatuses: ["pending"] as const,
};

const ENDED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const epochMs = (iso: string | null) => {
  if (iso === null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

export function validateThreadSendOptions(
  input: Pick<
    OrchestratorMcpThreadSendInput,
    "mode" | "idleOnly" | "freshContext" | "outputSchema"
  >,
): string | undefined {
  const mode = input.mode ?? "auto";
  if (input.idleOnly === true && mode !== "auto" && mode !== "queue") {
    return `idleOnly cannot be combined with mode "${mode}".`;
  }
  if (mode === "fyi" && (input.freshContext === true || input.outputSchema !== undefined)) {
    return `mode "fyi" cannot be combined with freshContext or outputSchema.`;
  }
  return undefined;
}

export function loadThreadSendTarget<E>(
  input: { readonly projectId: ProjectId; readonly threadId: ThreadId; readonly idleOnly?: true },
  getProjectThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
    target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionStore.ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionStore.ProjectionRecords<K>, E>,
): Effect.Effect<
  {
    readonly target: ProjectionStore.ProjectionRecords<"runs" | "providerTurns">;
    readonly idleOnlyTarget: IdleOnlyProjectionSlice | undefined;
  },
  E
> {
  if (input.idleOnly === true) {
    return getProjectThreadRecords(
      input,
      ["runs", "providerTurns", "turnItems", "runtimeRequests"],
      IDLE_ONLY_PROJECTION_FILTER,
    ).pipe(Effect.map((records) => ({ target: records, idleOnlyTarget: records })));
  }
  return getProjectThreadRecords(input, ["runs", "providerTurns"]).pipe(
    Effect.map((target) => ({ target, idleOnlyTarget: undefined })),
  );
}

export function resolveThreadSendDispatchMode(
  input: { readonly idleOnly?: true },
  mode: ThreadManagementSendMode,
  dispatchMode: MessageDispatchCommand["dispatchMode"],
): {
  readonly dispatchMode: MessageDispatchCommand["dispatchMode"];
  readonly explicitQueue: boolean;
} {
  return input.idleOnly === true
    ? { dispatchMode: { type: "start_immediately" }, explicitQueue: false }
    : { dispatchMode, explicitQueue: mode === "queue" };
}

const loadIdleOnlyRefusal = Effect.fnUntraced(function* (
  input: {
    readonly idleOnly?: true | undefined;
    readonly modelSelection?: ModelSelection | undefined;
  },
  target: IdleOnlyProjectionSlice,
  serverSettings: ServerSettings.ServerSettingsService["Service"],
  worktreePreparing: boolean,
) {
  const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
  return idleOnlyDispatchRefusal(input, target, {
    nowMs: DateTime.toEpochMillis(yield* DateTime.now),
    providerEnabled: resolveProjectProviderInstanceEnabled(
      settings,
      target.thread.projectId,
      (input.modelSelection ?? target.thread.modelSelection).instanceId,
    ),
    worktreePreparing,
  });
});

export const shouldSkipIdleOnlyWorktreeRestoreEffect = (
  input: Parameters<typeof loadIdleOnlyRefusal>[0],
  idleOnlyTarget: IdleOnlyProjectionSlice | undefined,
  serverSettings: ServerSettings.ServerSettingsService["Service"],
): Effect.Effect<boolean> =>
  idleOnlyTarget === undefined
    ? Effect.succeed(false)
    : loadIdleOnlyRefusal(input, idleOnlyTarget, serverSettings, false).pipe(
        Effect.map((reason) => reason !== undefined),
      );

/**
 * Orchestrator-side under-lock guard for `idleOnly: true` dispatches: skips whenever the thread
 * is busy or ineligible so no message, run, or queued turn is created.
 */
export function idleOnlyDispatchRefusal(
  command: { readonly idleOnly?: true | undefined },
  projection: IdleOnlyProjectionSlice,
  context: {
    readonly nowMs: number;
    readonly providerEnabled: boolean;
    readonly worktreePreparing: boolean;
  },
): IdleOnlySkipReason | undefined {
  if (command.idleOnly !== true) return undefined;
  if (projection.thread.deletedAt !== null) return "deleted";
  if (projection.thread.archivedAt !== null) return "archived";
  if (projection.thread.settledOverride === "settled") return "settled";
  if (
    projection.thread.snoozedUntil != null &&
    DateTime.toEpochMillis(projection.thread.snoozedUntil) > context.nowMs
  ) {
    return "snoozed";
  }
  if (projection.runs.some((run) => run.status === "queued")) return "queued_run";
  if (projection.runs.some((run) => !ENDED_RUN_STATUSES.has(run.status))) return "live_run";
  if (
    projection.turnItems.some(
      (item) =>
        item.runId !== null &&
        item.type === "user_message" &&
        item.status === "pending" &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
    )
  ) {
    return "queued_run";
  }
  if (projection.runtimeRequests.some((request) => request.status === "pending")) {
    return "pending_request";
  }
  const latestRun = latestExecutedRun(projection.runs);
  if (
    (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
    latestRun.startedAt === null &&
    latestRun.workspacePreparation?.type === "worktree" &&
    projection.thread.worktreePath === null
  ) {
    return "worktree_missing";
  }
  if (context.worktreePreparing) return "worktree_preparing";
  if (!context.providerEnabled) return "provider_disabled";
  const failure =
    latestRun?.providerInstanceId === projection.thread.providerInstanceId
      ? latestRootProviderFailure(latestRun, projection.turnItems)
      : null;
  if (failure?.class === "usage_limit") {
    const resetAtMs = epochMs(failure.resetAt ?? null);
    if (resetAtMs === undefined || resetAtMs > context.nowMs) {
      return "usage_limit";
    }
  }
  return undefined;
}

/**
 * Evaluates `idleOnly` under the thread lock before queue reconciliation or unread-steer requeue,
 * so a skipped probe causes zero mutations on the thread.
 */
export const assertIdleOnlyCommandUnderLock = Effect.fn("threadSend.assertIdleOnlyUnderLock")(
  function* (
    command: OrchestrationV2ServerCommand,
    deps: {
      readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
      readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
      readonly worktreeSetupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
    },
  ) {
    if (command.type !== "message.dispatch" || command.idleOnly !== true) return;
    const { commandId, threadId } = command;
    if ((yield* deps.projectionStore.findThread(threadId)) === null) return;
    const records = yield* deps.projectionStore.getThreadRecords(
      threadId,
      ["runs", "turnItems", "runtimeRequests"],
      IDLE_ONLY_PROJECTION_FILTER,
    );
    const worktreePreparing =
      records.thread.worktreePath === null &&
      (yield* deps.worktreeSetupTracker.workspaceIsHeld(threadId));
    const reason = yield* loadIdleOnlyRefusal(
      command,
      records,
      deps.serverSettings,
      worktreePreparing,
    );
    if (reason !== undefined) {
      return yield* new OrchestratorIdleOnlySkippedError({ commandId, threadId, reason });
    }
  },
);

const isIdleOnlySkippedError = Schema.is(OrchestratorIdleOnlySkippedError);

export const catchIdleOnlySkipped =
  (threadId: ThreadId, link: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.catchIf(
      self,
      (error): error is Extract<E, OrchestratorIdleOnlySkippedError> =>
        isIdleOnlySkippedError(error),
      (error) =>
        Effect.succeed({
          threadId,
          link,
          delivery: "skipped" as const,
          reason: error.reason,
        } satisfies OrchestratorMcpThreadSendSkippedResult),
    );
