import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type { AcpToolCallState } from "../../runtimeModel.ts";
import { stripPendingWakeFailureMetadata } from "./pendingWakeFailures.ts";
import type { AcpForegroundIdleHost, AcpForegroundIdleTurnView } from "./types.ts";

export interface AcpForegroundIdleAdapterSubagentView<Status extends string = string> {
  readonly task: { readonly status: Status };
}

export interface AcpForegroundIdleAdapterCarryoverView<
  Subagent extends AcpForegroundIdleAdapterSubagentView<string>,
> {
  readonly sessionId: string;
  readonly subagents: ReadonlyArray<Subagent>;
}

export interface AcpForegroundIdleAdapterControllerInput<
  Turn extends AcpForegroundIdleTurnView & {
    readonly input: { readonly message: unknown };
    readonly subagents: ReadonlyMap<string, Subagent>;
  },
  Subagent extends AcpForegroundIdleAdapterSubagentView<Status>,
  Carryover extends AcpForegroundIdleAdapterCarryoverView<Subagent>,
  PendingRequests extends { readonly size: number },
  Status extends string = Subagent["task"]["status"],
> extends Omit<
  AcpForegroundIdleHost<Turn>,
  | "hasOpenRequests"
  | "clearOpenAgentRequests"
  | "clearAgentRequests"
  | "isAwaitedTool"
  | "isDaemonTool"
  | "isSubagentTool"
  | "isCompactionTurn"
  | "subagentStatuses"
  | "hasRunningDetachedAwaitedTool"
  | "hasDetachedTool"
  | "hasSubagentById"
  | "hasRunningCarryoverSubagent"
  | "hasActiveTurnDeferredOrOpenWork"
  | "completeDetachedUnawaitedTools"
  | "idleCarryoverSubagents"
  | "terminalizeCarryoverAndIdleSubagents"
  | "clearPersistedPendingWakeFailureInCache"
  | "classifyPromptError"
> {
  readonly pendingRuntimeRequests: Ref.Ref<PendingRequests>;
  readonly pendingWirePrompts: { clear(): void };
  readonly openAgentRequests: () => Set<string>;
  readonly agentRequests: { readonly size: number; readonly clear: () => void };
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, Turn>>;
  readonly carryoverSubagents: Ref.Ref<Carryover | null>;
  readonly idleOutlivingSubagents: ReadonlyMap<string, ReadonlyMap<string, Subagent>>;
  readonly nativeMetadataBySessionId: Ref.Ref<
    Map<string, OrchestrationV2ProviderThreadNativeMetadata>
  >;
  readonly toolOutlivesPrompt?: ((tool: AcpToolCallState) => boolean) | undefined;
  readonly toolDaemonOutlivesPrompt?: ((tool: AcpToolCallState) => boolean) | undefined;
  readonly promptFailure?:
    | ((cause: unknown) => OrchestrationV2ProviderFailure | undefined)
    | undefined;
  readonly isSubagentTool: (tool: AcpToolCallState) => boolean;
  readonly isCompactionMessage: (message: Turn["input"]["message"]) => boolean;
  readonly hasDeferredBackgroundWork: (turn: Turn) => boolean;
  readonly subagentHasPendingBackgroundWork: (subagent: Subagent) => boolean;
  readonly subagentStatusBlocksTurnSettlement: (status: Status) => boolean;
  readonly subagentStatusIsTerminal: (status: Status) => boolean;
  readonly emitTool: (
    turn: Turn,
    tool: AcpToolCallState,
    status: "completed",
  ) => Effect.Effect<void>;
  readonly projectCarryoverSubagentStatus: (
    subagent: Subagent,
    status: "idle" | "interrupted",
  ) => Effect.Effect<void>;
  readonly terminalizeCarryoverSubagents: (carryover: Carryover | null) => Effect.Effect<void>;
  readonly stopIdleOutlivingSubagents: () => Effect.Effect<void>;
  readonly terminalizeSubagentTools: (subagent: Subagent) => Effect.Effect<void>;
}

/** Maps ACP adapter refs and tool/subagent projections onto the foreground-idle host interface. */
export function makeAcpForegroundIdleAdapterHost<
  Turn extends AcpForegroundIdleTurnView & {
    readonly input: { readonly message: unknown };
    readonly subagents: ReadonlyMap<string, Subagent>;
  },
  Subagent extends AcpForegroundIdleAdapterSubagentView<Status>,
  Carryover extends AcpForegroundIdleAdapterCarryoverView<Subagent>,
  PendingRequests extends { readonly size: number },
  Status extends string = Subagent["task"]["status"],
