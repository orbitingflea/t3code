import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderSessionId, ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import type { AcpToolCallState } from "../runtimeModel.ts";

const ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX = "antigravity-open-prompt:";
const INITIAL_QUIET_PROBE_DELAY: Duration.Input = "300 millis";
const REPEAT_QUIET_PROBE_DELAY: Duration.Input = "1000 millis";
const MAX_CONSECUTIVE_STRUCTURAL_ERRORS = 5;
const MAX_COMPACTION_WAKE_CHECKPOINT_READS = 5;
const DEFAULT_OPEN_SLOT_WATCHDOG_TIMEOUT_MS = 15 * 60_000;
const WATCHDOG_SLICE_MS = 30_000;
const WATCHDOG_HOST_SLEEP_TOLERANCE_MS = 30_000;

const TURN_WIRE_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "usage_update",
  "tool_call",
  "tool_call_update",
]);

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

export type ForegroundIdleWireState =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Open"; readonly slot: OpenPromptSlot }
  | {
      readonly _tag: "Stopping";
      readonly slot: OpenPromptSlot;
      readonly targetScope: Scope.Closeable | undefined;
      readonly targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"];
      readonly needsPostContainAbort: boolean;
      inFlight: Deferred.Deferred<void, AcpForegroundIdleContainmentError> | null;
    };

