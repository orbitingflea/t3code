import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
  isForegroundIdleSupported,
} from "./types.ts";

export interface CompactionTurnView {
  readonly turnKind: "user" | "rwake";
  readonly expectedUserInputs: number | undefined;
  readonly preSupersededIdx: number | undefined;
  readonly inheritedBackgroundHold: boolean;
  readonly steered: boolean;
  compactionWakeReadsLeft: number;
}

/** Handles early release of inherited-hold /compact turns when background wake frames arrive. */
export function createCompactionWakeHandoff<
  Turn extends AcpForegroundIdleTurnView,
  TurnState extends CompactionTurnView,
>(input: {
  readonly host: AcpForegroundIdleHost<Turn>;
  readonly getTurnState: (turn: Turn) => TurnState | undefined;
  readonly isWireOpenOrStopping: () => boolean;
  readonly cancelTurnProbe: (turn: Turn) => Effect.Effect<void>;
  readonly releaseTurnIntoOpenSlot: (
    turn: Turn,
    state: TurnState,
    runtimeGeneration: number,
    idleIdx: number,
  ) => Effect.Effect<void>;
}) {
  const { host, getTurnState, isWireOpenOrStopping, cancelTurnProbe, releaseTurnIntoOpenSlot } =
    input;
  let pendingOfferSessionId: string | null = null;
  const isSupported = () => isForegroundIdleSupported(host);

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
    const state = getTurnState(turn);
    if (
      state === undefined ||
      state.turnKind !== "user" ||
      !state.inheritedBackgroundHold ||
      state.steered
    ) {
      return undefined;
    }
    if (isWireOpenOrStopping()) return undefined;
    if (turn.promptSequence <= 0) return undefined;
    if (yield* Deferred.isDone(turn.promptWireSettled)) return undefined;
    return state;
  });

  const isWakeNotification = Effect.fnUntraced(function* (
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
        return !(yield* host.hasDetachedTool(notification.sessionId, update.toolCallId));
      }
      default:
        return false;
    }
  });

  const tryReleaseOnWake = Effect.fnUntraced(function* (
    active: Turn,
    state: TurnState,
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
    yield* releaseTurnIntoOpenSlot(active, state, runtimeGeneration, checkpoint.checkpointIdx);
    return true;
  });

  return {
    clearOffer: () => {
      pendingOfferSessionId = null;
    },

    beforeSessionUpdate: Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
    ) {
      pendingOfferSessionId = null;
      const active = yield* Ref.get(host.activeTurn);
      const state = yield* isCompactionAwaitingInheritedHold(active, notification.sessionId);
      if (state === undefined || active === null) return;
      if (!(yield* isWakeNotification(active, notification))) return;
      if (yield* tryReleaseOnWake(active, state, notification.sessionId)) {
        pendingOfferSessionId = notification.sessionId;
      }
    }),

    releaseBeforeWakeRequest: Effect.fnUntraced(function* () {
      const active = yield* Ref.get(host.activeTurn);
      const state = yield* isCompactionAwaitingInheritedHold(active);
      if (state === undefined || active === null) return;
      yield* tryReleaseOnWake(active, state, active.nativeThreadId);
    }),

    flushContinuationOffer: Effect.fnUntraced(function* (sessionId: string) {
      const offerSessionId = pendingOfferSessionId;
      pendingOfferSessionId = null;
      if (
        offerSessionId === sessionId &&
        (yield* Ref.get(host.activeTurn)) === null &&
        !(yield* Ref.get(host.stoppedRunQuarantine)) &&
        !(yield* Ref.get(host.continuationRequested))
      ) {
        yield* host.offerContinuationRun(sessionId);
      }
    }),
  };
}
