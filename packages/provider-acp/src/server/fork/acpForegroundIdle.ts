import * as Effect from "effect/Effect";

import {
  type AcpForegroundIdleAdapterCarryoverView,
  type AcpForegroundIdleAdapterControllerInput,
  type AcpForegroundIdleAdapterSubagentView,
  makeAcpForegroundIdleAdapterHost,
} from "./foregroundIdle/adapterBridge.ts";
import { makeOpenSlotWatchdog } from "./foregroundIdle/openSlotWatchdog.ts";
import { createPendingWakeFailureStore } from "./foregroundIdle/pendingWakeFailures.ts";
import { createPromptSettlementCoordinator } from "./foregroundIdle/promptSettlement.ts";
import { createTurnProbeCoordinator, createTurnProbeState } from "./foregroundIdle/turnProbing.ts";
import {
  type AcpForegroundIdleController,
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
  isForegroundIdleSupported,
  sessionAwaitsBackgroundWork,
} from "./foregroundIdle/types.ts";
import { createForegroundIdleWireMachine } from "./foregroundIdle/wireMachine.ts";

export { stripPendingWakeFailureMetadata } from "./foregroundIdle/pendingWakeFailures.ts";
export {
  type AcpForegroundIdleAdapterCarryoverView,
  type AcpForegroundIdleAdapterControllerInput,
  type AcpForegroundIdleAdapterSubagentView,
} from "./foregroundIdle/adapterBridge.ts";
export {
  type AcpForegroundIdleCompactionCheckpointResult,
  AcpForegroundIdleContainmentError,
  type AcpForegroundIdleController,
  type AcpForegroundIdleDiskProbeResult,
  type AcpForegroundIdleEarlyFailure,
  type AcpForegroundIdleEarlyReleaseFlavor,
  type AcpForegroundIdleHost,
  type AcpForegroundIdleOutcomeResult,
  type AcpForegroundIdlePreparedUserTurn,
  type AcpForegroundIdlePromptSettlementTracker,
  type AcpForegroundIdleSummary,
  type AcpForegroundIdleTurnView,
  type OpenPromptSlot,
} from "./foregroundIdle/types.ts";

/** Composes the ACP foreground-idle state machine, watchdog, probing, and settlement coordinators. */
function createAcpForegroundIdleController<Turn extends AcpForegroundIdleTurnView>(
  host: AcpForegroundIdleHost<Turn>,
): AcpForegroundIdleController<Turn> {
  const isSupported = () => isForegroundIdleSupported(host);
  const pendingWakeFailures = createPendingWakeFailureStore(host);
  const probeState = createTurnProbeState<Turn>();
  let clearCompactionWakeOffer = () => {};
  const wire = createForegroundIdleWireMachine({
    host,
    recordPendingWakeFailure: pendingWakeFailures.record,
    clearPendingWakeFailure: pendingWakeFailures.clear,
    cancelTurnProbe: probeState.cancelTurnProbe,
    clearCompactionWakeOffer: () => clearCompactionWakeOffer(),
  });
  const startWatchdog = makeOpenSlotWatchdog(host, wire);
  const probing = createTurnProbeCoordinator({ host, probeState, wire, startWatchdog });
  clearCompactionWakeOffer = probing.clearCompactionWakeOffer;
  const settlement = createPromptSettlementCoordinator({ host, wire, probing });

  return {
    isSupported,
    isWireOpenOrStopping: wire.isOpenOrStopping,
    getOpenSlot: wire.getOpenSlot,
    isOpenRwake: probing.isOpenRwake,
    inheritsHold: (turn, ignoreTool) =>
      isSupported()
        ? sessionAwaitsBackgroundWork(host, turn.nativeThreadId, ignoreTool)
        : Effect.succeed(false),
    overlayProviderThread: (sessionId, providerThread) =>
      pendingWakeFailures.overlayProviderThread(
        sessionId,
        providerThread,
        wire.getOpenSlot(sessionId),
      ),
    consumePendingWakeFailureForTurnStart: pendingWakeFailures.consumeForTurnStart,
    finalizeSyntheticEarlyFailure: pendingWakeFailures.finalizeSyntheticEarlyFailure,
    tryShortCircuitResume: pendingWakeFailures.tryShortCircuitResume,
    awaitStoppingTeardown: wire.awaitOrRetryStopping,
    countUserInputsBeforePrompt: settlement.countUserInputsBeforePrompt,
    prepareUserTurnStart: settlement.prepareUserTurnStart,
    attachStartedTurn: probing.attachStartedTurn,
    onSteerCommitted: probing.onSteerCommitted,
    beforeSessionUpdate: probing.beforeSessionUpdate,
    releaseCompactionBeforeWakeRequest: probing.releaseCompactionBeforeWakeRequest,
    onSessionUpdate: probing.onSessionUpdate,
    onRequestHoldExit: probing.onRequestHoldExit,
    handleContinuationOnOpenSlot: probing.handleContinuationOnOpenSlot,
    clearIdleRwakeReplyOpenIfNeeded: probing.clearIdleRwakeReplyOpenIfNeeded,
    cancelTurnProbe: probeState.cancelTurnProbe,
    trackPromptSettlement: settlement.trackPromptSettlement,
    handleHardStopIfOpenOrStopping: wire.hardStopIfOpenOrStopping,
    abandonRefusedTurnStart: wire.abandonRefusedTurnStart,
    beginRuntimeTeardown: wire.beginRuntimeTeardown,
    handleRollback: wire.handleRollback,
    handleSessionFinalizer: wire.handleSessionFinalizer,
  };
}

/** Creates an ACP foreground-idle controller bound directly to adapter session refs. */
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
  return createAcpForegroundIdleController(makeAcpForegroundIdleAdapterHost(input));
}