export interface AcpForegroundIdleTurnView {
  readonly nativeThreadId: string;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly tools: ReadonlyMap<string, AcpToolCallState>;
  readonly unawaitedToolCallIds: Set<string>;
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

interface TurnForegroundIdleState {
  turnKind: "user" | "rwake";
  expectedUserInputs: number | undefined;
  preSupersededIdx: number | undefined;
  inheritedBackgroundHold: boolean;
  steered: boolean;
  compactionWakeReadsLeft: number;
  wireSeq: number;
  probeGeneration: number;
  probeFiber: Fiber.Fiber<void, never> | undefined;
  dispatchProbeFiber: Fiber.Fiber<void, never> | undefined;
  readonly releasedSlotBySequence: Map<number, OpenPromptSlot>;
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
  readonly isDaemonTool: (tool: AcpToolCallState) => boolean;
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
      readonly sessionScoped?: boolean;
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
  readonly getWireState: () => ForegroundIdleWireState;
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
  readonly readPendingWakeFailure: (
    sessionId: string,
    persistedMetadata?: OrchestrationV2ProviderThreadNativeMetadata | null,
  ) => AcpPendingWakeFailure | null;
  readonly rememberPendingWakeFailure: (sessionId: string, pending: AcpPendingWakeFailure) => void;
  readonly consumePendingWakeFailure: (
    sessionId: string,
    persistedMetadata?: OrchestrationV2ProviderThreadNativeMetadata | null,
  ) => AcpPendingWakeFailure | null;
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
  readonly clearPendingWakeFailure: (sessionId: string) => void;
  readonly awaitStoppingTeardown: () => Effect.Effect<void, AcpForegroundIdleContainmentError>;
  readonly countUserInputsBeforePrompt: (
    sessionId: string,
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<number | undefined>;
  readonly prepareFenceBeforeUserPrompt: (input: {
    readonly sessionId: string;
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) => Effect.Effect<
    | { readonly kind: "proceed"; readonly preSupersededIdx: number | undefined }
    | {
        readonly kind: "failed";
        readonly failure: OrchestrationV2ProviderFailure;
        readonly threadDisposition: "reusable" | "broken";
      }
  >;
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
  readonly registerTurn: (
    turn: Turn,
    input: {
      readonly turnKind: "user" | "rwake";
      readonly expectedUserInputs?: number | undefined;
      readonly preSupersededIdx?: number | undefined;
      readonly inheritedBackgroundHold?: boolean | undefined;
    },
  ) => void;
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
  readonly armQuietProbe: (turn: Turn) => Effect.Effect<void>;
  readonly handleContinuationOnOpenSlot: (
    turn: Turn,
    attachedToOpenSlot: boolean,
  ) => Effect.Effect<boolean>;
  readonly clearIdleRwakeReplyOpenIfNeeded: (turn: Turn, hasDeferredWork: boolean) => void;
  readonly cancelTurnProbe: (turn: Turn) => Effect.Effect<void>;
  readonly getReleasedSlotForSequence: (turn: Turn, sequence: number) => OpenPromptSlot | undefined;
  readonly readB1OutcomeIfSuperseded: (turn: Turn) => Effect.Effect<AcpForegroundIdleOutcomeResult>;
  readonly handleReleasedPromptSettlement: (
    slot: OpenPromptSlot,
    exit: Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<void>;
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
  readonly handleRollback: (sessionId: string | null) => Effect.Effect<void>;
  readonly handleSessionFinalizer: () => Effect.Effect<boolean>;
}

export function stripPendingWakeFailureMetadata(
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  if (metadata == null) return null;
  if (!("pendingWakeFailure" in metadata)) return metadata;
  const { pendingWakeFailure: _dropped, ...rest } = metadata;
  return Object.values(rest).some((value) => value !== undefined) ? rest : null;
}

function createAcpForegroundIdleController<Turn extends AcpForegroundIdleTurnView>(
  host: AcpForegroundIdleHost<Turn>,
): AcpForegroundIdleController<Turn> {
  const pendingWakeFailureBySessionId = new Map<string, AcpPendingWakeFailure>();
  const turnStates = new WeakMap<Turn, TurnForegroundIdleState>();
  let wireState: ForegroundIdleWireState = { _tag: "Idle" };
  let compactionWakeReleaseOfferSessionId: string | null = null;
  const readWireState = (): ForegroundIdleWireState => wireState;

  const containmentError = (cause: unknown): AcpForegroundIdleContainmentError =>
    isContainmentError(cause)
      ? cause
      : new AcpForegroundIdleContainmentError({
          detail: "Failed to contain the previous ACP runtime during teardown.",
          cause,
        });

  const isSupported = (): boolean => {
    if (host.flavor === undefined) return false;
    const setup = Ref.getUnsafe(host.activeSessionSetup);
    if (setup === null) return false;
    return host.flavor.supported(setup.initializeResult);
  };

  const getOpenSlot = (sessionId: string): OpenPromptSlot | undefined =>
    wireState._tag === "Open" &&
    !wireState.slot.superseded &&
    wireState.slot.sessionId === sessionId
      ? wireState.slot
      : undefined;

  const cancelSlotWatchdog = (slot: OpenPromptSlot): Effect.Effect<void> => {
    const wd = slot.watchdog;
    slot.watchdog = undefined;
    return wd === undefined
      ? Effect.void
      : Fiber.interrupt(wd).pipe(Effect.forkDetach, Effect.asVoid);
  };

  const cancelTurnProbe = (turn: Turn): Effect.Effect<void> => {
    const state = turnStates.get(turn);
    if (state === undefined) return Effect.void;
    state.probeGeneration += 1;
    const probe = state.probeFiber;
    state.probeFiber = undefined;
    const dispatchProbe = state.dispatchProbeFiber;
    state.dispatchProbeFiber = undefined;
    const interruptProbe =
      probe === undefined
        ? Effect.void
        : Fiber.interrupt(probe).pipe(Effect.forkDetach, Effect.asVoid);
    const interruptDispatchProbe =
      dispatchProbe === undefined
        ? Effect.void
        : Fiber.interrupt(dispatchProbe).pipe(Effect.forkDetach, Effect.asVoid);
    return interruptProbe.pipe(Effect.andThen(interruptDispatchProbe));
  };

  const closeRuntimeAndContain = Effect.fn("AcpForegroundIdle.closeRuntimeAndContain")(function* (
    targetScope: Scope.Closeable | undefined,
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ): Effect.fn.Return<void, AcpForegroundIdleContainmentError> {
    if (targetScope !== undefined) {
      yield* Scope.close(targetScope, Exit.void).pipe(Effect.ignore);
    }
    if (targetRuntime.containAfterClose !== undefined) {
      yield* targetRuntime.containAfterClose.pipe(Effect.mapError(containmentError));
    }
  });

  // CB helper: complete a cleanly settled Open slot.
  const completeSlot = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    yield* cancelSlotWatchdog(slot);
    yield* host.completeDetachedUnawaitedTools(slot.sessionId);
    const active = yield* Ref.get(host.activeTurn);
    if (active !== null && !active.finalized && active.nativeThreadId === slot.sessionId) {
      yield* cancelTurnProbe(active);
      active.promptSettled = true;
      active.promptSettledStatus = "completed";
      active.replyOpen = false;
      yield* host.reconcileOutlivingSubagents(active);
      yield* host.scheduleDeferredFinalize(active);
      return;
    }
    yield* host.cancelPendingRuntimeRequests();
    yield* host.idleCarryoverSubagents(slot.sessionId);
    yield* host.publishProviderThreadState(slot.sessionId, {
      sessionScoped: true,
      clearPendingBackgroundTasks: true,
    });
  });

  // CB helper: abort an Open/Stopping slot on failure, cancel, stop, rollback, or close.
  const abortSlot = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    compactionWakeReleaseOfferSessionId = null;
    yield* cancelSlotWatchdog(slot);
    yield* host.cancelPendingRuntimeRequests();
    yield* host.failReleasedTools();
    yield* host.terminalizeCarryoverAndIdleSubagents();
    yield* host.continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.set(host.wakeBuffer, []);
        yield* host.resetWakeReports;
      }),
    );
  });

  // CB helper: fail an Open slot (attaching to R_wake if active, else persisting pendingWakeFailure).
  const failOpenSlot = Effect.fnUntraced(function* (
    slot: OpenPromptSlot,
    failure: OrchestrationV2ProviderFailure,
    threadDisposition: "reusable" | "broken",
  ) {
    if (wireState._tag !== "Stopping") {
      wireState = { _tag: "Idle" };
    }
    yield* host.requireRuntimeRestart;
    yield* abortSlot(slot);
    const active = yield* Ref.get(host.activeTurn);
    if (active !== null && !active.finalized && active.nativeThreadId === slot.sessionId) {
      yield* cancelTurnProbe(active);
      yield* host.terminalizeOpenForegroundTools(active, "failed");
      yield* host.finalizeTurn(active, "failed", failure, { threadDisposition });
      return;
    }
    pendingWakeFailureBySessionId.set(slot.sessionId, { failure, threadDisposition });
    yield* host.publishProviderThreadState(slot.sessionId, {
      sessionScoped: true,
      status: "idle",
      clearPendingBackgroundTasks: true,
    });
    if (!(yield* Ref.get(host.continuationRequested))) {
      yield* host.offerContinuationRun(slot.sessionId);
    }
  });

  // Antigravity answers the newest prompt only after the session's awaited background work ends.
  const sessionAwaitsBackgroundWork = Effect.fnUntraced(function* (
    sessionId: string,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) {
    if (yield* host.hasRunningDetachedAwaitedTool(sessionId, ignoreTool)) return true;
    return yield* host.hasRunningCarryoverSubagent(sessionId);
  });

  const isWatchdogPaused = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    if (yield* host.hasOpenRequests()) return true;
    if (yield* sessionAwaitsBackgroundWork(slot.sessionId)) return true;
    const active = yield* Ref.get(host.activeTurn);
    if (active !== null && !active.finalized && active.nativeThreadId === slot.sessionId) {
      if (host.hasActiveTurnDeferredOrOpenWork(active)) return true;
    }
    return false;
  });

  const makeWatchdogTimeoutFailure = (timeoutMs: number): OrchestrationV2ProviderFailure => {
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
    return makeProviderFailure({
      class: "provider_error",
      message: `${host.runtimeHarness} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`,
      retryable: true,
    });
  };

  const runOpenSlotWatchdog = Effect.fn("AcpForegroundIdle.watchdog")(function* (
    slot: OpenPromptSlot,
  ) {
    const timeoutMs = host.watchdogTimeoutMs ?? DEFAULT_OPEN_SLOT_WATCHDOG_TIMEOUT_MS;
    while (wireState._tag === "Open" && wireState.slot === slot && !slot.superseded) {
      const sliceStartedAt = yield* Clock.currentTimeMillis;
      const remaining = slot.lastActivityAt + timeoutMs - sliceStartedAt;
      if (remaining > 0) {
        const slice = Math.min(remaining, WATCHDOG_SLICE_MS);
        yield* Effect.sleep(Duration.millis(slice));
        const now = yield* Clock.currentTimeMillis;
        if (
          wireState._tag === "Open" &&
          wireState.slot === slot &&
          !slot.superseded &&
          now - sliceStartedAt > slice + WATCHDOG_HOST_SLEEP_TOLERANCE_MS
        ) {
          slot.lastActivityAt = now;
        }
        continue;
      }

      const outcome = yield* host.runtimeTransitionPermit.withPermit(
        Effect.gen(function* () {
          // Step (1) under CB: pause check or snapshot seq0
          const phase1 = yield* host.runCallbackAtGeneration(
            slot.generation,
            Effect.gen(function* () {
              if (wireState._tag !== "Open" || wireState.slot !== slot || slot.superseded) {
                return { _tag: "done" as const };
              }
              const now = yield* Clock.currentTimeMillis;
              if (slot.lastActivityAt + timeoutMs > now) {
                return { _tag: "rearm" as const };
              }
              if (yield* isWatchdogPaused(slot)) {
                slot.lastActivityAt = now;
                return { _tag: "rearm" as const };
              }
              return { _tag: "probe" as const, seq0: slot.wireSeq };
            }),
          );
          if (Option.isNone(phase1) || phase1.value._tag === "done") return "done" as const;
          if (phase1.value._tag === "rearm") return "rearm" as const;
          const seq0 = phase1.value.seq0;

          // Step (2) off CB: readOutcome + conversation_summaries.db (<= 1s)
          const targetRuntime = host.getRuntime();
          const recordedOutcome =
            host.flavor === undefined
              ? ({ kind: "clean" } as const)
              : yield* host.flavor.readOutcome({
                  sessionId: slot.sessionId,
                  idleIdx: slot.idleIdx,
                  stopReason: "end_turn",
                  retired: true,
                  runtime: targetRuntime,
                });
          const summary =
            host.flavor === undefined
              ? undefined
              : yield* host.flavor.readConversationSummary(slot.sessionId, targetRuntime);

          // Step (3) under CB: re-verify Open && !superseded && wireSeq===seq0 && unpaused
          const phase3 = yield* host.runCallbackAtGeneration(
            slot.generation,
            Effect.gen(function* () {
              if (wireState._tag !== "Open" || wireState.slot !== slot || slot.superseded) {
                return { _tag: "done" as const };
              }
              const now = yield* Clock.currentTimeMillis;
              if (slot.wireSeq !== seq0 || (yield* isWatchdogPaused(slot))) {
                slot.lastActivityAt = now;
                return { _tag: "rearm" as const };
              }
              const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
              const targetScope = host.getRuntimeScope();
              const closingRuntime = host.getRuntime();
              // Clear watchdog reference before completeSlot/failOpenSlot so we do not self-interrupt.
              slot.watchdog = undefined;
              wireState = {
                _tag: "Stopping",
                slot,
                targetScope,
                targetRuntime: closingRuntime,
                needsPostContainAbort: false,
                inFlight: closeDone,
              };
              host.clearOpenAgentRequests();
              yield* host.quarantineNativeTransport(slot.generation);
              yield* host.advanceCallbackGeneration;
              yield* host.requireRuntimeRestart;

              const cleanAndFullyIdle =
                recordedOutcome.kind === "clean" &&
                summary !== undefined &&
                summary.status === "CASCADE_RUN_STATUS_IDLE" &&
                summary.notFullyIdle === 0;
              if (cleanAndFullyIdle) {
                yield* completeSlot(slot);
                const liveAfterComplete = yield* Ref.get(host.activeTurn);
                if (liveAfterComplete === null || liveAfterComplete.finalized) {
                  yield* host.continuationPermit.withPermit(
                    Effect.gen(function* () {
                      yield* Ref.update(host.continuationGeneration, (value) => value + 1);
                      yield* Ref.set(host.continuationRequested, false);
                      yield* Ref.set(host.wakeBuffer, []);
                      yield* host.resetWakeReports;
                    }),
                  );
                }
              } else {
                const failure =
                  recordedOutcome.kind === "failed"
                    ? recordedOutcome.failure
                    : makeWatchdogTimeoutFailure(timeoutMs);
                const disposition =
                  recordedOutcome.kind === "failed"
                    ? recordedOutcome.threadDisposition
                    : "reusable";
                yield* failOpenSlot(slot, failure, disposition);
              }
              return {
                _tag: "teardown" as const,
                closeDone,
                targetScope,
                targetRuntime: closingRuntime,
              };
            }),
          );
          if (Option.isNone(phase3) || phase3.value._tag === "done") return "done" as const;
          if (phase3.value._tag === "rearm") return "rearm" as const;

          // Step (4) off CB: closeRuntimeAndContain()
          const { closeDone, targetScope, targetRuntime: closingRuntime } = phase3.value;
          const containExit = yield* Effect.exit(
            closeRuntimeAndContain(targetScope, closingRuntime),
          );
          yield* host.runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              if (Exit.isSuccess(containExit)) {
                if (wireState._tag === "Stopping" && wireState.slot === slot) {
                  wireState = { _tag: "Idle" };
                }
                yield* Deferred.succeed(closeDone, undefined).pipe(Effect.ignore);
              } else {
                const error = containmentError(Cause.squash(containExit.cause));
                if (wireState._tag === "Stopping" && wireState.slot === slot) {
                  wireState.inFlight = null;
                }
                yield* Deferred.fail(closeDone, error).pipe(Effect.ignore);
              }
            }),
          );
          return "done" as const;
        }),
      );
      if (outcome !== "rearm") return;
    }
  });

  // CB helper: checks all §1.2 eligibility preconditions.
  const isTurnEligibleForEarlyRelease = Effect.fnUntraced(function* (
    turn: Turn,
    state: TurnForegroundIdleState,
  ) {
    if (!isSupported()) return false;
    if ((yield* Ref.get(host.activeTurn)) !== turn) return false;
    if (turn.finalized || turn.interrupted || turn.interruptRequested) return false;
    if (yield* host.hasOpenRequests()) return false;

    let runningAwaitedInTurn = false;
    for (const tool of turn.tools.values()) {
      if (host.isDaemonTool(tool)) continue;
      if (host.isSubagentTool(tool)) continue;
      const status = host.normalizeToolStatus(tool.status);
      if (status !== "pending" && status !== "running" && status !== "waiting") continue;
      if (host.isAwaitedTool(tool)) {
        if (status === "running") {
          runningAwaitedInTurn = true;
          continue;
        }
        // pending/waiting awaited tools block early release
        return false;
      }
      // any other pending/running/waiting foreground tool blocks early release
      return false;
    }

    let runningSubagent = false;
    for (const status of host.subagentStatuses(turn)) {
      if (status === "pending") return false;
      if (status === "running") runningSubagent = true;
    }

    const hasAwaitedWork =
      runningAwaitedInTurn ||
      runningSubagent ||
      (yield* host.hasRunningDetachedAwaitedTool(turn.nativeThreadId));
    if (!hasAwaitedWork) return false;

    if (state.turnKind === "user") {
      if (wireState._tag !== "Idle") return false;
      if (!(yield* Deferred.isDone(turn.promptDispatched))) return false;
      if (yield* Deferred.isDone(turn.promptWireSettled)) return false;
      if (state.expectedUserInputs === undefined) return false;
      return true;
    }

    return (
      wireState._tag === "Open" &&
      !wireState.slot.superseded &&
      wireState.slot.sessionId === turn.nativeThreadId
    );
  });

  const releaseUserTurnIntoOpenSlot = Effect.fnUntraced(function* (
    turn: Turn,
    state: TurnForegroundIdleState,
    runtimeGeneration: number,
    idleIdx: number,
  ) {
    // Mark running awaited tools as unawaited so finalizeTurn detaches them.
    for (const tool of turn.tools.values()) {
      if (
        !host.isDaemonTool(tool) &&
        !host.isSubagentTool(tool) &&
        host.isAwaitedTool(tool) &&
        host.normalizeToolStatus(tool.status) === "running"
      ) {
        turn.unawaitedToolCallIds.add(tool.toolCallId);
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const slotId = yield* host.allocateSlotId;
    const slot: OpenPromptSlot = {
      id: slotId,
      sessionId: turn.nativeThreadId,
      generation: runtimeGeneration,
      idleIdx,
      superseded: false,
      wireSeq: 0,
      lastActivityAt: now,
      watchdog: undefined,
    };
    wireState = { _tag: "Open", slot };
    state.releasedSlotBySequence.set(turn.promptSequence, slot);
    slot.watchdog = yield* runOpenSlotWatchdog(slot).pipe(Effect.forkIn(host.sessionScope));
    yield* Deferred.succeed(turn.foregroundIdle, undefined).pipe(Effect.ignore);
    yield* host.finalizeTurn(turn, "completed", undefined, {
      foregroundIdleRelease: true,
    });
  });

  const isCompactionAwaitingInheritedHold = Effect.fnUntraced(function* (
    turn: Turn | null,
    sessionId?: string,
  ) {
    if (!isSupported()) return undefined;
    if (turn === null || turn.finalized || turn.interrupted || turn.interruptRequested) {
      return undefined;
    }
    if (sessionId !== undefined && turn.nativeThreadId !== sessionId) return undefined;
    if (!host.isCompactionTurn(turn)) return undefined;
    const state = turnStates.get(turn);
    if (
      state === undefined ||
      state.turnKind !== "user" ||
      !state.inheritedBackgroundHold ||
      state.steered
    ) {
      return undefined;
    }
    if (wireState._tag !== "Idle") return undefined;
    if (turn.promptSequence <= 0) return undefined;
    if (yield* Deferred.isDone(turn.promptWireSettled)) return undefined;
    return state;
  });

  const isWakeNotificationDuringCompaction = Effect.fnUntraced(function* (
    turn: Turn,
    notification: EffectAcpSchema.SessionNotification,
  ) {
    const update = notification.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return update.content.type !== "text" || update.content.text.trim().length > 0;
      case "agent_message":
      case "agent_thought":
      case "agent_thought_chunk":
      case "plan":
      case "plan_update":
        return true;
      case "tool_call": {
        if (update.toolCallId.startsWith("acp-compaction:")) return false;
        if (turn.tools.has(update.toolCallId)) return false;
        if (host.hasSubagentById(turn, update.toolCallId)) return false;
        if (yield* host.hasDetachedTool(notification.sessionId, update.toolCallId)) return false;
        return true;
      }
      default:
        return false;
    }
  });

  const tryReleaseCompactionOnWake = Effect.fnUntraced(function* (
    active: Turn,
    state: TurnForegroundIdleState,
    sessionId: string,
  ): Effect.fn.Return<boolean> {
    if (host.flavor === undefined || state.expectedUserInputs === undefined) return false;
    if (state.compactionWakeReadsLeft <= 0) return false;
    const checkpoint = yield* host.flavor.readCompactionCheckpoint({
      sessionId: active.nativeThreadId,
      expectedUserInputs: state.expectedUserInputs,
      preSupersededIdx: state.preSupersededIdx,
      runtime: active.runtime,
    });
    const latestActive = yield* Ref.get(host.activeTurn);
    const latestState = yield* isCompactionAwaitingInheritedHold(latestActive, sessionId);
    if (latestActive !== active || latestState !== state) return false;
    if (checkpoint.kind === "missing") {
      state.compactionWakeReadsLeft -= 1;
      return false;
    }
    if (checkpoint.kind === "b1_failed") {
      yield* cancelTurnProbe(active);
      yield* host.requireRuntimeRestart;
      yield* host.terminalizeOpenForegroundTools(active, "failed");
      yield* host.finalizeTurn(active, "failed", checkpoint.failure, {
        threadDisposition: checkpoint.threadDisposition,
      });
      return false;
    }
    const runtimeGeneration = yield* Ref.get(host.runtimeCallbackGeneration);
    yield* releaseUserTurnIntoOpenSlot(active, state, runtimeGeneration, checkpoint.checkpointIdx);
    return true;
  });

  const restartQuietProbe = Effect.fnUntraced(function* (turn: Turn) {
    if (!isSupported()) return;
    const state = turnStates.get(turn);
    if (state === undefined) return;
    const previous = state.probeFiber;
    state.probeFiber = undefined;
    if (previous !== undefined) {
      yield* Fiber.interrupt(previous).pipe(Effect.forkDetach, Effect.asVoid);
    }
    if (turn.finalized || turn.interrupted || turn.interruptRequested) return;
    const probeGeneration = ++state.probeGeneration;
    const seq0 = state.wireSeq;
    const runtimeGeneration = yield* Ref.get(host.runtimeCallbackGeneration);

    const fiber = yield* Effect.gen(function* () {
      yield* Effect.sleep(INITIAL_QUIET_PROBE_DELAY);
      let structuralErrors = 0;
      while (true) {
        const preCheck = yield* host.runCallbackAtGeneration(
          runtimeGeneration,
          Effect.gen(function* () {
            if (state.probeGeneration !== probeGeneration || state.wireSeq !== seq0) {
              return null;
            }
            if (!(yield* isTurnEligibleForEarlyRelease(turn, state))) {
              return null;
            }
            return {
              sessionId: turn.nativeThreadId,
              turnKind: state.turnKind,
              compaction: host.isCompactionTurn(turn),
              expectedUserInputs: state.expectedUserInputs,
              slotIdleIdx: wireState._tag === "Open" ? wireState.slot.idleIdx : undefined,
              preSupersededIdx: state.preSupersededIdx,
              runtime: turn.runtime,
            };
          }),
        );
        if (Option.isNone(preCheck) || preCheck.value === null) return;

        const diskResult = yield* host.flavor!.probeDiskSandwich(preCheck.value);
        if (diskResult.kind === "lagging") {
          structuralErrors = 0;
          yield* Effect.sleep(REPEAT_QUIET_PROBE_DELAY);
          continue;
        }
        if (diskResult.kind === "error") {
          structuralErrors += 1;
          if (structuralErrors >= MAX_CONSECUTIVE_STRUCTURAL_ERRORS) return;
          yield* Effect.sleep(REPEAT_QUIET_PROBE_DELAY);
          continue;
        }

        if (diskResult.kind === "b1_failed") {
          yield* host.runCallbackAtGeneration(
            runtimeGeneration,
            Effect.gen(function* () {
              if (state.probeGeneration !== probeGeneration || state.wireSeq !== seq0) return;
              if (!(yield* isTurnEligibleForEarlyRelease(turn, state))) return;
              state.probeFiber = undefined;
              yield* host.requireRuntimeRestart;
              yield* host.terminalizeOpenForegroundTools(turn, "failed");
              yield* host.finalizeTurn(turn, "failed", diskResult.failure, {
                threadDisposition: diskResult.threadDisposition,
              });
            }),
          );
          return;
        }

        // Step E (CB commit)
        yield* host.runCallbackAtGeneration(
          runtimeGeneration,
          Effect.gen(function* () {
            if (state.probeGeneration !== probeGeneration || state.wireSeq !== seq0) return;
            if (!(yield* isTurnEligibleForEarlyRelease(turn, state))) return;
            if (state.turnKind === "user") {
              state.probeFiber = undefined;
              yield* releaseUserTurnIntoOpenSlot(
                turn,
                state,
                runtimeGeneration,
                diskResult.idleIdx,
              );
              return;
            }
            state.probeFiber = undefined;
            for (const tool of turn.tools.values()) {
              if (
                !host.isDaemonTool(tool) &&
                !host.isSubagentTool(tool) &&
                host.isAwaitedTool(tool) &&
                host.normalizeToolStatus(tool.status) === "running"
              ) {
                turn.unawaitedToolCallIds.add(tool.toolCallId);
              }
            }
            if (wireState._tag === "Open" && !wireState.slot.superseded) {
              wireState.slot.idleIdx = diskResult.idleIdx;
              wireState.slot.lastActivityAt = yield* Clock.currentTimeMillis;
            }
            yield* host.finalizeTurn(turn, "completed", undefined, {
              foregroundIdleRelease: true,
            });
          }),
        );
        return;
      }
    }).pipe(Effect.forkIn(host.sessionScope));

    state.probeFiber = fiber;
  });

  // Runs Stopping containment (joining inFlight or retrying when null), retiring to Idle on success.
  const runOrRetryStoppingTeardown = Effect.fnUntraced(function* (): Effect.fn.Return<
    void,
    AcpForegroundIdleContainmentError
  > {
    while (true) {
      const current = readWireState();
      if (current._tag !== "Stopping") return;
      if (current.inFlight !== null) {
        yield* Deferred.await(current.inFlight);
        return;
      }
      const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
      current.inFlight = closeDone;
      const containExit = yield* Effect.exit(
        closeRuntimeAndContain(current.targetScope, current.targetRuntime),
      );
      if (Exit.isFailure(containExit)) {
        const error = containmentError(Cause.squash(containExit.cause));
        yield* host.runtimeCallbackPermit.withPermit(
          Effect.gen(function* () {
            if (wireState._tag === "Stopping" && wireState.slot === current.slot) {
              wireState.inFlight = null;
            }
            yield* Deferred.fail(closeDone, error).pipe(Effect.ignore);
          }),
        );
        return yield* error;
      }
      yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if (wireState._tag !== "Stopping" || wireState.slot !== current.slot) {
            yield* Deferred.succeed(closeDone, undefined).pipe(Effect.ignore);
            return;
          }
          if (current.needsPostContainAbort) {
            yield* abortSlot(current.slot);
            yield* host.quarantineStoppedRun();
            const live = yield* Ref.get(host.activeTurn);
            if (live !== null && !live.finalized) {
              yield* cancelTurnProbe(live);
              yield* host.finalizeTurn(live, "interrupted");
            } else {
              yield* host.publishProviderThreadState(current.slot.sessionId, {
                sessionScoped: true,
                clearPendingBackgroundTasks: true,
              });
            }
            yield* host.requireRuntimeRestart;
          }
          wireState = { _tag: "Idle" };
          yield* Deferred.succeed(closeDone, undefined).pipe(Effect.ignore);
        }),
      );
      return;
    }
  });

  const baseController: Pick<
    AcpForegroundIdleController<Turn>,
    | "isSupported"
    | "getWireState"
    | "isWireOpenOrStopping"
    | "getOpenSlot"
    | "isOpenRwake"
    | "inheritsHold"
    | "overlayProviderThread"
    | "readPendingWakeFailure"
    | "rememberPendingWakeFailure"
    | "consumePendingWakeFailure"
    | "clearPendingWakeFailure"
    | "abandonRefusedTurnStart"
    | "awaitStoppingTeardown"
    | "countUserInputsBeforePrompt"
    | "prepareFenceBeforeUserPrompt"
    | "registerTurn"
    | "onSteerCommitted"
    | "beforeSessionUpdate"
    | "releaseCompactionBeforeWakeRequest"
    | "onSessionUpdate"
    | "onRequestHoldExit"
    | "armQuietProbe"
    | "cancelTurnProbe"
    | "getReleasedSlotForSequence"
    | "readB1OutcomeIfSuperseded"
    | "handleReleasedPromptSettlement"
    | "handleHardStopIfOpenOrStopping"
    | "handleRollback"
    | "handleSessionFinalizer"
  > = {
    isSupported,
    getWireState: () => wireState,
    isWireOpenOrStopping: () => wireState._tag !== "Idle",
    getOpenSlot,
    isOpenRwake: (turn) => {
      if (turn === null) return false;
      const state = turnStates.get(turn);
      return (
        state?.turnKind === "rwake" &&
        wireState._tag === "Open" &&
        !wireState.slot.superseded &&
        wireState.slot.sessionId === turn.nativeThreadId
      );
    },
    inheritsHold: (turn, ignoreTool) =>
      isSupported()
        ? sessionAwaitsBackgroundWork(turn.nativeThreadId, ignoreTool)
        : Effect.succeed(false),

    overlayProviderThread: (sessionId, providerThread) => {
      const openSlot = getOpenSlot(sessionId);
      const pendingWakeFailure = pendingWakeFailureBySessionId.get(sessionId);

      let nextTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> | undefined =
        providerThread.pendingBackgroundTasks;
      const hasExistingMarker =
        nextTasks?.some((task) => task.taskId.startsWith(ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX)) ===
        true;
      if (openSlot !== undefined || hasExistingMarker) {
        const filtered = (nextTasks ?? []).filter(
          (task) => !task.taskId.startsWith(ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX),
        );
        nextTasks =
          openSlot === undefined
            ? filtered
            : [
                ...filtered,
                {
                  taskId: `${ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX}${openSlot.id}`,
                  kind: "background_task",
                  description: "Waiting for background work",
                  awaited: true,
                },
              ];
      }

      const strippedMetadata = stripPendingWakeFailureMetadata(providerThread.nativeMetadata);
      const nextMetadata: OrchestrationV2ProviderThreadNativeMetadata | null =
        pendingWakeFailure === undefined
          ? strippedMetadata
          : strippedMetadata === null
            ? { pendingWakeFailure }
            : { ...strippedMetadata, pendingWakeFailure };

      if (
        nextTasks === providerThread.pendingBackgroundTasks &&
        nextMetadata === (providerThread.nativeMetadata ?? null)
      ) {
        return providerThread;
      }
      return {
        ...providerThread,
        ...(nextTasks === undefined ? {} : { pendingBackgroundTasks: [...nextTasks] }),
        nativeMetadata: nextMetadata,
      };
    },

    readPendingWakeFailure: (sessionId, persistedMetadata) => {
      const inMemory = pendingWakeFailureBySessionId.get(sessionId);
      if (inMemory !== undefined) return inMemory;
      const persisted = persistedMetadata?.pendingWakeFailure ?? null;
      return persisted === null
        ? null
        : {
            failure: persisted.failure,
            threadDisposition: persisted.threadDisposition,
          };
    },

    rememberPendingWakeFailure: (sessionId, pending) => {
      pendingWakeFailureBySessionId.set(sessionId, pending);
    },

    consumePendingWakeFailure: (sessionId, persistedMetadata) => {
      const inMemory = pendingWakeFailureBySessionId.get(sessionId);
      const persisted = persistedMetadata?.pendingWakeFailure ?? null;
      const found =
        inMemory ??
        (persisted === null
          ? null
          : {
              failure: persisted.failure,
              threadDisposition: persisted.threadDisposition,
            });
      if (found === null) return null;
      pendingWakeFailureBySessionId.delete(sessionId);
      host.clearPersistedPendingWakeFailureInCache(sessionId);
      return found;
    },

    clearPendingWakeFailure: (sessionId) => {
      pendingWakeFailureBySessionId.delete(sessionId);
      host.clearPersistedPendingWakeFailureInCache(sessionId);
    },

    awaitStoppingTeardown: () => runOrRetryStoppingTeardown(),

    countUserInputsBeforePrompt: (sessionId, runtime) =>
      !isSupported() || host.flavor === undefined
        ? Effect.undefined
        : host.flavor.countUserInputs(sessionId, runtime),

    prepareFenceBeforeUserPrompt: Effect.fnUntraced(function* ({ sessionId, runtime }) {
      const slot = getOpenSlot(sessionId);
      if (slot === undefined || host.flavor === undefined) {
        return { kind: "proceed" as const, preSupersededIdx: undefined };
      }
      // Off CB: check whether P1 already recorded a hidden failure after idleIdx.
      const outcome = yield* host.flavor.readOutcome({
        sessionId,
        idleIdx: slot.idleIdx,
        stopReason: "end_turn",
        runtime,
      });
      return yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if (wireState._tag !== "Open" || wireState.slot !== slot || slot.superseded) {
            return { kind: "proceed" as const, preSupersededIdx: undefined };
          }
          if (outcome.kind === "failed") {
            wireState = { _tag: "Idle" };
            yield* host.requireRuntimeRestart;
            yield* abortSlot(slot);
            pendingWakeFailureBySessionId.delete(sessionId);
            host.clearPersistedPendingWakeFailureInCache(sessionId);
            return {
              kind: "failed" as const,
              failure: outcome.failure,
              threadDisposition: outcome.threadDisposition,
            };
          }
          slot.superseded = true;
          yield* cancelSlotWatchdog(slot);
          wireState = { _tag: "Idle" };
          return { kind: "proceed" as const, preSupersededIdx: slot.idleIdx };
        }),
      );
    }),

    registerTurn: (turn, input) => {
      turnStates.set(turn, {
        turnKind: input.turnKind,
        expectedUserInputs: input.expectedUserInputs,
        preSupersededIdx: input.preSupersededIdx,
        inheritedBackgroundHold: input.inheritedBackgroundHold === true,
        steered: false,
        compactionWakeReadsLeft: MAX_COMPACTION_WAKE_CHECKPOINT_READS,
        wireSeq: 0,
        probeGeneration: 0,
        probeFiber: undefined,
        dispatchProbeFiber: undefined,
        releasedSlotBySequence: new Map(),
      });
    },

    onSteerCommitted: Effect.fnUntraced(function* (turn, userInputCountBeforeSteer) {
      let state = turnStates.get(turn);
      if (state === undefined) {
        state = {
          turnKind: "user",
          expectedUserInputs: undefined,
          preSupersededIdx: undefined,
          inheritedBackgroundHold: false,
          steered: true,
          compactionWakeReadsLeft: 0,
          wireSeq: 0,
          probeGeneration: 0,
          probeFiber: undefined,
          dispatchProbeFiber: undefined,
          releasedSlotBySequence: new Map(),
        };
        turnStates.set(turn, state);
      } else {
        state.steered = true;
        state.compactionWakeReadsLeft = 0;
      }
      const openSlot = getOpenSlot(turn.nativeThreadId);
      if (openSlot !== undefined) {
        openSlot.superseded = true;
        yield* cancelSlotWatchdog(openSlot);
        wireState = { _tag: "Idle" };
        state.preSupersededIdx = openSlot.idleIdx;
        state.turnKind = "user";
        state.expectedUserInputs =
          userInputCountBeforeSteer === undefined ? undefined : userInputCountBeforeSteer + 1;
      } else if (state.turnKind === "user") {
        if (state.expectedUserInputs !== undefined) {
          state.expectedUserInputs += 1;
        } else if (userInputCountBeforeSteer !== undefined) {
          state.expectedUserInputs = userInputCountBeforeSteer + 1;
        }
      }
      state.wireSeq += 1;
      yield* cancelTurnProbe(turn);
    }),

    beforeSessionUpdate: Effect.fnUntraced(function* (notification) {
      compactionWakeReleaseOfferSessionId = null;
      const active = yield* Ref.get(host.activeTurn);
      const state = yield* isCompactionAwaitingInheritedHold(active, notification.sessionId);
      if (state === undefined || active === null) return;
      if (!(yield* isWakeNotificationDuringCompaction(active, notification))) return;
      if (yield* tryReleaseCompactionOnWake(active, state, notification.sessionId)) {
        compactionWakeReleaseOfferSessionId = notification.sessionId;
      }
    }),

    releaseCompactionBeforeWakeRequest: Effect.fnUntraced(function* () {
      const active = yield* Ref.get(host.activeTurn);
      const state = yield* isCompactionAwaitingInheritedHold(active);
      if (state === undefined || active === null) return;
      yield* tryReleaseCompactionOnWake(active, state, active.nativeThreadId);
    }),

    onSessionUpdate: Effect.fnUntraced(function* (notification) {
      const pendingOfferSessionId = compactionWakeReleaseOfferSessionId;
      compactionWakeReleaseOfferSessionId = null;
      if (
        pendingOfferSessionId === notification.sessionId &&
        (yield* Ref.get(host.activeTurn)) === null &&
        !(yield* Ref.get(host.stoppedRunQuarantine)) &&
        !(yield* Ref.get(host.continuationRequested))
      ) {
        yield* host.offerContinuationRun(notification.sessionId);
      }
      if (!isSupported()) return;
      if (!TURN_WIRE_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)) return;
      if (
        wireState._tag === "Open" &&
        !wireState.slot.superseded &&
        wireState.slot.sessionId === notification.sessionId
      ) {
        wireState.slot.wireSeq += 1;
        wireState.slot.lastActivityAt = yield* Clock.currentTimeMillis;
      }
      const active = yield* Ref.get(host.activeTurn);
      if (
        active !== null &&
        !active.finalized &&
        !active.interrupted &&
        active.nativeThreadId === notification.sessionId
      ) {
        const state = turnStates.get(active);
        if (state !== undefined) {
          state.wireSeq += 1;
          yield* restartQuietProbe(active);
        }
      }
    }),

    onRequestHoldExit: Effect.fnUntraced(function* () {
      if (!isSupported()) return;
      if (wireState._tag === "Open" && !wireState.slot.superseded) {
        wireState.slot.wireSeq += 1;
        wireState.slot.lastActivityAt = yield* Clock.currentTimeMillis;
      }
      const active = yield* Ref.get(host.activeTurn);
      if (active !== null && !active.finalized && !active.interrupted) {
        const state = turnStates.get(active);
        if (state !== undefined) {
          state.wireSeq += 1;
          yield* restartQuietProbe(active);
        }
      }
    }),

    armQuietProbe: (turn) => restartQuietProbe(turn),
    cancelTurnProbe,

    getReleasedSlotForSequence: (turn, sequence) =>
      turnStates.get(turn)?.releasedSlotBySequence.get(sequence),

    readB1OutcomeIfSuperseded: (turn) => {
      const preSupersededIdx = turnStates.get(turn)?.preSupersededIdx;
      if (preSupersededIdx === undefined || host.flavor === undefined) {
        return Effect.succeed({ kind: "clean" as const });
      }
      return host.flavor.readB1Outcome({
        sessionId: turn.nativeThreadId,
        preSupersededIdx,
        runtime: turn.runtime,
      });
    },

    handleReleasedPromptSettlement: (slot, exit) =>
      host.runtimeTransitionPermit.withPermit(
        Effect.gen(function* () {
          if (wireState._tag !== "Open" || wireState.slot !== slot || slot.superseded) {
            return;
          }
          if ((yield* Ref.get(host.runtimeCallbackGeneration)) !== slot.generation) {
            return;
          }

          type SettlementOutcome =
            | { readonly kind: "clean" }
            | { readonly kind: "cancelled" }
            | {
                readonly kind: "failed";
                readonly failure: OrchestrationV2ProviderFailure;
                readonly threadDisposition: "reusable" | "broken";
              };

          let outcome: SettlementOutcome;
          if (Exit.isFailure(exit)) {
            outcome = {
              kind: "failed",
              failure: host.classifyPromptError(Cause.squash(exit.cause)),
              threadDisposition: "reusable",
            };
          } else {
            const result = exit.value;
            if (result.stopReason === "cancelled") {
              outcome = { kind: "cancelled" };
            } else if (result.stopReason === "error") {
              outcome = {
                kind: "failed",
                failure:
                  host.classifyStopReasonError(result.stopReason, result.error) ??
                  makeProviderFailure({ class: "provider_error" }),
                threadDisposition: "reusable",
              };
            } else {
              // Off CB: run readOutcome on EVERY RPC response (including end_turn).
              const diskOutcome =
                host.flavor === undefined
                  ? ({ kind: "clean" } as const)
                  : yield* host.flavor.readOutcome({
                      sessionId: slot.sessionId,
                      idleIdx: slot.idleIdx,
                      stopReason: result.stopReason,
                      runtime: host.getRuntime(),
                    });
              if (diskOutcome.kind === "failed") {
                outcome = diskOutcome;
              } else {
                const stopFailure = host.classifyStopReasonError(result.stopReason, result.error);
                outcome =
                  stopFailure !== undefined
                    ? { kind: "failed", failure: stopFailure, threadDisposition: "reusable" }
                    : { kind: "clean" };
              }
            }
          }

          yield* host.runCallbackAtGeneration(
            slot.generation,
            Effect.gen(function* () {
              if (wireState._tag !== "Open" || wireState.slot !== slot || slot.superseded) {
                return;
              }
              if (outcome.kind === "failed") {
                yield* failOpenSlot(slot, outcome.failure, outcome.threadDisposition);
                return;
              }
              if (outcome.kind === "cancelled") {
                wireState = { _tag: "Idle" };
                yield* abortSlot(slot);
                const active = yield* Ref.get(host.activeTurn);
                if (
                  active !== null &&
                  !active.finalized &&
                  active.nativeThreadId === slot.sessionId
                ) {
                  yield* cancelTurnProbe(active);
                  yield* host.terminalizeOpenRunOwnedItems(active, {
                    terminalizeSubagents: true,
                  });
                  yield* host.finalizeTurn(active, "cancelled");
                } else {
                  yield* host.publishProviderThreadState(slot.sessionId, {
                    sessionScoped: true,
                    clearPendingBackgroundTasks: true,
                  });
                }
                return;
              }
              wireState = { _tag: "Idle" };
              yield* completeSlot(slot);
            }),
          );
        }),
      ),

    handleHardStopIfOpenOrStopping: Effect.fnUntraced(function* () {
      const initial = readWireState();
      if (initial._tag === "Idle") return false;
      if (initial._tag === "Stopping") {
        yield* runOrRetryStoppingTeardown();
        return true;
      }
      const slot = initial.slot;
      const entered = yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          const latest = readWireState();
          if (latest._tag !== "Open" || latest.slot !== slot) {
            return null;
          }
          const active = yield* Ref.get(host.activeTurn);
          if (active !== null && !active.finalized) {
            active.interrupted = true;
            yield* cancelTurnProbe(active);
          }
          yield* cancelSlotWatchdog(slot);
          const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
          const targetScope = host.getRuntimeScope();
          const targetRuntime = host.getRuntime();
          wireState = {
            _tag: "Stopping",
            slot,
            targetScope,
            targetRuntime,
            needsPostContainAbort: true,
            inFlight: closeDone,
          };
          host.clearOpenAgentRequests();
          yield* host.quarantineNativeTransport(slot.generation);
          yield* host.advanceCallbackGeneration;
          yield* host.continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.update(host.continuationGeneration, (value) => value + 1);
              yield* Ref.set(host.stoppedRunQuarantine, true);
              yield* Ref.set(host.continuationRequested, false);
            }),
          );
          yield* host.cancelPendingRuntimeRequests();
          return { closeDone, targetScope, targetRuntime };
        }),
      );
      if (entered === null) {
        if (readWireState()._tag === "Stopping") {
          yield* runOrRetryStoppingTeardown();
          return true;
        }
        return false;
      }

      // Off CB: closeRuntimeAndContain(); only finalize activeTurn & retire Idle after success.
      const containExit = yield* Effect.exit(
        closeRuntimeAndContain(entered.targetScope, entered.targetRuntime),
      );
      if (Exit.isFailure(containExit)) {
        const error = containmentError(Cause.squash(containExit.cause));
        yield* host.runtimeCallbackPermit.withPermit(
          Effect.gen(function* () {
            const latest = readWireState();
            if (latest._tag === "Stopping" && latest.slot === slot) {
              latest.inFlight = null;
            }
            yield* Deferred.fail(entered.closeDone, error).pipe(Effect.ignore);
          }),
        );
        return yield* error;
      }

      yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          yield* abortSlot(slot);
          yield* host.quarantineStoppedRun();
          const live = yield* Ref.get(host.activeTurn);
          if (live !== null && !live.finalized) {
            yield* host.finalizeTurn(live, "interrupted");
          } else {
            yield* host.publishProviderThreadState(slot.sessionId, {
              sessionScoped: true,
              clearPendingBackgroundTasks: true,
            });
          }
          yield* host.requireRuntimeRestart;
          const latest = readWireState();
          if (latest._tag === "Stopping" && latest.slot === slot) {
            wireState = { _tag: "Idle" };
          }
          yield* Deferred.succeed(entered.closeDone, undefined).pipe(Effect.ignore);
        }),
      );
      return true;
    }),

    abandonRefusedTurnStart: (sessionId) =>
      host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if (getOpenSlot(sessionId) !== undefined) return;
          yield* host.continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.set(host.stoppedRunQuarantine, true);
              yield* Ref.set(host.continuationRequested, false);
              yield* Ref.update(host.continuationGeneration, (value) => value + 1);
              yield* Ref.set(host.wakeBuffer, []);
              yield* host.resetWakeReports;
            }),
          );
          host.clearAgentRequests();
          yield* host.cancelPendingRuntimeRequests();
        }),
      ),

    handleRollback: Effect.fnUntraced(function* (sessionId) {
      if (sessionId !== null) {
        pendingWakeFailureBySessionId.delete(sessionId);
        host.clearPersistedPendingWakeFailureInCache(sessionId);
      }
      const initial = readWireState();
      if (initial._tag === "Stopping") {
        yield* runOrRetryStoppingTeardown().pipe(Effect.ignore);
        return;
      }
      if (initial._tag !== "Open") return;
      const slot = initial.slot;
      const entered = yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          const latest = readWireState();
          if (latest._tag !== "Open" || latest.slot !== slot) return null;
          const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
          const targetScope = host.getRuntimeScope();
          const targetRuntime = host.getRuntime();
          wireState = {
            _tag: "Stopping",
            slot,
            targetScope,
            targetRuntime,
            needsPostContainAbort: false,
            inFlight: closeDone,
          };
          yield* abortSlot(slot);
          host.clearOpenAgentRequests();
          yield* host.quarantineNativeTransport(slot.generation);
          yield* host.advanceCallbackGeneration;
          yield* host.requireRuntimeRestart;
          return { closeDone, targetScope, targetRuntime };
        }),
      );
      if (entered === null) return;
      yield* closeRuntimeAndContain(entered.targetScope, entered.targetRuntime).pipe(Effect.ignore);
      yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          const latest = readWireState();
          if (latest._tag === "Stopping" && latest.slot === slot) {
            wireState = { _tag: "Idle" };
          }
          yield* Deferred.succeed(entered.closeDone, undefined).pipe(Effect.ignore);
        }),
      );
    }),

    handleSessionFinalizer: Effect.fnUntraced(function* () {
      const initial = readWireState();
      if (initial._tag === "Idle") return false;
      const slot = initial.slot;
      const targetScope =
        initial._tag === "Stopping" ? initial.targetScope : host.getRuntimeScope();
      const targetRuntime = initial._tag === "Stopping" ? initial.targetRuntime : host.getRuntime();
      yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          yield* abortSlot(slot);
          wireState = { _tag: "Idle" };
        }),
      );
      yield* closeRuntimeAndContain(targetScope, targetRuntime).pipe(Effect.ignore);
      return true;
    }),
  };

  return {
    ...baseController,

    consumePendingWakeFailureForTurnStart: Effect.fnUntraced(
      function* (sessionId, persistedMetadata, isContinuationTurn) {
        const consumed = baseController.consumePendingWakeFailure(sessionId, persistedMetadata);
        if (consumed === null) return null;
        yield* host.continuationPermit.withPermit(
          Effect.gen(function* () {
            yield* Ref.update(host.continuationGeneration, (value) => value + 1);
            yield* Ref.set(host.continuationRequested, false);
            if (isContinuationTurn) {
              yield* Ref.set(host.wakeBuffer, []);
              yield* host.resetWakeReports;
            }
          }),
        );
        return {
          failure: consumed.failure,
          threadDisposition: consumed.threadDisposition,
          promptDropped: !isContinuationTurn,
        };
      },
    ),

    finalizeSyntheticEarlyFailure: Effect.fnUntraced(function* ({
      sessionId,
      turnInput,
      earlyFailure,
      providerSessionId,
      deriveProviderTurnId,
      resolveInitialMetadata,
      resolveContextUsage,
      publishStartedTurn,
    }) {
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${sessionId}:turn:${turnInput.providerTurnOrdinal}`;
      const providerTurnId = deriveProviderTurnId(nativeTurnId);
      const completed = yield* Deferred.make<void, never>();
      const promptWireSettled = yield* Deferred.make<void, never>();
      const promptDispatched = yield* Deferred.make<void, never>();
      const promptStarted = yield* Deferred.make<void, never>();
      const foregroundIdle = yield* Deferred.make<void>();
      const earlyContext = yield* Effect.sync(() => {
        const initialNativeMetadata = resolveInitialMetadata(
          sessionId,
          stripPendingWakeFailureMetadata(turnInput.providerThread.nativeMetadata),
        );
        const latestContextUsage = resolveContextUsage(
          sessionId,
          turnInput.providerThread.contextUsage,
        );
        const created = {
          input: turnInput,
          runtime: host.getRuntime(),
          providerTurnId,
          nativeThreadId: sessionId,
          nativeTurnId,
          startedAt,
          completed,
          itemOrdinals: new Map(),
          outgoingPrompt: undefined,
          appContextOffered: undefined,
          appContextCommittedSequence: new Map(),
          appContextSequence: 0,
          user: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
          assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
          reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
          closingAssistantSegments: [],
          contextUsage: latestContextUsage,
          nativeMetadata: initialNativeMetadata,
          tools: new Map(),
          claimedToolResults: new Map(),
          recoveredImageChars: 0,
          drainedToolResultKeys: new Set(),
          closedInputRecoveryKeys: new Set(),
          stoppedToolCallIds: new Set(),
          toolUpdatesSkipped: new Map(),
          toolStartedAt: new Map(),
          subagents: new Map(),
          subagentsBySessionId: new Map(),
          pendingSubagentNotifications: new Map(),
          unawaitedToolCallIds: new Set(),
          plans: new Map(),
          interrupted: false,
          interruptRequested: false,
          finalized: false,
          finalizedStatus: null,
          promptSettled: false,
          promptSettledStatus: null,
          workAccepted: false,
          promptWireSettled,
          promptDispatched,
          foregroundIdle,
          promptSequence: 0,
          outcomeResumed: false,
          promptSentAt: null,
          promptStarted,
          promptUsage: undefined,
          promptUsageCount: 0,
          backgroundFinalizeGeneration: 0,
          unsettledReplyVerifyGeneration: 0,
          unsettledReplyVerifyFiber: undefined,
          replyOpen: false,
          nativePromptId: undefined,
          lastProgressAt: 0,
          lastBackgroundProgressTokens: undefined,
          inactivityWatchdog: undefined,
          inactivityOutcomeCheck: undefined,
          turnOutcomeCheck: undefined,
          steerBoundary: undefined,
          pendingPromptSteers: [],
          completedPreSteerStep: null,
        } as unknown as Turn;
        publishStartedTurn(created, {
          ...turnInput.providerThread,
          providerSessionId,
          status: "active",
          contextUsage: latestContextUsage,
          nativeMetadata: initialNativeMetadata,
          updatedAt: startedAt,
        });
        return created;
      });
      yield* host.finalizeTurn(earlyContext, "failed", earlyFailure.failure, {
        threadDisposition: earlyFailure.threadDisposition,
        ...(earlyFailure.promptDropped ? { promptDropped: true } : {}),
      });
    }),

    tryShortCircuitResume: Effect.fnUntraced(
      function* (sessionId, providerThread, providerSessionId) {
        const pending = baseController.readPendingWakeFailure(
          sessionId,
          providerThread.nativeMetadata,
        );
        if (pending === null) return undefined;
        baseController.rememberPendingWakeFailure(sessionId, pending);
        const now = yield* DateTime.now;
        return {
          ...providerThread,
          providerSessionId,
          status: "idle" as const,
          updatedAt: now,
        };
      },
    ),

    prepareUserTurnStart: Effect.fnUntraced(function* ({ sessionId, runtime, isContinuationTurn }) {
      if (isContinuationTurn) {
        return {
          earlyFailure: null,
          userInputCountBeforePrompt: undefined,
          preSupersededIdx: undefined,
          inheritedBackgroundHold: false,
        };
      }
      const userInputCountBeforePrompt = yield* baseController.countUserInputsBeforePrompt(
        sessionId,
        runtime,
      );
      const fence = yield* baseController.prepareFenceBeforeUserPrompt({ sessionId, runtime });
      if (fence.kind === "failed") {
        return {
          earlyFailure: {
            failure: fence.failure,
            threadDisposition: fence.threadDisposition,
            promptDropped: true,
          },
          userInputCountBeforePrompt,
          preSupersededIdx: undefined,
          inheritedBackgroundHold: false,
        };
      }
      const inheritedBackgroundHold =
        isSupported() &&
        (fence.preSupersededIdx !== undefined || (yield* sessionAwaitsBackgroundWork(sessionId)));
      return {
        earlyFailure: null,
        userInputCountBeforePrompt,
        preSupersededIdx: fence.preSupersededIdx,
        inheritedBackgroundHold,
      };
    }),

    attachStartedTurn: Effect.fnUntraced(function* (turn, prepared, isContinuationTurn) {
      const attachedToOpenSlot =
        isContinuationTurn && baseController.getOpenSlot(turn.nativeThreadId) !== undefined;
      const hasRunningSubagent = [...host.subagentStatuses(turn)].some(
        (status) => status === "running" || status === "pending",
      );
      const inheritedBackgroundHold =
        !isContinuationTurn &&
        isSupported() &&
        (prepared.inheritedBackgroundHold || hasRunningSubagent);
      baseController.registerTurn(turn, {
        turnKind: isContinuationTurn ? "rwake" : "user",
        expectedUserInputs:
          prepared.userInputCountBeforePrompt === undefined
            ? undefined
            : prepared.userInputCountBeforePrompt + 1,
        preSupersededIdx: prepared.preSupersededIdx,
        inheritedBackgroundHold,
      });
      if (inheritedBackgroundHold && host.isCompactionTurn(turn)) {
        const state = turnStates.get(turn);
        if (state !== undefined) {
          const runtimeGeneration = yield* Ref.get(host.runtimeCallbackGeneration);
          state.dispatchProbeFiber = yield* Effect.gen(function* () {
            yield* Deferred.await(turn.promptDispatched);
            yield* host.runCallbackAtGeneration(
              runtimeGeneration,
              Effect.gen(function* () {
                state.dispatchProbeFiber = undefined;
                if (
                  turn.finalized ||
                  turn.interrupted ||
                  turn.interruptRequested ||
                  state.probeFiber !== undefined
                ) {
                  return;
                }
                yield* restartQuietProbe(turn);
              }),
            );
          }).pipe(Effect.forkIn(host.sessionScope));
        }
      }
      return attachedToOpenSlot;
    }),

    handleContinuationOnOpenSlot: Effect.fnUntraced(function* (turn, attachedToOpenSlot) {
      if (!attachedToOpenSlot || baseController.getOpenSlot(turn.nativeThreadId) === undefined) {
        return false;
      }
      yield* host.runtimeCallbackPermit.withPermit(host.reconcileOutlivingSubagents(turn));
      if (!turn.finalized && baseController.getOpenSlot(turn.nativeThreadId) !== undefined) {
        yield* host.runtimeCallbackPermit.withPermit(baseController.armQuietProbe(turn));
        return true;
      }
      return false;
    }),

    clearIdleRwakeReplyOpenIfNeeded: (turn, hasDeferredWork) => {
      if (
        baseController.isSupported() &&
        baseController.getOpenSlot(turn.nativeThreadId) === undefined &&
        !hasDeferredWork
      ) {
        turn.replyOpen = false;
      }
    },

    trackPromptSettlement: (turn, sequence) => {
      let handledReleased = false;
      let b1Outcome: AcpForegroundIdleOutcomeResult = { kind: "clean" };
      return {
        onSuccess: Effect.fnUntraced(function* (result, superseded) {
          const releasedSlot = baseController.getReleasedSlotForSequence(turn, sequence);
          if (releasedSlot !== undefined) {
            handledReleased = true;
            yield* baseController.handleReleasedPromptSettlement(
              releasedSlot,
              Exit.succeed(result),
            );
            return;
          }
          if (
            !turn.interrupted &&
            !turn.finalized &&
            !superseded() &&
            result.stopReason !== "cancelled" &&
            result.stopReason !== "error"
          ) {
            b1Outcome = yield* baseController.readB1OutcomeIfSuperseded(turn);
          }
        }),
        onCause: (cause) => {
          const releasedSlot = baseController.getReleasedSlotForSequence(turn, sequence);
          return releasedSlot === undefined
            ? Effect.failCause(cause)
            : baseController.handleReleasedPromptSettlement(releasedSlot, Exit.failCause(cause));
        },
        wasHandledReleased: () => handledReleased,
        mergeHiddenFailure: (outcome) =>
          outcome !== "completed" && outcome !== undefined
            ? outcome
            : b1Outcome.kind === "failed"
              ? {
                  failure: b1Outcome.failure,
                  threadDisposition: b1Outcome.threadDisposition,
                }
              : undefined,
      };
    },
  };
}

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

export function createAcpForegroundIdleAdapterController<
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
): AcpForegroundIdleController<Turn> {
  const isAwaitedTool = (tool: AcpToolCallState) => input.toolOutlivesPrompt?.(tool) === true;
  const isDaemonTool = (tool: AcpToolCallState) => input.toolDaemonOutlivesPrompt?.(tool) === true;
  return createAcpForegroundIdleController<Turn>({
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
              !isDaemonTool(tool) &&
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
        if (isDaemonTool(tool) || input.isSubagentTool(tool)) return false;
        const status = input.normalizeToolStatus(tool.status);
        return status === "pending" || status === "running" || status === "waiting";
      }),
    completeDetachedUnawaitedTools: Effect.fnUntraced(function* (sessionId) {
      const detached = yield* Ref.get(input.detachedUnawaitedTools);
      for (const [toolCallId, owner] of detached) {
        if (owner.nativeThreadId !== sessionId) continue;
        const tool = owner.tools.get(toolCallId);
        const status = tool === undefined ? undefined : input.normalizeToolStatus(tool.status);
        if (tool !== undefined && (status === "pending" || status === "running")) {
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
  });
}
