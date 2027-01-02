import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";

import { createCompactionWakeHandoff } from "./compactionWake.ts";
import {
  type AcpForegroundIdleHost,
  type AcpForegroundIdleOutcomeResult,
  type AcpForegroundIdlePreparedUserTurn,
  type AcpForegroundIdleTurnView,
  type OpenPromptSlot,
  interruptFiberDetached,
  isForegroundIdleSupported,
} from "./types.ts";
import type { ForegroundIdleWireMachine } from "./wireMachine.ts";

const INITIAL_QUIET_PROBE_DELAY: Duration.Input = "300 millis";
const REPEAT_QUIET_PROBE_DELAY: Duration.Input = "1000 millis";
const MAX_CONSECUTIVE_STRUCTURAL_ERRORS = 5;
const MAX_COMPACTION_WAKE_CHECKPOINT_READS = 5;

const TURN_WIRE_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "usage_update",
  "tool_call",
  "tool_call_update",
]);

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

/** Allocates per-turn probe tracking independently of wire-state transitions. */
export function createTurnProbeState<Turn extends AcpForegroundIdleTurnView>() {
  const turnStates = new WeakMap<Turn, TurnForegroundIdleState>();
  const cancelTurnProbe = (turn: Turn): Effect.Effect<void> => {
    const state = turnStates.get(turn);
    if (state === undefined) return Effect.void;
    state.probeGeneration += 1;
    const probe = state.probeFiber;
    state.probeFiber = undefined;
    const dispatchProbe = state.dispatchProbeFiber;
    state.dispatchProbeFiber = undefined;
    return interruptFiberDetached(probe).pipe(
      Effect.andThen(interruptFiberDetached(dispatchProbe)),
    );
  };
  return { turnStates, cancelTurnProbe };
}

