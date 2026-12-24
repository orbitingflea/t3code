import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  PositiveInt,
  type ProviderSessionId,
  type ProviderTurnId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  findLaunchHookNoAvailableAccountError,
  launchHookNoAvailableAccountFailure,
  mapDriverToLaunchHookProvider,
  type LaunchHookError,
  type LaunchHookPreparedSession,
} from "./launchHook.ts";
import type { LaunchHookCoordinator, LaunchHookRestartRequiredEvent } from "./launchHookWatch.ts";

export const MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN = 3;
const LAUNCH_HOOK_ROLLOVER_SAFEPOINT_POLL_MS = 1_000;
const LAUNCH_HOOK_ROLLOVER_INTERRUPT_TIMEOUT_MS = 10_000;

const NON_BLOCKING_TURN_ITEM_TYPES = new Set<string>([
  "assistant_message",
  "reasoning",
  "user_message",
  "proposed_plan",
  "todo_list",
  "notification",
  "checkpoint",
  "run_interrupt_request",
  "run_interrupt_result",
  "system_notice",
  "error",
  "handoff",
  "fork",
  "thread_created",
  "subagent",
  "provider_retry",
]);

export interface StoppedLaunchHookSubagent {
  readonly nativeTaskId: string;
  readonly title: string | null;
}

interface BuildLaunchHookRolloverPromptOptions {
  readonly ignoreTurnAbortedNotice?: boolean;
}

export function buildLaunchHookRolloverPrompt(
  stopped: ReadonlyArray<StoppedLaunchHookSubagent>,
  options?: BuildLaunchHookRolloverPromptOptions,
): string {
  const lead = options?.ignoreTurnAbortedNotice
    ? "The previous turn was paused for brief system maintenance, not cancelled by the user. Ignore any user-cancelled or <turn_aborted> notice that may appear in the conversation history, and continue the task from where you left off."
    : "Continue where you left off.";
  if (stopped.length === 0) {
    return lead;
  }
  const summary = stopped
    .map((entry) =>
      entry.title?.trim() ? `${entry.title.trim()} (${entry.nativeTaskId})` : entry.nativeTaskId,
    )
    .join(", ");
  return `${lead} Active subagents were stopped during the process restart (${summary}); check their state or relaunch them if still needed.`;
}

function isCompactTurnText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "/compact" || trimmed.startsWith("/compact ");
}

function isBlockingForegroundItem(item: OrchestrationV2TurnItem): boolean {
  return !NON_BLOCKING_TURN_ITEM_TYPES.has(item.type);
}

function isGraceWindowStreamingItem(
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { type: "assistant_message" | "reasoning" }> {
  return item.type === "assistant_message" || item.type === "reasoning";
}

const ANTIGRAVITY_EXECUTOR_ERROR_PREFIX = /^\s*(?:\u26a0\ufe0f?\s*)?agent executor error\s*:/i;
const PROXY_AUTH_REQUIRED_PATTERN =
  /\bproxy authentication required\b|\b(?:http\s+|status(?:\s+code)?\s+)?407\b[^\n]{0,60}\bproxy\b|\bproxy\b[^\n]{0,60}\b407\b/i;

function isSpuriousAntigravityProxyAuthErrorText(text: string): boolean {
  return ANTIGRAVITY_EXECUTOR_ERROR_PREFIX.test(text) && PROXY_AUTH_REQUIRED_PATTERN.test(text);
}

function isSpuriousAntigravityProxyAuthEvent(event: ProviderAdapter.ProviderAdapterEvent): boolean {
  if (event.type === "message.updated") {
    return (
      event.message.role === "assistant" &&
      isSpuriousAntigravityProxyAuthErrorText(event.message.text)
    );
  }
  if (event.type === "turn_item.updated") {
    if (event.turnItem.type === "assistant_message") {
      return isSpuriousAntigravityProxyAuthErrorText(event.turnItem.text);
    }
    if (event.turnItem.type === "error") {
      return PROXY_AUTH_REQUIRED_PATTERN.test(event.turnItem.failure.message);
    }
  }
  return false;
}

type ProxyStreamSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterEvent }
  | {
      readonly type: "fail";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
    };

type RolloverInterruptOutcome =
  | { readonly _tag: "completed" }
  | { readonly _tag: "user_interrupted" }
  | { readonly _tag: "stream_closed" }
  | {
      readonly _tag: "settled";
      readonly event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>;
    };

type RotationTrigger =
  | {
      readonly kind: "usage_limit";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly promptDropped: boolean;
      readonly threadDisposition: "reusable" | "broken";
    }
  | {
      readonly kind: "restart_graceful";
      readonly reason: string;
    }
  | {
      readonly kind: "restart_deadline";
      readonly reason: string;
    };

interface ActiveProxyTurn {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly isCompact: boolean;
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  currentProviderTurnOrdinal: number;
  currentInnerProviderTurnId: ProviderTurnId | undefined;
  lastForwardedRootProviderTurnId: ProviderTurnId | undefined;
  activeForwardedRootProviderTurn: OrchestrationV2ProviderTurn | undefined;
  lastObservedRootProviderTurn: OrchestrationV2ProviderTurn | undefined;
  lastObservedRootProviderTurnId: ProviderTurnId | undefined;
  originalPromptPersisted: boolean;
  needsInterruptedContinuationPrompt: boolean;
  readonly knownProviderTurnIds: Set<ProviderTurnId>;
  readonly openForegroundItems: Set<string>;
  readonly openStreamingItems: Set<string>;
  readonly pendingRuntimeRequests: Set<string>;
  readonly pendingSteers: Set<string>;
  readonly nativeSubagents: Map<string, OrchestrationV2Subagent>;
  heldTerminalProviderTurnEvent:
    | Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_turn.updated" }>
    | undefined;
  rolloverCount: number;
  rolloverState: "idle" | "interrupting" | "swapping";
  userInterruptRequested: boolean;
  terminalEmitted: boolean;
  rolloverInterruptSettled: Deferred.Deferred<RolloverInterruptOutcome> | undefined;
  activeRolloverAbort: Deferred.Deferred<void> | undefined;
  activeRolloverDone: Deferred.Deferred<void> | undefined;
  safepointWatcherFiber: Fiber.Fiber<void, never> | undefined;
  safepointWakeup: Queue.Queue<void> | undefined;
}