>(
  input: AcpForegroundIdleAdapterControllerInput<
    Turn,
    Subagent,
    Carryover,
    PendingRequests,
    Status
  >,
): AcpForegroundIdleHost<Turn> {
  const isAwaitedTool = (tool: AcpToolCallState) => input.toolOutlivesPrompt?.(tool) === true;
  const isDaemonTool = (turn: Turn, tool: AcpToolCallState) =>
    turn.daemonToolCallIds?.has(tool.toolCallId) === true ||
    input.toolDaemonOutlivesPrompt?.(tool) === true;

  return {
    ...input,
    hasOpenRequests: () =>
      Effect.map(
        Ref.get(input.pendingRuntimeRequests),
        (pending) =>
          input.openAgentRequests().size > 0 || input.agentRequests.size > 0 || pending.size > 0,
      ),
    clearOpenAgentRequests: () => {
      input.openAgentRequests().clear();
    },
    clearAgentRequests: () => input.agentRequests.clear(),
    quarantineNativeTransport: (generation) =>
      Effect.sync(() => {
        input.pendingWirePrompts.clear();
      }).pipe(Effect.andThen(input.quarantineNativeTransport(generation))),
    failReleasedTools: () =>
      Effect.sync(() => {
        input.pendingWirePrompts.clear();
      }).pipe(Effect.andThen(input.failReleasedTools())),
    isAwaitedTool,
    isDaemonTool,
    isSubagentTool: input.isSubagentTool,
    isCompactionTurn: (turn) => input.isCompactionMessage(turn.input.message),
    subagentStatuses: (turn) =>
      [...turn.subagents.values()].map((subagent) => subagent.task.status),
    hasRunningDetachedAwaitedTool: (sessionId, ignoreTool) =>
      Ref.get(input.detachedUnawaitedTools).pipe(
        Effect.map((detached) => {
          for (const [toolCallId, owner] of detached) {
            if (owner.nativeThreadId !== sessionId) continue;
            const tool = owner.tools.get(toolCallId);
            if (
              tool !== undefined &&
              ignoreTool?.(tool) !== true &&
              input.normalizeToolStatus(tool.status) === "running" &&
              !isDaemonTool(owner, tool) &&
              isAwaitedTool(tool)
            ) {
              return true;
            }
          }
          return false;
        }),
      ),
    hasDetachedTool: (sessionId, toolCallId) =>
      Ref.get(input.detachedUnawaitedTools).pipe(
        Effect.map((detached) => detached.get(toolCallId)?.nativeThreadId === sessionId),
      ),
    hasSubagentById: (turn, nativeTaskId) => turn.subagents.has(nativeTaskId),
    hasRunningCarryoverSubagent: (sessionId) =>
      Ref.get(input.carryoverSubagents).pipe(
        Effect.map(
          (carryover) =>
            carryover !== null &&
            carryover.sessionId === sessionId &&
            carryover.subagents.some(input.subagentHasPendingBackgroundWork),
        ),
      ),
    hasActiveTurnDeferredOrOpenWork: (turn) =>
      input.hasDeferredBackgroundWork(turn) ||
      [...turn.tools.values()].some((tool) => {
        if (isDaemonTool(turn, tool) || input.isSubagentTool(tool)) return false;
        const status = input.normalizeToolStatus(tool.status);
        return status === "pending" || status === "running" || status === "waiting";
      }),
    completeDetachedUnawaitedTools: Effect.fnUntraced(function* (sessionId) {
      const detached = yield* Ref.get(input.detachedUnawaitedTools);
      for (const [toolCallId, owner] of detached) {
        if (owner.nativeThreadId !== sessionId) continue;
        const tool = owner.tools.get(toolCallId);
        const status = tool === undefined ? undefined : input.normalizeToolStatus(tool.status);
        if (
          tool !== undefined &&
          !isDaemonTool(owner, tool) &&
          (status === "pending" || status === "running")
        ) {
          yield* input.emitTool(owner, { ...tool, status: "completed" }, "completed");
        }
      }
    }),
    idleCarryoverSubagents: Effect.fnUntraced(function* (sessionId) {
      const carryover = yield* Ref.get(input.carryoverSubagents);
      if (carryover === null || carryover.sessionId !== sessionId) return;
      yield* Ref.set(input.carryoverSubagents, null);
      for (const subagent of carryover.subagents) {
        if (input.subagentStatusBlocksTurnSettlement(subagent.task.status)) {
          yield* input.projectCarryoverSubagentStatus(subagent, "idle");
        }
      }
    }),
    terminalizeCarryoverAndIdleSubagents: Effect.fnUntraced(function* () {
      const carryover = yield* Ref.getAndSet(input.carryoverSubagents, null);
      yield* input.terminalizeCarryoverSubagents(carryover);
      const idleSubagents = [...input.idleOutlivingSubagents.values()].flatMap((entries) => [
        ...entries.values(),
      ]);
      yield* input.stopIdleOutlivingSubagents();
      for (const subagent of idleSubagents) {
        yield* input.terminalizeSubagentTools(subagent);
        if (!input.subagentStatusIsTerminal(subagent.task.status)) {
          yield* input.projectCarryoverSubagentStatus(subagent, "interrupted");
        }
      }
    }),
    clearPersistedPendingWakeFailureInCache: (sessionId) => {
      const current = Ref.getUnsafe(input.nativeMetadataBySessionId);
      const cached = current.get(sessionId);
      if (cached !== undefined) {
        const stripped = stripPendingWakeFailureMetadata(cached);
        const updated = new Map(current);
        if (stripped === null) updated.delete(sessionId);
        else updated.set(sessionId, stripped);
        input.nativeMetadataBySessionId.ref.current = updated;
      }
    },
    classifyPromptError: (cause) =>
      input.promptFailure?.(cause) ?? makeProviderFailure({ cause, class: "provider_error" }),
  };
}
