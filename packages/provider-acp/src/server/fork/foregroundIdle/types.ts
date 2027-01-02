import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderSessionId, ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "../../AcpSessionRuntime.ts";
import type { AcpToolCallState } from "../../runtimeModel.ts";

export type AcpForegroundIdleDiskProbeResult =
  | { readonly kind: "ready"; readonly idleIdx: number }
  | {
      readonly kind: "b1_failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    }
  | { readonly kind: "lagging" }
  | { readonly kind: "error" };

export type AcpForegroundIdleCompactionCheckpointResult =
  | { readonly kind: "ready"; readonly checkpointIdx: number }
  | {
      readonly kind: "b1_failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    }
  | { readonly kind: "missing" };

export type AcpForegroundIdleOutcomeResult =
  | { readonly kind: "clean" }
  | {
      readonly kind: "failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    };

export interface AcpForegroundIdleSummary {
  readonly status: string;
  readonly notFullyIdle: number;
  readonly stepCount: number;
}

export interface AcpPendingWakeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
}

export interface AcpForegroundIdleEarlyReleaseFlavor {
  readonly supported: (initializeResult: EffectAcpSchema.InitializeResponse) => boolean;
  readonly countUserInputs: (
    sessionId: string,
    runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<number | undefined>;
  readonly probeDiskSandwich: (input: {
    readonly sessionId: string;
    readonly turnKind: "user" | "rwake";
    readonly compaction?: boolean | undefined;
    readonly expectedUserInputs?: number | undefined;
    readonly slotIdleIdx?: number | undefined;
    readonly preSupersededIdx?: number | undefined;
    readonly runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) => Effect.Effect<AcpForegroundIdleDiskProbeResult>;
  readonly readOutcome: (input: {
    readonly sessionId: string;
    readonly idleIdx: number;
    readonly stopReason: EffectAcpSchema.StopReason;
    readonly retired?: boolean | undefined;
    readonly runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) => Effect.Effect<AcpForegroundIdleOutcomeResult>;
  readonly readB1Outcome: (input: {
    readonly sessionId: string;
    readonly preSupersededIdx: number;
    readonly runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) => Effect.Effect<AcpForegroundIdleOutcomeResult>;
  readonly readConversationSummary: (
    sessionId: string,
    runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<AcpForegroundIdleSummary | undefined>;
  readonly readCompactionCheckpoint: (input: {
    readonly sessionId: string;
    readonly expectedUserInputs: number;
    readonly preSupersededIdx?: number | undefined;
    readonly runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) => Effect.Effect<AcpForegroundIdleCompactionCheckpointResult>;
}

export interface OpenPromptSlot {
  readonly id: string;
  readonly sessionId: string;
  readonly generation: number;
  idleIdx: number;
  superseded: boolean;
  wireSeq: number;
  lastActivityAt: number;
  watchdog: Fiber.Fiber<void, never> | undefined;
}

export class AcpForegroundIdleContainmentError extends Schema.TaggedError<AcpForegroundIdleContainmentError>()(
  "AcpForegroundIdleContainmentError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isContainmentError = Schema.is(AcpForegroundIdleContainmentError);

export const toContainmentError = (cause: unknown): AcpForegroundIdleContainmentError =>
  isContainmentError(cause)
    ? cause
    : new AcpForegroundIdleContainmentError({
        detail: "Failed to contain the previous ACP runtime during teardown.",
        cause,
      });

export interface AcpForegroundIdleTurnView {
  readonly nativeThreadId: string;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly tools: ReadonlyMap<string, AcpToolCallState>;
  readonly unawaitedToolCallIds: Set<string>;
  readonly daemonToolCallIds?: ReadonlySet<string> | undefined;
  readonly promptDispatched: Deferred.Deferred<void, never>;
  readonly promptWireSettled: Deferred.Deferred<void, never>;
  readonly foregroundIdle: Deferred.Deferred<void>;
  readonly promptSequence: number;
  interrupted: boolean;
  readonly interruptRequested: boolean;
  readonly finalized: boolean;
  promptSettled: boolean;
  promptSettledStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  replyOpen: boolean;
}

export interface AcpForegroundIdleHost<Turn extends AcpForegroundIdleTurnView> {
  readonly flavor: AcpForegroundIdleEarlyReleaseFlavor | undefined;
  readonly runtimeHarness: string;
  readonly watchdogTimeoutMs?: number | undefined;
  readonly sessionScope: Scope.Scope;
  readonly runtimeTransitionPermit: Semaphore.Semaphore;
  readonly runtimeCallbackPermit: Semaphore.Semaphore;
  readonly continuationPermit: Semaphore.Semaphore;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly activeTurn: Ref.Ref<Turn | null>;
  readonly continuationRequested: Ref.Ref<"provider" | "worker" | false>;
  readonly continuationGeneration: Ref.Ref<number>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly wakeBuffer: Ref.Ref<Array<EffectAcpSchema.SessionNotification>>;
  readonly resetWakeReports: Effect.Effect<void>;
  readonly allocateSlotId: Effect.Effect<string>;
  readonly getRuntime: () => AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly getRuntimeScope: () => Scope.Closeable | undefined;
  readonly hasOpenRequests: () => Effect.Effect<boolean>;
  readonly clearOpenAgentRequests: () => void;
  readonly clearAgentRequests: () => void;
  readonly isAwaitedTool: (tool: AcpToolCallState) => boolean;
  readonly isDaemonTool: (turn: Turn, tool: AcpToolCallState) => boolean;
  readonly isSubagentTool: (tool: AcpToolCallState) => boolean;
  readonly isCompactionTurn: (turn: Turn) => boolean;
  readonly subagentStatuses: (turn: Turn) => Iterable<string>;
  readonly normalizeToolStatus: (
    status: AcpToolCallState["status"],
  ) => "pending" | "running" | "waiting" | "completed" | "failed";
  readonly hasRunningDetachedAwaitedTool: (
    sessionId: string,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => Effect.Effect<boolean>;
  readonly hasDetachedTool: (sessionId: string, toolCallId: string) => Effect.Effect<boolean>;
  readonly hasSubagentById: (turn: Turn, nativeTaskId: string) => boolean;
  readonly hasRunningCarryoverSubagent: (sessionId: string) => Effect.Effect<boolean>;
  readonly hasActiveTurnDeferredOrOpenWork: (turn: Turn) => boolean;
  readonly runCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly advanceCallbackGeneration: Effect.Effect<number>;
  readonly quarantineNativeTransport: (generation: number) => Effect.Effect<void>;
  readonly requireRuntimeRestart: Effect.Effect<void>;
  readonly cancelPendingRuntimeRequests: (options?: {
    readonly stopMcpCalls: boolean;
  }) => Effect.Effect<void>;
  readonly completeDetachedUnawaitedTools: (sessionId: string) => Effect.Effect<void>;
  readonly failReleasedTools: () => Effect.Effect<void>;
  readonly idleCarryoverSubagents: (sessionId: string) => Effect.Effect<void>;
  readonly terminalizeCarryoverAndIdleSubagents: () => Effect.Effect<void>;
  readonly terminalizeOpenForegroundTools: (
    turn: Turn,
    status?: "completed" | "failed",
  ) => Effect.Effect<void>;
  readonly terminalizeOpenRunOwnedItems: (
    turn: Turn,
    options: { readonly terminalizeSubagents: boolean },
  ) => Effect.Effect<void>;
  readonly quarantineStoppedRun: () => Effect.Effect<void>;
  readonly reconcileOutlivingSubagents: (turn: Turn) => Effect.Effect<void>;
  readonly scheduleDeferredFinalize: (turn: Turn) => Effect.Effect<void>;
  readonly finalizeTurn: (
    turn: Turn,
    status: "completed" | "interrupted" | "failed" | "cancelled",
    failure?: OrchestrationV2ProviderFailure,
    options?: {
      readonly threadDisposition?: "reusable" | "broken";
      readonly foregroundIdleRelease?: boolean;
      readonly promptDropped?: true;
    },
  ) => Effect.Effect<void>;
  readonly publishProviderThreadState: (
    sessionId: string,
    options?: {
      readonly status?: OrchestrationV2ProviderThread["status"];
      readonly clearPendingBackgroundTasks?: boolean;
    },
  ) => Effect.Effect<void>;
  readonly clearPersistedPendingWakeFailureInCache: (sessionId: string) => void;
  readonly offerContinuationRun: (sessionId: string) => Effect.Effect<boolean>;
  readonly classifyPromptError: (cause: unknown) => OrchestrationV2ProviderFailure;
  readonly classifyStopReasonError: (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
  ) => OrchestrationV2ProviderFailure | undefined;
}

export interface AcpForegroundIdleEarlyFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  readonly promptDropped: boolean;
}

export interface AcpForegroundIdlePreparedUserTurn {
  readonly earlyFailure: AcpForegroundIdleEarlyFailure | null;
  readonly userInputCountBeforePrompt: number | undefined;
  readonly preSupersededIdx: number | undefined;
  readonly inheritedBackgroundHold: boolean;
}

export interface AcpForegroundIdlePromptSettlementTracker {
  readonly onSuccess: (
    result: EffectAcpSchema.PromptResponse,
    superseded: () => boolean,
  ) => Effect.Effect<void>;
  readonly onCause: (
    cause: Cause.Cause<EffectAcpErrors.AcpError>,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly wasHandledReleased: () => boolean;
  readonly mergeHiddenFailure: <
    T extends {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly blankReply?: boolean;
      readonly resumeWith?: string;
    },
  >(
    outcome: T | "completed" | undefined,
  ) =>
    | T
    | {
        readonly failure: OrchestrationV2ProviderFailure;
        readonly threadDisposition: "reusable" | "broken";
        readonly blankReply?: undefined;
        readonly resumeWith?: undefined;
      }
    | undefined;
}

export interface AcpForegroundIdleController<Turn extends AcpForegroundIdleTurnView> {
  readonly isSupported: () => boolean;
  readonly isWireOpenOrStopping: () => boolean;
  readonly getOpenSlot: (sessionId: string) => OpenPromptSlot | undefined;
  readonly isOpenRwake: (turn: Turn | null) => boolean;
  readonly inheritsHold: (
    turn: Turn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => Effect.Effect<boolean>;
  readonly overlayProviderThread: (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
  ) => OrchestrationV2ProviderThread;
  readonly consumePendingWakeFailureForTurnStart: (
    sessionId: string,
    persistedMetadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
    isContinuationTurn: boolean,
  ) => Effect.Effect<AcpForegroundIdleEarlyFailure | null>;
  readonly finalizeSyntheticEarlyFailure: (input: {
    readonly sessionId: string;
    readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
    readonly earlyFailure: AcpForegroundIdleEarlyFailure;
    readonly providerSessionId: ProviderSessionId;
    readonly driver: ProviderDriverKind;
    readonly deriveProviderTurnId: (nativeTurnId: string) => ProviderTurnId;
    readonly resolveInitialMetadata: (
      sessionId: string,
      threadMetadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
    ) => OrchestrationV2ProviderThreadNativeMetadata | null;
    readonly resolveContextUsage: (
      sessionId: string,
      fallback: OrchestrationV2ProviderThread["contextUsage"],
    ) => OrchestrationV2ProviderThread["contextUsage"];
    readonly publishStartedTurn: (
      turn: Turn,
      activeProviderThread: OrchestrationV2ProviderThread,
    ) => void;
  }) => Effect.Effect<void>;
  readonly tryShortCircuitResume: (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<OrchestrationV2ProviderThread | undefined>;
  readonly awaitStoppingTeardown: () => Effect.Effect<void, AcpForegroundIdleContainmentError>;
  readonly countUserInputsBeforePrompt: (
    sessionId: string,
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<number | undefined>;
  readonly prepareUserTurnStart: (input: {
    readonly sessionId: string;
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
    readonly isContinuationTurn: boolean;
  }) => Effect.Effect<AcpForegroundIdlePreparedUserTurn>;
  readonly attachStartedTurn: (
    turn: Turn,
    prepared: AcpForegroundIdlePreparedUserTurn,
    isContinuationTurn: boolean,
  ) => Effect.Effect<boolean>;
  readonly onSteerCommitted: (
    turn: Turn,
    userInputCountBeforeSteer: number | undefined,
  ) => Effect.Effect<void>;
  readonly beforeSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
  readonly releaseCompactionBeforeWakeRequest: () => Effect.Effect<void>;
  readonly onSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
  readonly onRequestHoldExit: () => Effect.Effect<void>;
  readonly handleContinuationOnOpenSlot: (
    turn: Turn,
    attachedToOpenSlot: boolean,
  ) => Effect.Effect<boolean>;
  readonly clearIdleRwakeReplyOpenIfNeeded: (turn: Turn, hasDeferredWork: boolean) => void;
  readonly cancelTurnProbe: (turn: Turn) => Effect.Effect<void>;
  readonly trackPromptSettlement: (
    turn: Turn,
    sequence: number,
  ) => AcpForegroundIdlePromptSettlementTracker;
  readonly handleHardStopIfOpenOrStopping: () => Effect.Effect<
    boolean,
    AcpForegroundIdleContainmentError
  >;
  /** Drops what the agent sent on its own, unless a released prompt still owns it. */
  readonly abandonRefusedTurnStart: (sessionId: string) => Effect.Effect<void>;
  readonly beginRuntimeTeardown: (
    scope: Scope.Closeable | undefined,
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<{ readonly handledScope: boolean; readonly needsFinish: boolean }>;
  readonly handleRollback: (sessionId: string | null) => Effect.Effect<void>;
  readonly handleSessionFinalizer: () => Effect.Effect<boolean>;
}

export const interruptFiberDetached = (
  fiber: Fiber.Fiber<void, never> | undefined,
): Effect.Effect<void> =>
  fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);

export const isForegroundIdleSupported = <Turn extends AcpForegroundIdleTurnView>(
  host: Pick<AcpForegroundIdleHost<Turn>, "flavor" | "activeSessionSetup">,
): boolean => {
  if (host.flavor === undefined) return false;
  const setup = Ref.getUnsafe(host.activeSessionSetup);
  return setup !== null && host.flavor.supported(setup.initializeResult);
};

export const sessionAwaitsBackgroundWork = Effect.fnUntraced(function* <
  Turn extends AcpForegroundIdleTurnView,
>(
  host: Pick<
    AcpForegroundIdleHost<Turn>,
    "hasRunningDetachedAwaitedTool" | "hasRunningCarryoverSubagent"
  >,
  sessionId: string,
  ignoreTool?: (tool: AcpToolCallState) => boolean,
) {
  if (yield* host.hasRunningDetachedAwaitedTool(sessionId, ignoreTool)) return true;
  return yield* host.hasRunningCarryoverSubagent(sessionId);
});

export const updateContinuationState = <Turn extends AcpForegroundIdleTurnView>(
  host: Pick<
    AcpForegroundIdleHost<Turn>,
    | "continuationPermit"
    | "continuationGeneration"
    | "continuationRequested"
    | "stoppedRunQuarantine"
    | "wakeBuffer"
    | "resetWakeReports"
  >,
  options: {
    readonly bumpGeneration?: boolean;
    readonly clearRequest?: boolean;
    readonly quarantine?: boolean;
    readonly clearWakeBuffer?: boolean;
  },
): Effect.Effect<void> =>
  host.continuationPermit.withPermit(
    Effect.gen(function* () {
      if (options.quarantine) yield* Ref.set(host.stoppedRunQuarantine, true);
      if (options.clearRequest) yield* Ref.set(host.continuationRequested, false);
      if (options.bumpGeneration) {
        yield* Ref.update(host.continuationGeneration, (value) => value + 1);
      }
      if (options.clearWakeBuffer) {
        yield* Ref.set(host.wakeBuffer, []);
        yield* host.resetWakeReports;
      }
    }),
  );