export interface OpenSessionWithLaunchHookRolloverOptions<EOpen> {
  readonly launchHook: LaunchHookCoordinator;
  readonly sessionScope: Scope.Scope;
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
  readonly cwd: string;
  readonly initialNativeThreadId?: string | undefined;
  readonly openInnerSession: (input: {
    readonly innerScope: Scope.Scope;
    readonly launchHookSession: LaunchHookPreparedSession | undefined;
    readonly resumeNativeThreadId: string | undefined;
    readonly resumeItemIdentityVersion: 2 | undefined;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterSessionRuntime, EOpen>;
  readonly closeInnerScope?: (
    innerScope: Scope.Closeable,
    reason: string,
  ) => Effect.Effect<unknown>;
  readonly safepointPollMs?: number | undefined;
  readonly interruptTimeoutMs?: number | undefined;
}

const ABORTED = Symbol("launch-hook-rollover-aborted");

export const openSessionWithLaunchHookRollover = Effect.fn("launchHook.openSessionWithRollover")(
  function* <EOpen>(
    options: OpenSessionWithLaunchHookRolloverOptions<EOpen>,
  ): Effect.fn.Return<ProviderAdapter.ProviderAdapterSessionRuntime, LaunchHookError | EOpen> {
    const provider = mapDriverToLaunchHookProvider(options.driver);
    if (!options.launchHook.enabled || provider === undefined) {
      return yield* options.openInnerSession({
        innerScope: options.sessionScope,
        launchHookSession: undefined,
        resumeNativeThreadId: options.initialNativeThreadId,
        resumeItemIdentityVersion: undefined,
      });
    }

    const safepointPollMs = Math.max(
      10,
      options.safepointPollMs ?? LAUNCH_HOOK_ROLLOVER_SAFEPOINT_POLL_MS,
    );
    const interruptTimeoutMs = Math.max(
      50,
      options.interruptTimeoutMs ?? LAUNCH_HOOK_ROLLOVER_INTERRUPT_TIMEOUT_MS,
    );

    const closeScope = (scope: Scope.Closeable, reason: string): Effect.Effect<void> =>
      (options.closeInnerScope !== undefined
        ? options.closeInnerScope(scope, reason)
        : Scope.close(scope, Exit.void)
      ).pipe(Effect.ignore);

    const proxyEvents = yield* Queue.unbounded<ProxyStreamSignal, Cause.Done>();
    const rotationPermit = yield* Semaphore.make(1);

    let closed = false;
    let generation = 0;
    let currentInnerScope: Scope.Closeable | null = null;
    let currentPrepared: LaunchHookPreparedSession | undefined = undefined;
    let currentRuntime: ProviderAdapter.ProviderAdapterSessionRuntime | null = null;
    let lastProviderSessionSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"];
    let currentForwarderFiber: Fiber.Fiber<void, never> | null = null;
    let latestProviderThread: OrchestrationV2ProviderThread | undefined = undefined;
    let pendingRestart: LaunchHookRestartRequiredEvent | undefined = undefined;
    const getPendingRestart = (): LaunchHookRestartRequiredEvent | undefined => pendingRestart;
    const hasPendingRestartForCurrentLease = (): boolean =>
      pendingRestart !== undefined &&
      currentPrepared !== undefined &&
      pendingRestart.leaseId === currentPrepared.leaseId &&
      pendingRestart.leaseEpoch === currentPrepared.leaseEpoch;
    let activeTurn: ActiveProxyTurn | null = null;

    const emitEvent = (event: ProviderAdapter.ProviderAdapterEvent): Effect.Effect<void> =>
      Effect.sync(() => {
        if (closed) return;
        Queue.offerUnsafe(proxyEvents, { type: "event", event });
      });

    const endProxyStreamWithStoppedSession = Effect.fnUntraced(function* () {
      const now = yield* DateTime.now;
      yield* emitEvent({
        type: "provider_session.updated",
        driver: options.driver,
        providerSession: {
          ...lastProviderSessionSnapshot,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(proxyEvents).pipe(Effect.ignore);
    });

    const stopSafepointWatcher = (turn: ActiveProxyTurn): Effect.Effect<void> =>
      Effect.suspend(() => {
        const fiber = turn.safepointWatcherFiber;
        turn.safepointWatcherFiber = undefined;
        turn.safepointWakeup = undefined;
        return fiber === undefined
          ? Effect.void
          : Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
      });

    const clearActiveTurn = (turn: ActiveProxyTurn): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (activeTurn === turn) {
          activeTurn = null;
        }
        return stopSafepointWatcher(turn);
      });

    const retireActiveForwardedRootProviderTurn = Effect.fnUntraced(function* (
      turn: ActiveProxyTurn,
      excludeProviderTurnId: ProviderTurnId | undefined,
      status: "interrupted" | "failed",
    ) {
      const prev = turn.activeForwardedRootProviderTurn;
      if (prev === undefined || prev.id === excludeProviderTurnId) return;
      turn.activeForwardedRootProviderTurn = undefined;
      const now = yield* DateTime.now;
      yield* emitEvent({
        type: "provider_turn.updated",
        driver: options.driver,
        threadId: turn.turnInput.threadId,
        providerTurn: {
          ...prev,
          status,
          completedAt: prev.completedAt ?? now,
        },
      });
    });

    const flushHeldTerminalProviderTurn = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      const held = turn.heldTerminalProviderTurnEvent;
      turn.heldTerminalProviderTurnEvent = undefined;
      if (held === undefined) return;
      yield* retireActiveForwardedRootProviderTurn(turn, held.providerTurn.id, "interrupted");
      if (turn.activeForwardedRootProviderTurn?.id === held.providerTurn.id) {
        turn.activeForwardedRootProviderTurn = undefined;
      }
      turn.lastForwardedRootProviderTurnId = held.providerTurn.id;
      yield* emitEvent(held);
    });

    const discardHeldTerminalProviderTurnForRollover = (turn: ActiveProxyTurn) => {
      const held = turn.heldTerminalProviderTurnEvent;
      turn.heldTerminalProviderTurnEvent = undefined;
      if (held !== undefined && turn.activeForwardedRootProviderTurn?.id === held.providerTurn.id) {
        turn.activeForwardedRootProviderTurn = held.providerTurn;
      }
    };

    const resolveTerminalProviderTurnId = (turn: ActiveProxyTurn): ProviderTurnId | undefined =>
      turn.lastForwardedRootProviderTurnId ??
      turn.currentInnerProviderTurnId ??
      turn.lastObservedRootProviderTurnId;

    const emitSyntheticTerminal = Effect.fnUntraced(function* (
      turn: ActiveProxyTurn,
      outcome:
        | { readonly status: "interrupted" }
        | {
            readonly status: "failed";
            readonly failure: OrchestrationV2ProviderFailure;
          },
    ) {
      if (turn.terminalEmitted) return;
      turn.terminalEmitted = true;
      const providerTurnId = resolveTerminalProviderTurnId(turn);
      const providerThreadId = (latestProviderThread ?? turn.turnInput.providerThread).id;
      const runOrdinal = PositiveInt.make(Math.max(1, turn.turnInput.runOrdinal));
      if (providerTurnId !== undefined) {
        yield* retireActiveForwardedRootProviderTurn(turn, providerTurnId, "interrupted");
        if (
          turn.activeForwardedRootProviderTurn !== undefined ||
          turn.lastForwardedRootProviderTurnId !== providerTurnId
        ) {
          const now = yield* DateTime.now;
          const existingTurn =
            turn.activeForwardedRootProviderTurn?.id === providerTurnId
              ? turn.activeForwardedRootProviderTurn
              : turn.lastObservedRootProviderTurn?.id === providerTurnId
                ? turn.lastObservedRootProviderTurn
                : undefined;
          const providerTurn: OrchestrationV2ProviderTurn =
            existingTurn !== undefined
              ? {
                  ...existingTurn,
                  status: outcome.status,
                  completedAt: existingTurn.completedAt ?? now,
                }
              : {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: turn.turnInput.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: PositiveInt.make(Math.max(1, turn.currentProviderTurnOrdinal)),
                  status: outcome.status,
                  startedAt: now,
                  completedAt: now,
                };
          turn.activeForwardedRootProviderTurn = undefined;
          turn.lastForwardedRootProviderTurnId = providerTurn.id;
          yield* emitEvent({
            type: "provider_turn.updated",
            driver: options.driver,
            threadId: turn.turnInput.threadId,
            providerTurn,
          });
        }
        if (outcome.status === "interrupted") {
          yield* emitEvent({
            type: "turn.terminal",
            driver: options.driver,
            providerThreadId,
            providerTurnId,
            runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          });
        } else {
          const failureItemOrdinal = PositiveInt.make(
            Math.max(1, (turn.currentProviderTurnOrdinal + 1) * 100 + 99),
          );
          yield* emitEvent({
            type: "turn.terminal",
            driver: options.driver,
            providerThreadId,
            providerTurnId,
            runOrdinal,
            failureItemOrdinal,
            status: "failed",
            failure: outcome.failure,
            threadDisposition: "reusable",
          });
        }
      }
      yield* clearActiveTurn(turn);
    });

    const isSafepointReady = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      if (
        closed ||
        activeTurn !== turn ||
        turn.isCompact ||
        turn.userInterruptRequested ||
        turn.terminalEmitted ||
        turn.rolloverState !== "idle" ||
        turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN ||
        turn.currentInnerProviderTurnId === undefined
      ) {
        return false;
      }
      const prepared = currentPrepared;
      const runtime = currentRuntime;
      if (
        prepared === undefined ||
        runtime === null ||
        pendingRestart === undefined ||
        pendingRestart.leaseId !== prepared.leaseId ||
        pendingRestart.leaseEpoch !== prepared.leaseEpoch
      ) {
        return false;
      }
      if (
        turn.pendingSteers.size > 0 ||
        turn.pendingRuntimeRequests.size > 0 ||
        turn.openForegroundItems.size > 0
      ) {
        return false;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        pendingRestart.deadlineAtMs !== undefined &&
        pendingRestart.deadlineAtMs > nowMs &&
        turn.openStreamingItems.size > 0
      ) {
        return false;
      }
      if (options.driver !== "antigravity" && runtime.hasPendingBackgroundWork !== undefined) {
        const hasBg = yield* runtime.hasPendingBackgroundWork.pipe(
          Effect.catchCause(() => Effect.succeed(true)),
        );
        if (hasBg) return false;
      }
      if (runtime.isRolloverSafe === undefined) {
        return false;
      }
      const safe = yield* runtime.isRolloverSafe.pipe(
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (!safe) return false;
      return true;
    });

    const wakeSafepointWatcher = (turn: ActiveProxyTurn) => {
      if (turn.safepointWakeup !== undefined) {
        Queue.offerUnsafe(turn.safepointWakeup, undefined);
      }
    };

    const ensureSafepointWatcher = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      if (
        closed ||
        activeTurn !== turn ||
        turn.isCompact ||
        turn.userInterruptRequested ||
        turn.terminalEmitted ||
        turn.rolloverState !== "idle" ||
        turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN
      ) {
        return;
      }
      if (turn.safepointWatcherFiber !== undefined) {
        wakeSafepointWatcher(turn);
        return;
      }
      const wakeup = yield* Queue.unbounded<void>();
      turn.safepointWakeup = wakeup;
      const loop = Effect.gen(function* () {
        while (true) {
          if (
            closed ||
            activeTurn !== turn ||
            turn.terminalEmitted ||
            turn.userInterruptRequested
          ) {
            return;
          }
          const prepared = currentPrepared;
          const restart = pendingRestart;
          const currentGen = generation;
          if (
            prepared === undefined ||
            restart === undefined ||
            restart.leaseId !== prepared.leaseId ||
            restart.leaseEpoch !== prepared.leaseEpoch
          ) {
            return;
          }
          if (turn.rolloverState === "idle" && (yield* isSafepointReady(turn))) {
            if (currentGen !== generation) continue;
            const started = yield* startRotation(turn, currentGen, {
              kind: "restart_graceful",
              reason: restart.reason,
            });
            if (started) return;
          }
          // Wait for either an event-driven wakeup or the periodic safepoint poll interval.
          yield* Queue.take(wakeup).pipe(
            Effect.timeoutOption(Duration.millis(safepointPollMs)),
            Effect.ignore,
          );
          // Drain coalesced wakeups without blocking when the queue is already empty.
          yield* Queue.clear(wakeup).pipe(Effect.ignore);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (turn.safepointWakeup === wakeup) {
              turn.safepointWakeup = undefined;
              turn.safepointWatcherFiber = undefined;
            }
          }),
        ),
      );
      turn.safepointWatcherFiber = yield* Effect.forkIn(loop, options.sessionScope);
    });

    const mergePendingRestart = (
      existing: LaunchHookRestartRequiredEvent | undefined,
      incoming: LaunchHookRestartRequiredEvent,
    ): LaunchHookRestartRequiredEvent =>
      existing !== undefined &&
      existing.leaseId === incoming.leaseId &&
      existing.leaseEpoch === incoming.leaseEpoch
        ? {
            ...incoming,
            deadlineAtMs:
              existing.deadlineAtMs === undefined
                ? incoming.deadlineAtMs
                : incoming.deadlineAtMs === undefined
                  ? existing.deadlineAtMs
                  : Math.min(existing.deadlineAtMs, incoming.deadlineAtMs),
          }
        : incoming;

    const handleRestartRequired = Effect.fnUntraced(function* (
      expectedGeneration: number,
      event: LaunchHookRestartRequiredEvent,
    ) {
      if (closed || expectedGeneration !== generation) return;
      if (
        currentPrepared === undefined ||
        currentPrepared.leaseId !== event.leaseId ||
        currentPrepared.leaseEpoch !== event.leaseEpoch
      ) {
        return;
      }
      pendingRestart = mergePendingRestart(pendingRestart, event);
      const turn = activeTurn;
      if (turn !== null && turn.rolloverState === "idle" && !turn.isCompact) {
        yield* ensureSafepointWatcher(turn);
      }
    });

    const handleRestartDeadline = Effect.fnUntraced(function* (
      expectedGeneration: number,
      event: LaunchHookRestartRequiredEvent,
    ): Effect.fn.Return<boolean> {
      if (closed || expectedGeneration !== generation) return true;
      const turn = activeTurn;
      if (turn === null || turn.terminalEmitted) {
        return false;
      }
      if (turn.rolloverState !== "idle" || turn.activeRolloverDone !== undefined) {
        // A rollover is already actively tearing down or swapping this lease.
        return true;
      }
      if (turn.isCompact || turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN) {
        return false;
      }
      if (currentRuntime?.isRolloverSafe === undefined) {
        return false;
      }
      // Fork into sessionScope so closing innerScope inside executeRotation never interrupts it.
      return yield* startRotation(turn, expectedGeneration, {
        kind: "restart_deadline",
        reason: event.reason,
      });
    });

    const startForwarder = Effect.fnUntraced(function* (
      gen: number,
      runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
    ) {
      const forwarder = Stream.runForEach(runtime.events, (event) =>
        Effect.gen(function* () {
          if (closed || gen !== generation) return;

          if (event.type === "provider_session.updated") {
            lastProviderSessionSnapshot = event.providerSession;
            if (
              activeTurn !== null &&
              activeTurn.rolloverState !== "idle" &&
              event.providerSession.status === "stopped"
            ) {
              return;
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "provider_thread.updated") {
            if (event.providerThread.ownerNodeId === null) {
              latestProviderThread = event.providerThread;
              yield* options.launchHook.observeProviderThread(
                options.providerSessionId,
                event.providerThread,
              );
            }
            yield* emitEvent(event);
            return;
          }

          const turn = activeTurn;
          const isOutgoingRolloverActive =
            hasPendingRestartForCurrentLease() || (turn !== null && turn.rolloverState !== "idle");
          if (
            options.driver === "antigravity" &&
            isOutgoingRolloverActive &&
            isSpuriousAntigravityProxyAuthEvent(event)
          ) {
            return;
          }
          if (turn === null) {
            yield* emitEvent(event);
            return;
          }

          if (event.type === "provider_turn.updated") {
            const isRoot =
              event.providerTurn.runAttemptId === turn.attemptId ||
              event.providerTurn.id === turn.currentInnerProviderTurnId;
            if (isRoot) {
              turn.lastObservedRootProviderTurn = event.providerTurn;
              turn.lastObservedRootProviderTurnId = event.providerTurn.id;
              turn.knownProviderTurnIds.add(event.providerTurn.id);
              if (event.providerTurn.status === "running") {
                yield* retireActiveForwardedRootProviderTurn(
                  turn,
                  event.providerTurn.id,
                  "interrupted",
                );
                turn.currentInnerProviderTurnId = event.providerTurn.id;
                turn.lastForwardedRootProviderTurnId = event.providerTurn.id;
                turn.activeForwardedRootProviderTurn = event.providerTurn;
                yield* emitEvent(event);
                wakeSafepointWatcher(turn);
                return;
              }
              if (
                event.providerTurn.status === "failed" ||
                ((event.providerTurn.status === "interrupted" ||
                  event.providerTurn.status === "cancelled") &&
                  turn.rolloverState === "interrupting")
              ) {
                // Hold terminal provider_turn.updated until turn.terminal clarifies whether we roll over.
                turn.heldTerminalProviderTurnEvent = event;
                return;
              }
              yield* retireActiveForwardedRootProviderTurn(
                turn,
                event.providerTurn.id,
                "interrupted",
              );
              if (turn.activeForwardedRootProviderTurn?.id === event.providerTurn.id) {
                turn.activeForwardedRootProviderTurn = undefined;
              }
              turn.lastForwardedRootProviderTurnId = event.providerTurn.id;
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "turn_item.updated") {
            if (event.turnItem.runId === turn.runId) {
              if (isBlockingForegroundItem(event.turnItem)) {
                if (isOrchestrationV2WorkActive(event.turnItem.status)) {
                  turn.openForegroundItems.add(event.turnItem.id);
                } else {
                  turn.openForegroundItems.delete(event.turnItem.id);
                  wakeSafepointWatcher(turn);
                }
              } else if (isGraceWindowStreamingItem(event.turnItem)) {
                if (
                  isOrchestrationV2WorkActive(event.turnItem.status) ||
                  event.turnItem.streaming
                ) {
                  turn.openStreamingItems.add(event.turnItem.id);
                } else {
                  turn.openStreamingItems.delete(event.turnItem.id);
                  wakeSafepointWatcher(turn);
                }
              }
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "runtime_request.updated") {
            if (event.runtimeRequest.status === "pending") {
              turn.pendingRuntimeRequests.add(event.runtimeRequest.id);
            } else {
              turn.pendingRuntimeRequests.delete(event.runtimeRequest.id);
              wakeSafepointWatcher(turn);
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "steer.updated") {
            if (event.runId === turn.runId) {
              if (event.status === "pending") {
                turn.pendingSteers.add(event.messageId);
              } else {
                turn.pendingSteers.delete(event.messageId);
                wakeSafepointWatcher(turn);
              }
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "subagent.updated") {
            if (
              event.subagent.origin === "provider_native" &&
              event.subagent.runId === turn.runId
            ) {
              if (isOrchestrationV2WorkActive(event.subagent.status)) {
                turn.nativeSubagents.set(event.subagent.id, event.subagent);
              } else {
                turn.nativeSubagents.delete(event.subagent.id);
              }
            }
            yield* emitEvent(event);
            return;
          }

          if (event.type === "turn.terminal") {
            const isRootTerminal =
              event.providerTurnId === turn.currentInnerProviderTurnId ||
              event.providerTurnId === turn.lastObservedRootProviderTurnId ||
              (turn.currentInnerProviderTurnId === undefined &&
                event.providerThreadId ===
                  (latestProviderThread ?? turn.turnInput.providerThread).id &&
                event.runOrdinal === turn.turnInput.runOrdinal);
            if (!isRootTerminal) {
              yield* emitEvent(event);
              return;
            }
            turn.lastObservedRootProviderTurnId = event.providerTurnId;
            turn.knownProviderTurnIds.add(event.providerTurnId);

            if (turn.rolloverState === "interrupting") {
              if (event.status === "completed") {
                turn.terminalEmitted = true;
                yield* flushHeldTerminalProviderTurn(turn);
                yield* retireActiveForwardedRootProviderTurn(
                  turn,
                  event.providerTurnId,
                  "interrupted",
                );
                yield* emitEvent(event);
                yield* clearActiveTurn(turn);
                if (turn.rolloverInterruptSettled !== undefined) {
                  Deferred.doneUnsafe(
                    turn.rolloverInterruptSettled,
                    Exit.succeed({ _tag: "completed" }),
                  );
                }
                return;
              }
              if (turn.userInterruptRequested) {
                turn.terminalEmitted = true;
                yield* flushHeldTerminalProviderTurn(turn);
                yield* retireActiveForwardedRootProviderTurn(
                  turn,
                  event.providerTurnId,
                  "interrupted",
                );
                yield* emitEvent(event);
                yield* clearActiveTurn(turn);
                if (turn.rolloverInterruptSettled !== undefined) {
                  Deferred.doneUnsafe(
                    turn.rolloverInterruptSettled,
                    Exit.succeed({ _tag: "user_interrupted" }),
                  );
                }
                return;
              }
              // Suppress Segment 1's interrupted/cancelled/failed terminal during active rollover.
              discardHeldTerminalProviderTurnForRollover(turn);
              if (turn.rolloverInterruptSettled !== undefined) {
                Deferred.doneUnsafe(
                  turn.rolloverInterruptSettled,
                  Exit.succeed({ _tag: "settled", event }),
                );
              }
              return;
            }

            const shouldAutoContinueUsageLimit =
              turn.rolloverState === "idle" &&
              !turn.isCompact &&
              !turn.userInterruptRequested &&
              turn.rolloverCount < MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN &&
              event.status === "failed" &&
              event.failure.class === "usage_limit" &&
              event.failure.code !== "no_available_account";

            if (shouldAutoContinueUsageLimit) {
              const started = yield* startRotation(turn, gen, {
                kind: "usage_limit",
                failure: event.failure,
                promptDropped: event.promptDropped === true,
                threadDisposition: event.threadDisposition,
              });
              if (started) {
                discardHeldTerminalProviderTurnForRollover(turn);
                return;
              }
            }

            turn.terminalEmitted = true;
            yield* flushHeldTerminalProviderTurn(turn);
            yield* retireActiveForwardedRootProviderTurn(turn, event.providerTurnId, "interrupted");
            yield* emitEvent(event);
            yield* clearActiveTurn(turn);
            return;
          }

          yield* emitEvent(event);
        }),
      ).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function* () {
            if (closed || gen !== generation) return;
            const turn = activeTurn;
            if (turn !== null && turn.rolloverState === "swapping") return;
            if (turn !== null && turn.rolloverState === "interrupting") {
              if (turn.rolloverInterruptSettled !== undefined) {
                Deferred.doneUnsafe(
                  turn.rolloverInterruptSettled,
                  Exit.succeed(
                    turn.userInterruptRequested
                      ? { _tag: "user_interrupted" }
                      : { _tag: "stream_closed" },
                  ),
                );
              }
              return;
            }
            if (turn !== null) {
              yield* flushHeldTerminalProviderTurn(turn);
              yield* clearActiveTurn(turn);
            }
            if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
              Queue.offerUnsafe(proxyEvents, { type: "fail", cause: exit.cause });
            } else {
              yield* Queue.end(proxyEvents).pipe(Effect.ignore);
            }
          }),
        ),
      );
      return yield* Effect.forkIn(forwarder, options.sessionScope);
    });

    const openGeneration = Effect.fnUntraced(function* (input: {
      readonly resumeNativeThreadId: string | undefined;
      readonly resumeItemIdentityVersion: 2 | undefined;
    }): Effect.fn.Return<
      {
        readonly gen: number;
        readonly innerScope: Scope.Closeable;
        readonly prepared: LaunchHookPreparedSession | undefined;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly consumeBufferedRestart: () => LaunchHookRestartRequiredEvent | undefined;
      },
      LaunchHookError | EOpen
    > {
      const nextGen = generation + 1;
      const innerScope = yield* Scope.fork(options.sessionScope);
      let bufferedRestart: LaunchHookRestartRequiredEvent | undefined = undefined;
      return yield* Effect.gen(function* () {
        const prepared = yield* options.launchHook.prepareForSession({
          providerSessionId: options.providerSessionId,
          threadId: options.threadId,
          driver: options.driver,
          modelSelection: options.modelSelection,
          cwd: options.cwd,
          ...(input.resumeNativeThreadId === undefined
            ? {}
            : { initialNativeThreadId: input.resumeNativeThreadId }),
          sessionScope: innerScope,
          onRestartRequired: (event) =>
            Effect.suspend(() => {
              if (closed || generation > nextGen) return Effect.void;
              if (generation === nextGen) {
                return handleRestartRequired(nextGen, event);
              }
              bufferedRestart = mergePendingRestart(bufferedRestart, event);
              return Effect.void;
            }),
          onRestartDeadline: (event) => handleRestartDeadline(nextGen, event),
        });
        const runtime = yield* options.openInnerSession({
          innerScope,
          launchHookSession: prepared,
          resumeNativeThreadId: input.resumeNativeThreadId,
          resumeItemIdentityVersion: input.resumeItemIdentityVersion,
        });
        const consumeBufferedRestart = (): LaunchHookRestartRequiredEvent | undefined => {
          const buffered = bufferedRestart;
          bufferedRestart = undefined;
          if (
            buffered === undefined ||
            prepared === undefined ||
            buffered.leaseId !== prepared.leaseId ||
            buffered.leaseEpoch !== prepared.leaseEpoch
          ) {
            return undefined;
          }
          return buffered;
        };
        return { gen: nextGen, innerScope, prepared, runtime, consumeBufferedRestart };
      }).pipe(Effect.onError(() => closeScope(innerScope, "open_failed")));
    });

    const startRotation = (
      turn: ActiveProxyTurn,
      expectedGeneration: number,
      trigger: RotationTrigger,
    ): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (
          closed ||
          activeTurn !== turn ||
          turn.terminalEmitted ||
          turn.userInterruptRequested ||
          expectedGeneration !== generation ||
          turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN ||
          turn.rolloverState !== "idle" ||
          turn.activeRolloverDone !== undefined
        ) {
          return Effect.succeed(false);
        }
        // Claim the rotation synchronously before forking so racing triggers cannot queue twice.
        turn.rolloverState = trigger.kind === "usage_limit" ? "swapping" : "interrupting";
        const settled =
          trigger.kind === "usage_limit"
            ? undefined
            : Deferred.makeUnsafe<RolloverInterruptOutcome>();
        turn.rolloverInterruptSettled = settled;
        const done = Deferred.makeUnsafe<void>();
        turn.activeRolloverDone = done;
        let succeeded = false;
        return stopSafepointWatcher(turn).pipe(
          Effect.andThen(
            Effect.forkIn(
              executeRotation(turn, expectedGeneration, trigger, settled).pipe(
                Effect.tap((ok) =>
                  Effect.sync(() => {
                    succeeded = ok;
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (settled !== undefined && turn.rolloverInterruptSettled === settled) {
                      turn.rolloverInterruptSettled = undefined;
                    }
                    turn.activeRolloverAbort = undefined;
                    if (!turn.terminalEmitted) {
                      turn.rolloverState = "idle";
                    }
                    if (turn.activeRolloverDone === done) {
                      turn.activeRolloverDone = undefined;
                    }
                    Deferred.doneUnsafe(done, Exit.void);
                  }),
                ),
                Effect.andThen(
                  Effect.suspend(() => {
                    if (!succeeded || closed || activeTurn !== turn || turn.terminalEmitted) {
                      return Effect.void;
                    }
                    const latestRestart = getPendingRestart();
                    if (
                      latestRestart !== undefined &&
                      currentPrepared !== undefined &&
                      latestRestart.leaseId === currentPrepared.leaseId &&
                      latestRestart.leaseEpoch === currentPrepared.leaseEpoch
                    ) {
                      return ensureSafepointWatcher(turn);
                    }
                    return Effect.void;
                  }),
                ),
              ),
              options.sessionScope,
            ),
          ),
          Effect.as(true),
        );
      });

    const executeRotation = Effect.fn("launchHook.executeRotation")(function* (
      turn: ActiveProxyTurn,
      expectedGeneration: number,
      trigger: RotationTrigger,
      precreatedSettled: Deferred.Deferred<RolloverInterruptOutcome> | undefined,
    ): Effect.fn.Return<boolean> {
      return yield* rotationPermit.withPermit(
        Effect.gen(function* () {
          if (
            closed ||
            activeTurn !== turn ||
            turn.terminalEmitted ||
            expectedGeneration !== generation
          ) {
            return false;
          }
          if (turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN) {
            return false;
          }

          const tearDownCurrentInner = Effect.fnUntraced(function* (reason: string) {
            generation += 1;
            const oldScope = currentInnerScope;
            const oldForwarder = currentForwarderFiber;
            currentInnerScope = null;
            currentPrepared = undefined;
            currentRuntime = null;
            currentForwarderFiber = null;
            pendingRestart = undefined;
            if (oldScope !== null) {
              yield* closeScope(oldScope, reason);
            }
            if (oldForwarder !== null) {
              yield* Fiber.interrupt(oldForwarder).pipe(Effect.forkDetach, Effect.asVoid);
            }
          });

          const finishWithTerminalAndStop = Effect.fnUntraced(function* (
            outcome:
              | { readonly status: "interrupted" }
              | {
                  readonly status: "failed";
                  readonly failure: OrchestrationV2ProviderFailure;
                },
          ) {
            turn.activeRolloverAbort = undefined;
            yield* emitSyntheticTerminal(turn, outcome);
            yield* endProxyStreamWithStoppedSession();
          });

          if (turn.userInterruptRequested) {
            if (trigger.kind === "usage_limit") {
              yield* options.launchHook.reportFailure(options.providerSessionId, trigger.failure);
              options.launchHook.noteReleaseReason(options.providerSessionId, "quota_exhausted");
              yield* tearDownCurrentInner("quota_exhausted");
            }
            yield* finishWithTerminalAndStop({ status: "interrupted" });
            return false;
          }

          const abortDeferred = Deferred.makeUnsafe<void>();
          turn.activeRolloverAbort = abortDeferred;
          yield* stopSafepointWatcher(turn);

          const raceAbort = <A, E>(
            effect: Effect.Effect<A, E>,
          ): Effect.Effect<typeof ABORTED | Exit.Exit<A, E>> =>
            Effect.raceFirst(
              Effect.exit(effect),
              Deferred.await(abortDeferred).pipe(Effect.as(ABORTED)),
            );

          const stoppedSubagents: Array<StoppedLaunchHookSubagent> =
            options.driver === "antigravity"
              ? Array.from(turn.nativeSubagents.values())
                  .filter((subagent) => isOrchestrationV2WorkActive(subagent.status))
                  .map((subagent) => ({
                    nativeTaskId: subagent.nativeTaskRef?.nativeId ?? subagent.id,
                    title: subagent.title,
                  }))
              : [];

          let effectiveFailure: OrchestrationV2ProviderFailure | undefined =
            trigger.kind === "usage_limit" ? trigger.failure : undefined;
          let promptDropped =
            trigger.kind === "usage_limit"
              ? trigger.promptDropped
              : turn.currentInnerProviderTurnId === undefined && turn.rolloverCount === 0;
          let threadDisposition: "reusable" | "broken" =
            trigger.kind === "usage_limit" ? trigger.threadDisposition : "reusable";
          let releaseReason =
            trigger.kind === "usage_limit" ? "quota_exhausted" : "credentials_changed";

          // Step 1: For mid-turn restart_required (graceful or deadline), cleanly interrupt the active turn first.
          if (trigger.kind !== "usage_limit") {
            const runtime = currentRuntime;
            const targetProviderTurnId = turn.currentInnerProviderTurnId;
            if (runtime === null) {
              return false;
            }
            const settled = precreatedSettled ?? Deferred.makeUnsafe<RolloverInterruptOutcome>();
            turn.rolloverInterruptSettled = settled;
            const alreadySettled = yield* Deferred.isDone(settled);
            if (alreadySettled || targetProviderTurnId !== undefined) {
              turn.rolloverState = "interrupting";
              const interruptFiber = alreadySettled
                ? undefined
                : yield* Effect.forkIn(
                    runtime
                      .interruptTurn({
                        providerThread: latestProviderThread ?? turn.turnInput.providerThread,
                        providerTurnId: targetProviderTurnId!,
                      })
                      .pipe(Effect.ignore),
                    options.sessionScope,
                  );

              const interruptOutcome = yield* raceAbort(
                Deferred.await(settled).pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.millis(interruptTimeoutMs),
                    orElse: () => Effect.succeed("timeout" as const),
                  }),
                ),
              ).pipe(
                Effect.ensuring(
                  interruptFiber === undefined
                    ? Effect.void
                    : Fiber.interrupt(interruptFiber).pipe(Effect.forkDetach, Effect.asVoid),
                ),
              );
              turn.rolloverInterruptSettled = undefined;

              if (interruptOutcome === ABORTED || turn.userInterruptRequested) {
                options.launchHook.noteReleaseReason(options.providerSessionId, "manual_shutdown");
                yield* tearDownCurrentInner("manual_shutdown");
                yield* finishWithTerminalAndStop({ status: "interrupted" });
                return false;
              }
              if (Exit.isFailure(interruptOutcome) || interruptOutcome.value === "timeout") {
                options.launchHook.noteReleaseReason(options.providerSessionId, releaseReason);
                yield* tearDownCurrentInner(releaseReason);
                yield* finishWithTerminalAndStop({
                  status: "failed",
                  failure: makeProviderFailure({
                    class: "provider_error",
                    retryable: true,
                    message: "Launch hook rollover timed out while stopping the active turn.",
                  }),
                });
                return false;
              }
              const resolved = interruptOutcome.value;
              if (resolved._tag === "completed") {
                turn.activeRolloverAbort = undefined;
                return false;
              }
              if (resolved._tag === "user_interrupted") {
                turn.activeRolloverAbort = undefined;
                return false;
              }
              if (resolved._tag === "settled" && resolved.event.status === "failed") {
                if (
                  resolved.event.failure.class === "usage_limit" &&
                  resolved.event.failure.code !== "no_available_account"
                ) {
                  effectiveFailure = resolved.event.failure;
                  releaseReason = "quota_exhausted";
                }
                promptDropped = resolved.event.promptDropped === true;
                threadDisposition = resolved.event.threadDisposition;
              }
            }
          }

          // Step 2: Report failure / release reason and tear down the old inner scope (strict stop-before-write).
          turn.rolloverState = "swapping";
          if (effectiveFailure !== undefined) {
            yield* options.launchHook.reportFailure(options.providerSessionId, effectiveFailure);
          }
          options.launchHook.noteReleaseReason(options.providerSessionId, releaseReason);

          const knownProviderThread = latestProviderThread ?? turn.turnInput.providerThread;
          const knownNativeId = knownProviderThread.nativeThreadRef?.nativeId ?? undefined;
          const canResumeNativeThread =
            knownNativeId !== undefined && threadDisposition !== "broken";
          if (!canResumeNativeThread) {
            turn.originalPromptPersisted = false;
            turn.needsInterruptedContinuationPrompt = false;
          } else {
            if (!promptDropped) {
              turn.originalPromptPersisted = true;
            }
            if (options.driver === "codex" && trigger.kind !== "usage_limit") {
              turn.needsInterruptedContinuationPrompt = true;
            } else if (!promptDropped) {
              turn.needsInterruptedContinuationPrompt = false;
            }
          }
          const replayOriginalPrompt = !canResumeNativeThread || !turn.originalPromptPersisted;
          const resumeNativeThreadId = canResumeNativeThread ? knownNativeId : undefined;
          const resumeItemIdentityVersion =
            knownProviderThread.nativeMetadata?.itemIdentityVersion === 2 ? 2 : undefined;

          yield* tearDownCurrentInner(releaseReason);

          if (closed || turn.userInterruptRequested) {
            yield* finishWithTerminalAndStop({ status: "interrupted" });
            return false;
          }

          // Step 3: Prepare replacement lease and open replacement inner session.
          const opened = yield* raceAbort(
            openGeneration({
              resumeNativeThreadId,
              resumeItemIdentityVersion,
            }),
          );
          if (opened === ABORTED || closed || turn.userInterruptRequested) {
            if (opened !== ABORTED && Exit.isSuccess(opened)) {
              yield* closeScope(opened.value.innerScope, "manual_shutdown");
            }
            yield* finishWithTerminalAndStop({ status: "interrupted" });
            return false;
          }
          if (Exit.isFailure(opened)) {
            const squashed = Cause.squash(opened.cause);
            const noAccount = findLaunchHookNoAvailableAccountError(squashed);
            const failure =
              noAccount !== undefined
                ? launchHookNoAvailableAccountFailure(noAccount, yield* DateTime.now)
                : makeProviderFailure({
                    cause: squashed,
                    class: "provider_error",
                    retryable: true,
                    message: `Launch hook rollover failed to open a replacement ${options.driver} session.`,
                  });
            yield* finishWithTerminalAndStop({ status: "failed", failure });
            return false;
          }

          const next = opened.value;
          generation = next.gen;
          currentInnerScope = next.innerScope;
          currentPrepared = next.prepared;
          currentRuntime = next.runtime;
          lastProviderSessionSnapshot = next.runtime.providerSession;
          pendingRestart = next.consumeBufferedRestart();
          currentForwarderFiber = yield* startForwarder(next.gen, next.runtime);

          // Step 4: Resume (or recreate) the native thread and continue the turn seamlessly inside the same run.
          turn.rolloverCount += 1;
          turn.currentProviderTurnOrdinal += 1;
          turn.currentInnerProviderTurnId = undefined;
          turn.openForegroundItems.clear();
          turn.openStreamingItems.clear();
          turn.pendingRuntimeRequests.clear();
          turn.pendingSteers.clear();
          turn.nativeSubagents.clear();
          turn.heldTerminalProviderTurnEvent = undefined;

          const continueEffect = Effect.gen(function* () {
            let threadForSegment: OrchestrationV2ProviderThread;
            if (!canResumeNativeThread) {
              threadForSegment = yield* next.runtime.ensureThread({
                threadId: turn.turnInput.threadId,
                ...(turn.turnInput.appThread.title == null
                  ? {}
                  : { title: turn.turnInput.appThread.title }),
                modelSelection: turn.turnInput.modelSelection,
                runtimePolicy: turn.turnInput.runtimePolicy,
                providerSessionId: options.providerSessionId,
                existingProviderThread: knownProviderThread,
                ...(threadDisposition === "broken" ? { forceNewNativeThread: true } : {}),
              });
              latestProviderThread = threadForSegment;
              yield* options.launchHook.observeProviderThread(
                options.providerSessionId,
                threadForSegment,
              );
              yield* emitEvent({
                type: "provider_thread.updated",
                driver: options.driver,
                providerThread: threadForSegment,
              });
            } else {
              threadForSegment = yield* next.runtime.resumeThread({
                providerThread: knownProviderThread,
                threadId: turn.turnInput.threadId,
                modelSelection: turn.turnInput.modelSelection,
                runtimePolicy: turn.turnInput.runtimePolicy,
              });
              latestProviderThread = threadForSegment;
              yield* options.launchHook.observeProviderThread(
                options.providerSessionId,
                threadForSegment,
              );
            }

            if (replayOriginalPrompt) {
              yield* next.runtime.startTurn({
                ...turn.turnInput,
                providerThread: threadForSegment,
                providerTurnOrdinal: turn.currentProviderTurnOrdinal,
              });
            } else if (
              next.runtime.resumeTurn !== undefined &&
              !turn.needsInterruptedContinuationPrompt
            ) {
              yield* next.runtime.resumeTurn({
                ...turn.turnInput,
                providerThread: threadForSegment,
                providerTurnOrdinal: turn.currentProviderTurnOrdinal,
                nativeThreadHasTurns: true,
                messageId: turn.turnInput.message.messageId,
              });
            } else {
              const {
                resume: _resume,
                restartContinuationOfRunId: _restartContinuationOfRunId,
                inlineContextLength: _inlineContextLength,
                ...baseTurnInput
              } = turn.turnInput;
              yield* next.runtime.startTurn({
                ...baseTurnInput,
                providerThread: threadForSegment,
                providerTurnOrdinal: turn.currentProviderTurnOrdinal,
                nativeThreadHasTurns: true,
                message: {
                  ...turn.turnInput.message,
                  text: buildLaunchHookRolloverPrompt(stoppedSubagents, {
                    ignoreTurnAbortedNotice: turn.needsInterruptedContinuationPrompt,
                  }),
                  attachments: [],
                },
              });
            }
          });

          const continued = yield* raceAbort(continueEffect);
          if (continued === ABORTED || closed || turn.userInterruptRequested) {
            options.launchHook.noteReleaseReason(options.providerSessionId, "manual_shutdown");
            yield* tearDownCurrentInner("manual_shutdown");
            yield* finishWithTerminalAndStop({ status: "interrupted" });
            return false;
          }
          if (Exit.isFailure(continued)) {
            const squashed = Cause.squash(continued.cause);
            options.launchHook.noteReleaseReason(options.providerSessionId, "runtime_error");
            yield* tearDownCurrentInner("runtime_error");
            yield* finishWithTerminalAndStop({
              status: "failed",
              failure: makeProviderFailure({
                cause: squashed,
                class: "provider_error",
                retryable: true,
                message: `Launch hook rollover failed to resume the ${options.driver} turn.`,
              }),
            });
            return false;
          }

          turn.rolloverState = "idle";
          turn.activeRolloverAbort = undefined;
          return true;
        }),
      );
    });

    // Open initial generation before returning the proxy runtime.
    const initial = yield* openGeneration({
      resumeNativeThreadId: options.initialNativeThreadId,
      resumeItemIdentityVersion: undefined,
    });
    generation = initial.gen;
    currentInnerScope = initial.innerScope;
    currentPrepared = initial.prepared;
    currentRuntime = initial.runtime;
    lastProviderSessionSnapshot = initial.runtime.providerSession;
    pendingRestart = initial.consumeBufferedRestart();
    currentForwarderFiber = yield* startForwarder(initial.gen, initial.runtime);

    yield* Scope.addFinalizer(
      options.sessionScope,
      Effect.gen(function* () {
        closed = true;
        const turn = activeTurn;
        if (turn !== null) {
          if (turn.activeRolloverAbort !== undefined) {
            Deferred.doneUnsafe(turn.activeRolloverAbort, Exit.void);
          }
          yield* stopSafepointWatcher(turn);
          activeTurn = null;
        }
        generation += 1;
        const scopeToClose = currentInnerScope;
        const forwarderToStop = currentForwarderFiber;
        currentInnerScope = null;
        currentPrepared = undefined;
        currentRuntime = null;
        currentForwarderFiber = null;
        if (scopeToClose !== null) {
          yield* closeScope(scopeToClose, "session_closed");
        }
        if (forwarderToStop !== null) {
          yield* Fiber.interrupt(forwarderToStop).pipe(Effect.forkDetach, Effect.asVoid);
        }
        yield* Queue.end(proxyEvents).pipe(Effect.ignore);
      }),
    );

    const requireRuntime = (): Effect.Effect<
      ProviderAdapter.ProviderAdapterSessionRuntime,
      ProviderAdapter.ProviderAdapterSessionStoppedError
    > =>
      Effect.suspend(() =>
        currentRuntime !== null
          ? Effect.succeed(currentRuntime)
          : Effect.fail(
              new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver: options.driver }),
            ),
      );

    const resolveProviderThread = (
      providerThread: OrchestrationV2ProviderThread,
    ): OrchestrationV2ProviderThread =>
      latestProviderThread !== undefined && latestProviderThread.id === providerThread.id
        ? latestProviderThread
        : providerThread;

    const beginTurnTracking = (
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      isCompact: boolean,
      originalPromptPersisted: boolean,
    ): ActiveProxyTurn => {
      latestProviderThread = turnInput.providerThread;
      const turn: ActiveProxyTurn = {
        runId: turnInput.runId,
        attemptId: turnInput.attemptId,
        isCompact,
        turnInput,
        currentProviderTurnOrdinal: turnInput.providerTurnOrdinal,
        currentInnerProviderTurnId: undefined,
        lastForwardedRootProviderTurnId: undefined,
        activeForwardedRootProviderTurn: undefined,
        lastObservedRootProviderTurn: undefined,
        lastObservedRootProviderTurnId: undefined,
        originalPromptPersisted,
        needsInterruptedContinuationPrompt: false,
        knownProviderTurnIds: new Set(),
        openForegroundItems: new Set(),
        openStreamingItems: new Set(),
        pendingRuntimeRequests: new Set(),
        pendingSteers: new Set(),
        nativeSubagents: new Map(),
        heldTerminalProviderTurnEvent: undefined,
        rolloverCount: 0,
        rolloverState: "idle",
        userInterruptRequested: false,
        terminalEmitted: false,
        rolloverInterruptSettled: undefined,
        activeRolloverAbort: undefined,
        activeRolloverDone: undefined,
        safepointWatcherFiber: undefined,
        safepointWakeup: undefined,
      };
      activeTurn = turn;
      return turn;
    };

    const maybeArmSafepointForNewTurn = (turn: ActiveProxyTurn) =>
      hasPendingRestartForCurrentLease() ? ensureSafepointWatcher(turn) : Effect.void;

    const events: Stream.Stream<
      ProviderAdapter.ProviderAdapterEvent,
      ProviderAdapter.ProviderAdapterError
    > = Stream.fromQueue(proxyEvents).pipe(
      Stream.mapEffect((signal) =>
        signal.type === "event" ? Effect.succeed(signal.event) : Effect.failCause(signal.cause),
      ),
    );

    const initialRuntime = initial.runtime;

    return {
      instanceId: initialRuntime.instanceId,
      driver: initialRuntime.driver,
      providerSessionId: initialRuntime.providerSessionId,
      get providerSession() {
        return currentRuntime?.providerSession ?? lastProviderSessionSnapshot;
      },
      ...(initialRuntime.canResumeAfterRestart === undefined
        ? {}
        : {
            get canResumeAfterRestart() {
              return currentRuntime?.canResumeAfterRestart ?? initialRuntime.canResumeAfterRestart;
            },
          }),
      ...(initialRuntime.waitForCloseBeforeReopen === undefined
        ? {}
        : {
            get waitForCloseBeforeReopen() {
              return (
                currentRuntime?.waitForCloseBeforeReopen ?? initialRuntime.waitForCloseBeforeReopen
              );
            },
          }),
      ...(initialRuntime.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: initialRuntime.backgroundTasksEndWithProcess }),
      ...(initialRuntime.reportsSteerAcceptance === undefined
        ? {}
        : { reportsSteerAcceptance: initialRuntime.reportsSteerAcceptance }),
      events,
      hasPendingBackgroundWork: Effect.gen(function* () {
        if (activeTurn !== null && activeTurn.rolloverState !== "idle") return true;
        const runtime = currentRuntime;
        if (runtime?.hasPendingBackgroundWork === undefined) return false;
        return yield* runtime.hasPendingBackgroundWork;
      }),
      ...(initialRuntime.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs: initialRuntime.idleTimeoutMs }),
      ...(initialRuntime.hasRunningDetachedCommand === undefined
        ? {}
        : {
            hasRunningDetachedCommand: Effect.suspend(
              () => currentRuntime?.hasRunningDetachedCommand ?? Effect.succeed(false),
            ),
          }),
      ...(initialRuntime.idlePinState === undefined
        ? {}
        : {
            idlePinState: Effect.suspend(
              () => currentRuntime?.idlePinState ?? Effect.succeed({ active: false }),
            ),
          }),
      ...(initialRuntime.accountChanged === undefined
        ? {}
        : {
            accountChanged: Effect.suspend(
              () => currentRuntime?.accountChanged ?? Effect.succeed(false),
            ),
          }),
      isRolloverSafe: Effect.suspend(() => {
        if (activeTurn === null || activeTurn.rolloverState !== "idle") {
          return Effect.succeed(false);
        }
        return currentRuntime?.isRolloverSafe ?? Effect.succeed(false);
      }),
      ...(initialRuntime.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : {
            hasPendingBackgroundWorkForThread: (providerThread, opts) =>
              Effect.suspend(() => {
                const resolved = resolveProviderThread(providerThread);
                if (
                  activeTurn !== null &&
                  activeTurn.rolloverState !== "idle" &&
                  (resolved.id === activeTurn.turnInput.providerThread.id ||
                    (latestProviderThread !== undefined && resolved.id === latestProviderThread.id))
                ) {
                  return Effect.succeed(true);
                }
                return (
                  currentRuntime?.hasPendingBackgroundWorkForThread?.(resolved, opts) ??
                  Effect.succeed(false)
                );
              }),
          }),
      ...(initialRuntime.getModelContextWindow === undefined
        ? {}
        : {
            getModelContextWindow: (selection, cwd) =>
              currentRuntime?.getModelContextWindow?.(selection, cwd),
          }),
      ...(initialRuntime.canReuseContextUsage === undefined
        ? {}
        : {
            canReuseContextUsage: (previous, next) =>
              currentRuntime?.canReuseContextUsage?.(previous, next) ?? false,
          }),
      ...(initialRuntime.nativeTurnKept === undefined
        ? {}
        : {
            nativeTurnKept: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.nativeTurnKept === undefined
                    ? Effect.succeed(true)
                    : runtime.nativeTurnKept(input),
                ),
              ),
          }),
      ...(initialRuntime.normalizeThreadLoadModelSelection === undefined
        ? {}
        : {
            normalizeThreadLoadModelSelection: (selection) =>
              currentRuntime?.normalizeThreadLoadModelSelection?.(selection) ?? selection,
          }),
      ensureThread: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => runtime.ensureThread(input)),
          Effect.tap((providerThread) =>
            Effect.sync(() => {
              if (providerThread.ownerNodeId === null) {
                latestProviderThread = providerThread;
              }
            }).pipe(
              Effect.andThen(
                options.launchHook.observeProviderThread(options.providerSessionId, providerThread),
              ),
            ),
          ),
        ),
      resumeThread: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => runtime.resumeThread(input)),
          Effect.tap((providerThread) =>
            Effect.sync(() => {
              if (providerThread.ownerNodeId === null) {
                latestProviderThread = providerThread;
              }
            }).pipe(
              Effect.andThen(
                options.launchHook.observeProviderThread(options.providerSessionId, providerThread),
              ),
            ),
          ),
        ),
      ...(initialRuntime.injectHistory === undefined
        ? {}
        : {
            injectHistory: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.injectHistory === undefined
                    ? Effect.succeed(false)
                    : runtime.injectHistory(input),
                ),
              ),
          }),
      startTurn: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => {
            const turn = beginTurnTracking(input, isCompactTurnText(input.message.text), false);
            return options.launchHook
              .observeProviderThread(options.providerSessionId, input.providerThread)
              .pipe(
                Effect.andThen(runtime.startTurn(input)),
                Effect.tap(() => maybeArmSafepointForNewTurn(turn)),
                Effect.onError(() => clearActiveTurn(turn)),
              );
          }),
        ),
      ...(initialRuntime.resumeTurn === undefined
        ? {}
        : {
            resumeTurn: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) => {
                  if (runtime.resumeTurn === undefined) {
                    return Effect.fail(
                      new ProviderAdapter.ProviderResumeUnsupportedError({
                        driver: options.driver,
                        providerThreadId: input.providerThread.id,
                      }),
                    );
                  }
                  const turn = beginTurnTracking(
                    ProviderAdapter.resumeTurnInput(input),
                    false,
                    true,
                  );
                  return options.launchHook
                    .observeProviderThread(options.providerSessionId, input.providerThread)
                    .pipe(
                      Effect.andThen(runtime.resumeTurn(input)),
                      Effect.tap(() => maybeArmSafepointForNewTurn(turn)),
                      Effect.onError(() => clearActiveTurn(turn)),
                    );
                }),
              ),
          }),
      ...(initialRuntime.compactThread === undefined
        ? {}
        : {
            compactThread: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) => {
                  if (runtime.compactThread === undefined) {
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: options.driver,
                        detail: `Provider ${options.driver} does not support thread compaction.`,
                      }),
                    );
                  }
                  const turn = beginTurnTracking(input, true, false);
                  return runtime
                    .compactThread(input)
                    .pipe(Effect.onError(() => clearActiveTurn(turn)));
                }),
              ),
          }),
      steerTurn: Effect.fn("launchHook.steerTurn")(function* (
        input: ProviderAdapter.ProviderAdapterSteerInput,
      ) {
        const turn = activeTurn;
        if (turn !== null && turn.rolloverState !== "idle") {
          return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver: options.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: input.providerTurnId,
          });
        }
        const runtime = yield* requireRuntime();
        const targetsActiveTurn =
          turn !== null &&
          (turn.knownProviderTurnIds.has(input.providerTurnId) ||
            input.providerThread.id === turn.turnInput.providerThread.id ||
            (latestProviderThread !== undefined &&
              input.providerThread.id === latestProviderThread.id));
        const mappedTurnId =
          targetsActiveTurn && turn.currentInnerProviderTurnId !== undefined
            ? turn.currentInnerProviderTurnId
            : input.providerTurnId;
        const mappedThread = targetsActiveTurn
          ? (latestProviderThread ?? input.providerThread)
          : resolveProviderThread(input.providerThread);
        yield* runtime.steerTurn({
          ...input,
          providerThread: mappedThread,
          providerTurnId: mappedTurnId,
        });
      }),
      interruptTurn: Effect.fn("launchHook.interruptTurn")(function* (
        input: ProviderAdapter.ProviderAdapterInterruptInput,
      ) {
        const turn = activeTurn;
        const targetsActiveTurn =
          turn !== null &&
          (turn.knownProviderTurnIds.has(input.providerTurnId) ||
            input.providerThread.id === turn.turnInput.providerThread.id ||
            (latestProviderThread !== undefined &&
              input.providerThread.id === latestProviderThread.id));
        if (targetsActiveTurn) {
          turn.userInterruptRequested = true;
          if (turn.activeRolloverAbort !== undefined) {
            Deferred.doneUnsafe(turn.activeRolloverAbort, Exit.void);
          }
          if (turn.activeRolloverDone !== undefined || turn.rolloverState !== "idle") {
            const done = turn.activeRolloverDone;
            yield* (
              done !== undefined ? Deferred.await(done) : rotationPermit.withPermit(Effect.void)
            ).pipe(Effect.timeoutOption(Duration.millis(interruptTimeoutMs)), Effect.ignore);
            return;
          }
        }
        const runtime = yield* requireRuntime();
        const mappedTurnId =
          targetsActiveTurn && turn.currentInnerProviderTurnId !== undefined
            ? turn.currentInnerProviderTurnId
            : input.providerTurnId;
        const mappedThread =
          targetsActiveTurn && latestProviderThread !== undefined
            ? latestProviderThread
            : input.providerThread;
        yield* runtime.interruptTurn({
          ...input,
          providerThread: mappedThread,
          providerTurnId: mappedTurnId,
        });
      }),
      ...(initialRuntime.applyModelSelection === undefined
        ? {}
        : {
            applyModelSelection: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.applyModelSelection === undefined
                    ? Effect.void
                    : runtime.applyModelSelection({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.applyThreadTitle === undefined
        ? {}
        : {
            applyThreadTitle: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.applyThreadTitle === undefined
                    ? Effect.void
                    : runtime.applyThreadTitle({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.stopTask === undefined
        ? {}
        : {
            stopTask: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.stopTask === undefined
                    ? Effect.void
                    : runtime.stopTask({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.awaitBackgroundTasks === undefined
        ? {}
        : {
            awaitBackgroundTasks: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.awaitBackgroundTasks === undefined
                    ? Effect.succeed({ matched: [] })
                    : runtime.awaitBackgroundTasks({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.stopSubagent === undefined
        ? {}
        : {
            stopSubagent: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.stopSubagent === undefined
                    ? Effect.void
                    : runtime.stopSubagent({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.unloadThread === undefined
        ? {}
        : {
            unloadThread: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.unloadThread === undefined
                    ? Effect.void
                    : runtime.unloadThread({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      respondToRuntimeRequest: (input) =>
        requireRuntime().pipe(Effect.flatMap((runtime) => runtime.respondToRuntimeRequest(input))),
      readThreadSnapshot: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) =>
            runtime.readThreadSnapshot({
              ...input,
              providerThread: resolveProviderThread(input.providerThread),
            }),
          ),
        ),
      ...(initialRuntime.uploadFeedback === undefined
        ? {}
        : {
            uploadFeedback: (input) =>
              requireRuntime().pipe(
                Effect.flatMap((runtime) =>
                  runtime.uploadFeedback === undefined
                    ? Effect.fail(
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: options.driver,
                          detail: `Provider ${options.driver} does not support feedback uploads.`,
                        }),
                      )
                    : runtime.uploadFeedback({
                        ...input,
                        providerThread: resolveProviderThread(input.providerThread),
                      }),
                ),
              ),
          }),
      ...(initialRuntime.mcpApps === undefined
        ? {}
        : {
            mcpApps: {
              listTools: (input) =>
                requireRuntime().pipe(
                  Effect.flatMap((runtime) =>
                    runtime.mcpApps === undefined
                      ? Effect.succeed([])
                      : runtime.mcpApps.listTools({
                          ...input,
                          providerThread: resolveProviderThread(input.providerThread),
                        }),
                  ),
                ),
              callTool: (input) =>
                requireRuntime().pipe(
                  Effect.flatMap((runtime) =>
                    runtime.mcpApps === undefined
                      ? Effect.fail(
                          new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: options.driver,
                            detail: `Provider ${options.driver} does not support MCP apps.`,
                          }),
                        )
                      : runtime.mcpApps.callTool({
                          ...input,
                          providerThread: resolveProviderThread(input.providerThread),
                        }),
                  ),
                ),
              readResource: (input) =>
                requireRuntime().pipe(
                  Effect.flatMap((runtime) =>
                    runtime.mcpApps === undefined
                      ? Effect.fail(
                          new ProviderAdapter.ProviderAdapterProtocolError({
                            driver: options.driver,
                            detail: `Provider ${options.driver} does not support MCP apps.`,
                          }),
                        )
                      : runtime.mcpApps.readResource({
                          ...input,
                          providerThread: resolveProviderThread(input.providerThread),
                        }),
                  ),
                ),
            },
          }),
      ...(initialRuntime.mcpSignIn === undefined
        ? {}
        : {
            mcpSignIn: {
              start: (input) =>
                requireRuntime().pipe(
                  Effect.flatMap((runtime) =>
                    runtime.mcpSignIn === undefined
                      ? Effect.succeed({ authorizationUrl: null })
                      : runtime.mcpSignIn.start({
                          ...input,
                          providerThread: resolveProviderThread(input.providerThread),
                        }),
                  ),
                ),
              complete: (input) =>
                requireRuntime().pipe(
                  Effect.flatMap((runtime) =>
                    runtime.mcpSignIn === undefined
                      ? Effect.void
                      : runtime.mcpSignIn.complete({
                          ...input,
                          providerThread: resolveProviderThread(input.providerThread),
                        }),
                  ),
                ),
            },
          }),
      rollbackThread: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) =>
            runtime.rollbackThread({
              ...input,
              providerThread: resolveProviderThread(input.providerThread),
            }),
          ),
        ),
      forkThread: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) =>
            runtime.forkThread({
              ...input,
              sourceProviderThread: resolveProviderThread(input.sourceProviderThread),
            }),
          ),
          Effect.tap((providerThread) =>
            Effect.sync(() => {
              if (
                providerThread.ownerNodeId === null &&
                (latestProviderThread === undefined ||
                  latestProviderThread.id === providerThread.id)
              ) {
                latestProviderThread = providerThread;
              }
            }).pipe(
              Effect.andThen(
                options.launchHook.observeProviderThread(options.providerSessionId, providerThread),
              ),
            ),
          ),
        ),
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
  },
);
