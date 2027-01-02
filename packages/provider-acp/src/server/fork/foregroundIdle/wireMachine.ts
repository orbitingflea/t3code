import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import type * as AcpSessionRuntime from "../../AcpSessionRuntime.ts";
import {
  type AcpForegroundIdleContainmentError,
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
  type OpenPromptSlot,
  interruptFiberDetached,
  toContainmentError,
  updateContinuationState,
} from "./types.ts";

export type OpenSlotSettlementOutcome =
  | { readonly kind: "clean" }
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
    };

export interface StoppingWireState {
  readonly _tag: "Stopping";
  readonly slot: OpenPromptSlot;
  readonly targetScope: Scope.Closeable | undefined;
  readonly targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly needsPostContainAbort: boolean;
  inFlight: Deferred.Deferred<void, AcpForegroundIdleContainmentError> | null;
}

type ForegroundIdleWireState =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Open"; readonly slot: OpenPromptSlot }
  | StoppingWireState;

/** Single-owner Idle/Open/Stopping state machine and unified runtime containment runner. */
export function createForegroundIdleWireMachine<Turn extends AcpForegroundIdleTurnView>(input: {
  readonly host: AcpForegroundIdleHost<Turn>;
  readonly recordPendingWakeFailure: (
    sessionId: string,
    failure: OrchestrationV2ProviderFailure,
    threadDisposition: "reusable" | "broken",
  ) => void;
  readonly clearPendingWakeFailure: (sessionId: string) => void;
  readonly cancelTurnProbe: (turn: Turn) => Effect.Effect<void>;
  readonly clearCompactionWakeOffer: () => void;
}) {
  const {
    host,
    recordPendingWakeFailure,
    clearPendingWakeFailure,
    cancelTurnProbe,
    clearCompactionWakeOffer,
  } = input;
  let wireState: ForegroundIdleWireState = { _tag: "Idle" };
  const readWireState = (): ForegroundIdleWireState => wireState;

  const isOpenSlotActive = (slot: OpenPromptSlot): boolean =>
    wireState._tag === "Open" && wireState.slot === slot && !slot.superseded;

  const getActiveOpenSlot = (): OpenPromptSlot | undefined =>
    wireState._tag === "Open" && !wireState.slot.superseded ? wireState.slot : undefined;

  const getOpenSlot = (sessionId: string): OpenPromptSlot | undefined => {
    const slot = getActiveOpenSlot();
    return slot !== undefined && slot.sessionId === sessionId ? slot : undefined;
  };

  const liveActiveTurn = (sessionId?: string) =>
    Ref.get(host.activeTurn).pipe(
      Effect.map((active) =>
        active !== null &&
        !active.finalized &&
        (sessionId === undefined || active.nativeThreadId === sessionId)
          ? active
          : null,
      ),
    );

  const cancelSlotWatchdog = (slot: OpenPromptSlot): Effect.Effect<void> => {
    const watchdog = slot.watchdog;
    slot.watchdog = undefined;
    return interruptFiberDetached(watchdog);
  };

  const enterStopping = (options: {
    readonly slot: OpenPromptSlot;
    readonly targetScope: Scope.Closeable | undefined;
    readonly targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"];
    readonly needsPostContainAbort: boolean;
    readonly inFlight: Deferred.Deferred<void, AcpForegroundIdleContainmentError> | null;
  }): StoppingWireState => {
    const stopping: StoppingWireState = { _tag: "Stopping", ...options };
    wireState = stopping;
    return stopping;
  };

  const closeRuntimeAndContain = Effect.fn("AcpForegroundIdle.closeRuntimeAndContain")(function* (
    targetScope: Scope.Closeable | undefined,
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ): Effect.fn.Return<void, AcpForegroundIdleContainmentError> {
    if (targetScope !== undefined) {
      yield* Scope.close(targetScope, Exit.void).pipe(Effect.ignore);
    }
    if (targetRuntime.containAfterClose !== undefined) {
      yield* targetRuntime.containAfterClose.pipe(Effect.mapError(toContainmentError));
    }
  });

  const quarantineTransportForStopping = Effect.fnUntraced(function* (generation: number) {
    host.clearOpenAgentRequests();
    yield* host.quarantineNativeTransport(generation);
    yield* host.advanceCallbackGeneration;
  });

  const completeSlot = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    yield* cancelSlotWatchdog(slot);
    yield* host.completeDetachedUnawaitedTools(slot.sessionId);
    const active = yield* liveActiveTurn(slot.sessionId);
    if (active !== null) {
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
    yield* host.publishProviderThreadState(slot.sessionId, { clearPendingBackgroundTasks: true });
  });

  const abortSlot = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    clearCompactionWakeOffer();
    yield* cancelSlotWatchdog(slot);
    yield* host.cancelPendingRuntimeRequests();
    yield* host.failReleasedTools();
    yield* host.terminalizeCarryoverAndIdleSubagents();
    yield* updateContinuationState(host, { clearWakeBuffer: true });
  });

  const failOpenSlot = Effect.fnUntraced(function* (
    slot: OpenPromptSlot,
    failure: OrchestrationV2ProviderFailure,
    threadDisposition: "reusable" | "broken",
  ) {
    if (wireState._tag !== "Stopping") wireState = { _tag: "Idle" };
    yield* host.requireRuntimeRestart;
    yield* abortSlot(slot);
    const active = yield* liveActiveTurn(slot.sessionId);
    if (active !== null) {
      yield* cancelTurnProbe(active);
      yield* host.terminalizeOpenForegroundTools(active, "failed");
      yield* host.finalizeTurn(active, "failed", failure, { threadDisposition });
      return;
    }
    recordPendingWakeFailure(slot.sessionId, failure, threadDisposition);
    yield* host.publishProviderThreadState(slot.sessionId, {
      status: "idle",
      clearPendingBackgroundTasks: true,
    });
    if (!(yield* Ref.get(host.continuationRequested))) {
      yield* host.offerContinuationRun(slot.sessionId);
    }
  });

  const finishPostContainAbort = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    yield* abortSlot(slot);
    yield* host.quarantineStoppedRun();
    const live = yield* liveActiveTurn();
    if (live !== null) {
      yield* cancelTurnProbe(live);
      yield* host.finalizeTurn(live, "interrupted");
    } else {
      yield* host.publishProviderThreadState(slot.sessionId, { clearPendingBackgroundTasks: true });
    }
    yield* host.requireRuntimeRestart;
  });

  const driveContainment = Effect.fnUntraced(function* (
    stopping: StoppingWireState,
    existingCloseDone?: Deferred.Deferred<void, AcpForegroundIdleContainmentError>,
    options?: { readonly ignoreContainmentError?: boolean },
  ): Effect.fn.Return<void, AcpForegroundIdleContainmentError> {
    let closeDone = existingCloseDone;
    if (closeDone === undefined) {
      if (stopping.inFlight !== null) {
        yield* Deferred.await(stopping.inFlight);
        return;
      }
      closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
      stopping.inFlight = closeDone;
    }

    const containExit = yield* Effect.exit(
      closeRuntimeAndContain(stopping.targetScope, stopping.targetRuntime),
    );
    if (Exit.isFailure(containExit) && options?.ignoreContainmentError !== true) {
      const error = toContainmentError(Cause.squash(containExit.cause));
      yield* host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if (wireState._tag === "Stopping" && wireState.slot === stopping.slot) {
            wireState.inFlight = null;
          }
          yield* Deferred.fail(closeDone, error).pipe(Effect.ignore);
        }),
      );
      return yield* error;
    }

    yield* host.runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        if (wireState._tag !== "Stopping" || wireState.slot !== stopping.slot) {
          yield* Deferred.succeed(closeDone, undefined).pipe(Effect.ignore);
          return;
        }
        if (stopping.needsPostContainAbort) {
          yield* finishPostContainAbort(stopping.slot);
        }
        wireState = { _tag: "Idle" };
        yield* Deferred.succeed(closeDone, undefined).pipe(Effect.ignore);
      }),
    );
  });

  const transitionOpenToStopping = Effect.fnUntraced(function* (
    slot: OpenPromptSlot,
    options: {
      readonly needsPostContainAbort: boolean;
      readonly beforeEnter?: Effect.Effect<void>;
      readonly afterEnter: Effect.Effect<void>;
    },
  ) {
    return yield* host.runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        const latest = readWireState();
        if (latest._tag !== "Open" || latest.slot !== slot) return null;
        if (options.beforeEnter !== undefined) yield* options.beforeEnter;
        const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
        const stopping = enterStopping({
          slot,
          targetScope: host.getRuntimeScope(),
          targetRuntime: host.getRuntime(),
          needsPostContainAbort: options.needsPostContainAbort,
          inFlight: closeDone,
        });
        yield* options.afterEnter;
        return { stopping, closeDone };
      }),
    );
  });

  const awaitOrRetryStopping = Effect.fnUntraced(function* (): Effect.fn.Return<
    void,
    AcpForegroundIdleContainmentError
  > {
    const current = readWireState();
    if (current._tag !== "Stopping") return;
    yield* driveContainment(current);
  });

  return {
    isOpenOrStopping: () => wireState._tag !== "Idle",
    isOpenSlotActive,
    getOpenSlot,
    getActiveOpenSlot,

    openSlot: Effect.fnUntraced(function* ({
      sessionId,
      generation,
      idleIdx,
      startWatchdog,
    }: {
      readonly sessionId: string;
      readonly generation: number;
      readonly idleIdx: number;
      readonly startWatchdog: (slot: OpenPromptSlot) => Effect.Effect<Fiber.Fiber<void, never>>;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const slotId = yield* host.allocateSlotId;
      const slot: OpenPromptSlot = {
        id: slotId,
        sessionId,
        generation,
        idleIdx,
        superseded: false,
        wireSeq: 0,
        lastActivityAt: now,
        watchdog: undefined,
      };
      wireState = { _tag: "Open", slot };
      slot.watchdog = yield* startWatchdog(slot);
      return slot;
    }),

    supersedeOpenSlot: Effect.fnUntraced(function* (slot: OpenPromptSlot) {
      slot.superseded = true;
      yield* cancelSlotWatchdog(slot);
      wireState = { _tag: "Idle" };
    }),

    failOpenSlotForFence: Effect.fnUntraced(function* (slot: OpenPromptSlot, sessionId: string) {
      wireState = { _tag: "Idle" };
      yield* host.requireRuntimeRestart;
      yield* abortSlot(slot);
      clearPendingWakeFailure(sessionId);
    }),

    settleOpenSlot: Effect.fnUntraced(function* (
      slot: OpenPromptSlot,
      outcome: OpenSlotSettlementOutcome,
    ) {
      if (!isOpenSlotActive(slot)) return;
      if (outcome.kind === "failed") {
        yield* failOpenSlot(slot, outcome.failure, outcome.threadDisposition);
        return;
      }
      if (outcome.kind === "cancelled") {
        wireState = { _tag: "Idle" };
        yield* abortSlot(slot);
        const active = yield* liveActiveTurn(slot.sessionId);
        if (active !== null) {
          yield* cancelTurnProbe(active);
          yield* host.terminalizeOpenRunOwnedItems(active, { terminalizeSubagents: true });
          yield* host.finalizeTurn(active, "cancelled");
        } else {
          yield* host.publishProviderThreadState(slot.sessionId, {
            clearPendingBackgroundTasks: true,
          });
        }
        return;
      }
      wireState = { _tag: "Idle" };
      yield* completeSlot(slot);
    }),

    recordWireActivity: Effect.fnUntraced(function* (sessionId?: string) {
      const slot = sessionId === undefined ? getActiveOpenSlot() : getOpenSlot(sessionId);
      if (slot === undefined) return;
      slot.wireSeq += 1;
      slot.lastActivityAt = yield* Clock.currentTimeMillis;
    }),

    updateOpenSlotIdleIdx: Effect.fnUntraced(function* (idleIdx: number) {
      const slot = getActiveOpenSlot();
      if (slot === undefined) return;
      slot.idleIdx = idleIdx;
      slot.lastActivityAt = yield* Clock.currentTimeMillis;
    }),

    enterStoppingFromWatchdog: Effect.fnUntraced(function* ({
      slot,
      cleanAndFullyIdle,
      failure,
      threadDisposition,
    }: {
      readonly slot: OpenPromptSlot;
      readonly cleanAndFullyIdle: boolean;
      readonly failure?: OrchestrationV2ProviderFailure;
      readonly threadDisposition?: "reusable" | "broken";
    }) {
      const closeDone = yield* Deferred.make<void, AcpForegroundIdleContainmentError>();
      slot.watchdog = undefined;
      const stopping = enterStopping({
        slot,
        targetScope: host.getRuntimeScope(),
        targetRuntime: host.getRuntime(),
        needsPostContainAbort: false,
        inFlight: closeDone,
      });
      yield* quarantineTransportForStopping(slot.generation);

      if (cleanAndFullyIdle) {
        yield* host.requireRuntimeRestart;
        yield* completeSlot(slot);
        if ((yield* liveActiveTurn()) === null) {
          yield* updateContinuationState(host, {
            bumpGeneration: true,
            clearRequest: true,
            clearWakeBuffer: true,
          });
        }
      } else {
        yield* failOpenSlot(slot, failure!, threadDisposition ?? "reusable");
      }
      return { stopping, closeDone };
    }),

    driveContainment,
    awaitOrRetryStopping,

    hardStopIfOpenOrStopping: Effect.fnUntraced(function* () {
      const initial = readWireState();
      if (initial._tag === "Idle") return false;
      if (initial._tag === "Stopping") {
        yield* awaitOrRetryStopping();
        return true;
      }
      const slot = initial.slot;
      const entered = yield* transitionOpenToStopping(slot, {
        needsPostContainAbort: true,
        beforeEnter: Effect.gen(function* () {
          const active = yield* liveActiveTurn();
          if (active !== null) {
            active.interrupted = true;
            yield* cancelTurnProbe(active);
          }
          yield* cancelSlotWatchdog(slot);
        }),
        afterEnter: Effect.gen(function* () {
          yield* quarantineTransportForStopping(slot.generation);
          yield* updateContinuationState(host, {
            bumpGeneration: true,
            quarantine: true,
            clearRequest: true,
          });
          yield* host.cancelPendingRuntimeRequests();
        }),
      });
      if (entered === null) {
        if (readWireState()._tag === "Stopping") {
          yield* awaitOrRetryStopping();
          return true;
        }
        return false;
      }
      yield* driveContainment(entered.stopping, entered.closeDone);
      return true;
    }),

    abandonRefusedTurnStart: (sessionId: string) =>
      host.runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if (getOpenSlot(sessionId) !== undefined) return;
          yield* updateContinuationState(host, {
            quarantine: true,
            clearRequest: true,
            bumpGeneration: true,
            clearWakeBuffer: true,
          });
          host.clearAgentRequests();
          yield* host.cancelPendingRuntimeRequests();
        }),
      ),

    beginRuntimeTeardown: Effect.fnUntraced(function* (
      scope: Scope.Closeable | undefined,
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    ) {
      clearCompactionWakeOffer();
      const current = readWireState();
      if (current._tag === "Idle") return { handledScope: false, needsFinish: false };
      if (current._tag === "Open") {
        const slot = current.slot;
        slot.superseded = true;
        yield* cancelSlotWatchdog(slot);
        enterStopping({
          slot,
          targetScope: scope,
          targetRuntime: runtime,
          needsPostContainAbort: false,
          inFlight: null,
        });
        return { handledScope: true, needsFinish: true };
      }
      return { handledScope: scope === current.targetScope, needsFinish: true };
    }),

    handleRollback: Effect.fnUntraced(function* (sessionId: string | null) {
      if (sessionId !== null) clearPendingWakeFailure(sessionId);
      const initial = readWireState();
      if (initial._tag === "Stopping") {
        yield* awaitOrRetryStopping().pipe(Effect.ignore);
        return;
      }
      if (initial._tag !== "Open") return;
      const slot = initial.slot;
      const entered = yield* transitionOpenToStopping(slot, {
        needsPostContainAbort: false,
        afterEnter: Effect.gen(function* () {
          yield* abortSlot(slot);
          yield* quarantineTransportForStopping(slot.generation);
          yield* host.requireRuntimeRestart;
        }),
      });
      if (entered === null) {
        if (readWireState()._tag === "Stopping") {
          yield* awaitOrRetryStopping().pipe(Effect.ignore);
        }
        return;
      }
      yield* driveContainment(entered.stopping, entered.closeDone, {
        ignoreContainmentError: true,
      }).pipe(Effect.ignore);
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
}

export type ForegroundIdleWireMachine<Turn extends AcpForegroundIdleTurnView> = ReturnType<
  typeof createForegroundIdleWireMachine<Turn>
>;