/** Coordinates quiet disk-sandwich probing, early release eligibility, and steer/activity updates. */
export function createTurnProbeCoordinator<Turn extends AcpForegroundIdleTurnView>(input: {
  readonly host: AcpForegroundIdleHost<Turn>;
  readonly probeState: ReturnType<typeof createTurnProbeState<Turn>>;
  readonly wire: ForegroundIdleWireMachine<Turn>;
  readonly startWatchdog: (slot: OpenPromptSlot) => Effect.Effect<Fiber.Fiber<void, never>>;
}) {
  const { host, probeState, wire, startWatchdog } = input;
  const { turnStates, cancelTurnProbe } = probeState;
  const isSupported = () => isForegroundIdleSupported(host);

  const markRunningAwaitedToolsUnawaited = (turn: Turn): void => {
    for (const tool of turn.tools.values()) {
      if (
        !host.isDaemonTool(turn, tool) &&
        !host.isSubagentTool(tool) &&
        host.isAwaitedTool(tool) &&
        host.normalizeToolStatus(tool.status) === "running"
      ) {
        turn.unawaitedToolCallIds.add(tool.toolCallId);
      }
    }
  };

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
      if (host.isDaemonTool(turn, tool) || host.isSubagentTool(tool)) continue;
      const status = host.normalizeToolStatus(tool.status);
      if (status !== "pending" && status !== "running" && status !== "waiting") continue;
      if (host.isAwaitedTool(tool) && status === "running") {
        runningAwaitedInTurn = true;
        continue;
      }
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
      if (wire.isOpenOrStopping()) return false;
      if (!(yield* Deferred.isDone(turn.promptDispatched))) return false;
      if (yield* Deferred.isDone(turn.promptWireSettled)) return false;
      return state.expectedUserInputs !== undefined;
    }
    return wire.getOpenSlot(turn.nativeThreadId) !== undefined;
  });

  const releaseUserTurnIntoOpenSlot = Effect.fnUntraced(function* (
    turn: Turn,
    state: TurnForegroundIdleState,
    runtimeGeneration: number,
    idleIdx: number,
  ) {
    markRunningAwaitedToolsUnawaited(turn);
    const slot = yield* wire.openSlot({
      sessionId: turn.nativeThreadId,
      generation: runtimeGeneration,
      idleIdx,
      startWatchdog,
    });
    state.releasedSlotBySequence.set(turn.promptSequence, slot);
    yield* Deferred.succeed(turn.foregroundIdle, undefined).pipe(Effect.ignore);
    yield* host.finalizeTurn(turn, "completed", undefined, { foregroundIdleRelease: true });
  });

  const compactionWake = createCompactionWakeHandoff({
    host,
    getTurnState: (turn) => turnStates.get(turn),
    isWireOpenOrStopping: wire.isOpenOrStopping,
    cancelTurnProbe,
    releaseTurnIntoOpenSlot: releaseUserTurnIntoOpenSlot,
  });

  const restartQuietProbe = Effect.fnUntraced(function* (turn: Turn) {
    if (!isSupported()) return;
    const state = turnStates.get(turn);
    if (state === undefined) return;
    const previous = state.probeFiber;
    state.probeFiber = undefined;
    yield* interruptFiberDetached(previous);
    if (turn.finalized || turn.interrupted || turn.interruptRequested) return;
    const probeGeneration = ++state.probeGeneration;
    const seq0 = state.wireSeq;
    const runtimeGeneration = yield* Ref.get(host.runtimeCallbackGeneration);

    const isStillFreshAndEligible = () =>
      state.probeGeneration !== probeGeneration || state.wireSeq !== seq0
        ? Effect.succeed(false)
        : isTurnEligibleForEarlyRelease(turn, state);

    const fiber = yield* Effect.gen(function* () {
      yield* Effect.sleep(INITIAL_QUIET_PROBE_DELAY);
      let structuralErrors = 0;
      while (true) {
        const preCheck = yield* host.runCallbackAtGeneration(
          runtimeGeneration,
          Effect.gen(function* () {
            if (!(yield* isStillFreshAndEligible())) return null;
            return {
              sessionId: turn.nativeThreadId,
              turnKind: state.turnKind,
              compaction: host.isCompactionTurn(turn),
              expectedUserInputs: state.expectedUserInputs,
              slotIdleIdx: wire.getActiveOpenSlot()?.idleIdx,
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

        yield* host.runCallbackAtGeneration(
          runtimeGeneration,
          Effect.gen(function* () {
            if (!(yield* isStillFreshAndEligible())) return;
            state.probeFiber = undefined;
            if (diskResult.kind === "b1_failed") {
              yield* host.requireRuntimeRestart;
              yield* host.terminalizeOpenForegroundTools(turn, "failed");
              yield* host.finalizeTurn(turn, "failed", diskResult.failure, {
                threadDisposition: diskResult.threadDisposition,
              });
              return;
            }
            if (state.turnKind === "user") {
              yield* releaseUserTurnIntoOpenSlot(
                turn,
                state,
                runtimeGeneration,
                diskResult.idleIdx,
              );
              return;
            }
            markRunningAwaitedToolsUnawaited(turn);
            yield* wire.updateOpenSlotIdleIdx(diskResult.idleIdx);
            yield* host.finalizeTurn(turn, "completed", undefined, { foregroundIdleRelease: true });
          }),
        );
        return;
      }
    }).pipe(Effect.forkIn(host.sessionScope));

    state.probeFiber = fiber;
  });

  const bumpActiveTurnActivity = Effect.fnUntraced(function* (sessionId?: string) {
    yield* wire.recordWireActivity(sessionId);
    const active = yield* Ref.get(host.activeTurn);
    if (
      active === null ||
      active.finalized ||
      active.interrupted ||
      (sessionId !== undefined && active.nativeThreadId !== sessionId)
    ) {
      return;
    }
    const state = turnStates.get(active);
    if (state === undefined) return;
    state.wireSeq += 1;
    yield* restartQuietProbe(active);
  });

  return {
    clearCompactionWakeOffer: compactionWake.clearOffer,
    beforeSessionUpdate: compactionWake.beforeSessionUpdate,
    releaseCompactionBeforeWakeRequest: compactionWake.releaseBeforeWakeRequest,

    isOpenRwake: (turn: Turn | null): boolean =>
      turn !== null &&
      turnStates.get(turn)?.turnKind === "rwake" &&
      wire.getOpenSlot(turn.nativeThreadId) !== undefined,

    getReleasedSlotForSequence: (turn: Turn, sequence: number): OpenPromptSlot | undefined =>
      turnStates.get(turn)?.releasedSlotBySequence.get(sequence),

    readB1OutcomeIfSuperseded: (turn: Turn): Effect.Effect<AcpForegroundIdleOutcomeResult> => {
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

    attachStartedTurn: Effect.fnUntraced(function* (
      turn: Turn,
      prepared: AcpForegroundIdlePreparedUserTurn,
      isContinuationTurn: boolean,
    ) {
      const attachedToOpenSlot =
        isContinuationTurn && wire.getOpenSlot(turn.nativeThreadId) !== undefined;
      const hasRunningSubagent = [...host.subagentStatuses(turn)].some(
        (status) => status === "running" || status === "pending",
      );
      const inheritedBackgroundHold =
        !isContinuationTurn &&
        isSupported() &&
        (prepared.inheritedBackgroundHold || hasRunningSubagent);
      const state: TurnForegroundIdleState = {
        turnKind: isContinuationTurn ? "rwake" : "user",
        expectedUserInputs:
          prepared.userInputCountBeforePrompt === undefined
            ? undefined
            : prepared.userInputCountBeforePrompt + 1,
        preSupersededIdx: prepared.preSupersededIdx,
        inheritedBackgroundHold,
        steered: false,
        compactionWakeReadsLeft: MAX_COMPACTION_WAKE_CHECKPOINT_READS,
        wireSeq: 0,
        probeGeneration: 0,
        probeFiber: undefined,
        dispatchProbeFiber: undefined,
        releasedSlotBySequence: new Map(),
      };
      turnStates.set(turn, state);
      if (inheritedBackgroundHold && host.isCompactionTurn(turn)) {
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
      return attachedToOpenSlot;
    }),

    onSteerCommitted: Effect.fnUntraced(function* (
      turn: Turn,
      userInputCountBeforeSteer: number | undefined,
    ) {
      const state = turnStates.get(turn);
      if (state === undefined) return;
      state.steered = true;
      state.compactionWakeReadsLeft = 0;
      const openSlot = wire.getOpenSlot(turn.nativeThreadId);
      if (openSlot !== undefined) {
        yield* wire.supersedeOpenSlot(openSlot);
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

    onSessionUpdate: Effect.fnUntraced(function* (
      notification: EffectAcpSchema.SessionNotification,
    ) {
      yield* compactionWake.flushContinuationOffer(notification.sessionId);
      if (!isSupported()) return;
      if (!TURN_WIRE_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)) return;
      yield* bumpActiveTurnActivity(notification.sessionId);
    }),

    onRequestHoldExit: Effect.fnUntraced(function* () {
      if (!isSupported()) return;
      yield* bumpActiveTurnActivity();
    }),

    handleContinuationOnOpenSlot: Effect.fnUntraced(function* (
      turn: Turn,
      attachedToOpenSlot: boolean,
    ) {
      if (!attachedToOpenSlot || wire.getOpenSlot(turn.nativeThreadId) === undefined) return false;
      yield* host.runtimeCallbackPermit.withPermit(host.reconcileOutlivingSubagents(turn));
      if (!turn.finalized && wire.getOpenSlot(turn.nativeThreadId) !== undefined) {
        yield* host.runtimeCallbackPermit.withPermit(restartQuietProbe(turn));
        return true;
      }
      return false;
    }),

    clearIdleRwakeReplyOpenIfNeeded: (turn: Turn, hasDeferredWork: boolean) => {
      if (
        isSupported() &&
        wire.getOpenSlot(turn.nativeThreadId) === undefined &&
        !hasDeferredWork
      ) {
        turn.replyOpen = false;
      }
    },
  };
}

export type TurnProbeCoordinator<Turn extends AcpForegroundIdleTurnView> = ReturnType<
  typeof createTurnProbeCoordinator<Turn>
>;
