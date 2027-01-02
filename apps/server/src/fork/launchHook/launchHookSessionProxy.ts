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
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  findLaunchHookNoAvailableAccountError,
  launchHookNoAvailableAccountFailure,
  LaunchHookCommandError,
  mapDriverToLaunchHookProvider,
  type LaunchHookError,
  type LaunchHookPreparedSession,
} from "./launchHook.ts";
import type { LaunchHookCoordinator, LaunchHookRestartRequiredEvent } from "./launchHookWatch.ts";

export const MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN = 3;
const LAUNCH_HOOK_ROLLOVER_SAFEPOINT_POLL_MS = 1_000;
const LAUNCH_HOOK_ROLLOVER_INTERRUPT_TIMEOUT_MS = 10_000;
const LAUNCH_HOOK_USER_STOP_GRACE_MS = 500;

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

interface StoppedLaunchHookSubagent {
  readonly nativeTaskId: string;
  readonly title: string | null;
}

interface BuildLaunchHookRolloverPromptOptions {
  readonly ignoreTurnAbortedNotice?: boolean;
}

function buildLaunchHookRolloverPrompt(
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

type Step4Signal =
  | {
      readonly _tag: "usage_limit";
      readonly trigger: Extract<RotationTrigger, { readonly kind: "usage_limit" }>;
    }
  | { readonly _tag: "stream_closed" };

interface Step4State {
  readonly expectedGeneration: number;
  readonly signal: Deferred.Deferred<Step4Signal>;
  usageLimitDeferred: boolean;
}

type RolloverPhase =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "interrupting";
      readonly fromGeneration: number;
      readonly settled: Deferred.Deferred<RolloverInterruptOutcome>;
      readonly abort: Deferred.Deferred<void>;
      readonly done: Deferred.Deferred<void>;
    }
  | {
      readonly _tag: "swapping";
      readonly fromGeneration: number;
      readonly abort: Deferred.Deferred<void>;
      readonly done: Deferred.Deferred<void>;
      readonly step4?: Step4State;
    };

const IDLE_ROLLOVER: RolloverPhase = { _tag: "idle" };

interface InnerGeneration {
  readonly innerScope: Scope.Closeable;
  readonly prepared: LaunchHookPreparedSession | undefined;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly forwarder: Fiber.Fiber<void, never>;
}

interface ActiveProxyTurn {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly isCompact: boolean;
  readonly startedViaResume: boolean;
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
  rollover: RolloverPhase;
  turnStartCompleted: boolean;
  readonly startSettled: Deferred.Deferred<void>;
  userInterruptRequested: boolean;
  terminalEmitted: boolean;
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
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined;
  readonly cwd: string;
  readonly initialNativeThreadId?: string | undefined;
  readonly openInnerSession: (input: {
    readonly innerScope: Scope.Scope;
    readonly launchHookSession: LaunchHookPreparedSession | undefined;
    readonly resumeNativeThreadId: string | undefined;
    readonly resumeItemIdentityVersion: 2 | undefined;
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterSessionRuntime, EOpen>;
  readonly closeInnerScope?: (
    innerScope: Scope.Closeable,
    reason: string,
  ) => Effect.Effect<unknown>;
  readonly safepointPollMs?: number | undefined;
  readonly interruptTimeoutMs?: number | undefined;
}

const ABORTED = Symbol("launch-hook-rollover-aborted");

function mergePendingRestart(
  existing: LaunchHookRestartRequiredEvent | undefined,
  incoming: LaunchHookRestartRequiredEvent,
): LaunchHookRestartRequiredEvent {
  if (
    existing === undefined ||
    existing.leaseId !== incoming.leaseId ||
    existing.leaseEpoch !== incoming.leaseEpoch
  ) {
    return incoming;
  }
  return {
    ...incoming,
    deadlineAtMs:
      existing.deadlineAtMs === undefined
        ? incoming.deadlineAtMs
        : incoming.deadlineAtMs === undefined
          ? existing.deadlineAtMs
          : Math.min(existing.deadlineAtMs, incoming.deadlineAtMs),
  };
}

function matchesLease(
  event: LaunchHookRestartRequiredEvent | undefined,
  prepared: LaunchHookPreparedSession | undefined,
): event is LaunchHookRestartRequiredEvent {
  return (
    event !== undefined &&
    prepared !== undefined &&
    event.leaseId === prepared.leaseId &&
    event.leaseEpoch === prepared.leaseEpoch
  );
}

/**
 * Members a hooked session must not offer. A prepared copy lives in one lease's config directory, so
 * a rollover would lose it, and a leased account is not the local login that usage reports check.
 */
type UnforwardedMember =
  | "subscribeEvents"
  | "isUsageLoginCurrent"
  | "usageLoginForEvent"
  | "isRolloverSafe"
  | "prepareCompaction"
  | "applyPreparedCompaction"
  | "discardPreparedCompaction"
  | "compactionThreshold"
  | "compactionRequiresUnpinnedHead";

/** Every other member is required, so one that is added later does not compile until it is handled. */
type ForwardedRuntime = Required<
  Omit<ProviderAdapter.ProviderAdapterSessionRuntime, UnforwardedMember>
>;

/** Callers read an absent member as "not supported", so the proxy offers only what the provider has. */
const supportedMembers = (
  forwarded: ForwardedRuntime,
  provider: ProviderAdapter.ProviderAdapterSessionRuntime,
): ProviderAdapter.ProviderAdapterSessionRuntime => {
  const members: Partial<ForwardedRuntime> = forwarded;
  for (const key of Object.keys(forwarded) as Array<keyof ForwardedRuntime>) {
    // The proxy answers this from its own rollover state.
    if (key === "hasPendingBackgroundWork") continue;
    if (provider[key] === undefined) delete members[key];
  }
  return forwarded;
};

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
        modelSelection: options.modelSelection,
        ...(options.runtimePolicy === undefined ? {} : { runtimePolicy: options.runtimePolicy }),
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
    let current: InnerGeneration | null = null;
    let lastProviderSessionSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"];
    let latestProcessExit: Effect.Effect<void> | undefined = undefined;
    let latestProviderThread: OrchestrationV2ProviderThread | undefined = undefined;
    let pendingRestart: LaunchHookRestartRequiredEvent | undefined = undefined;
    let pendingDeadline: LaunchHookRestartRequiredEvent | undefined = undefined;
    let activeTurn: ActiveProxyTurn | null = null;

    const currentPrepared = () => current?.prepared;
    const currentRuntime = () => current?.runtime ?? null;
    const hasPendingRestartForCurrentLease = () => matchesLease(pendingRestart, currentPrepared());
    const isRolloverActive = (turn: ActiveProxyTurn | null = activeTurn) =>
      turn !== null && turn.rollover._tag !== "idle";
    const step4ForGeneration = (
      turn: ActiveProxyTurn | null,
      gen: number,
    ): Step4State | undefined =>
      turn !== null &&
      turn.rollover._tag === "swapping" &&
      turn.rollover.step4?.expectedGeneration === gen
        ? turn.rollover.step4
        : undefined;
    const isRolloverSuppressingGeneration = (turn: ActiveProxyTurn | null, gen: number) =>
      turn !== null &&
      ((turn.rollover._tag !== "idle" && turn.rollover.fromGeneration === gen) ||
        step4ForGeneration(turn, gen)?.usageLimitDeferred === true);

    const endOrFailProxyStream = (
      exit: Exit.Exit<void, ProviderAdapter.ProviderAdapterError>,
    ): Effect.Effect<void> =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.sync(() => {
            Queue.offerUnsafe(proxyEvents, { type: "fail", cause: exit.cause });
          })
        : Queue.end(proxyEvents).pipe(Effect.ignore);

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
        Deferred.doneUnsafe(turn.startSettled, Exit.void);
        return stopSafepointWatcher(turn);
      });

    const retireActiveForwardedRootProviderTurn = Effect.fnUntraced(function* (
      turn: ActiveProxyTurn,
      excludeProviderTurnId: ProviderTurnId | undefined,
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
          status: "interrupted",
          completedAt: prev.completedAt ?? now,
        },
      });
    });

    const flushHeldTerminalProviderTurn = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      const held = turn.heldTerminalProviderTurnEvent;
      turn.heldTerminalProviderTurnEvent = undefined;
      if (held === undefined) return;
      yield* retireActiveForwardedRootProviderTurn(turn, held.providerTurn.id);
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
            readonly threadDisposition?: "reusable" | "broken" | undefined;
          },
    ) {
      if (turn.terminalEmitted) return;
      turn.terminalEmitted = true;
      const providerTurnId = resolveTerminalProviderTurnId(turn);
      const providerThreadId = (latestProviderThread ?? turn.turnInput.providerThread).id;
      const runOrdinal = PositiveInt.make(Math.max(1, turn.turnInput.runOrdinal));
      if (providerTurnId !== undefined) {
        yield* retireActiveForwardedRootProviderTurn(turn, providerTurnId);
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
            threadDisposition: outcome.threadDisposition ?? "reusable",
          });
        }
      }
      yield* clearActiveTurn(turn);
    });

    const canRolloverTurn = (turn: ActiveProxyTurn | null): turn is ActiveProxyTurn =>
      !closed &&
      turn !== null &&
      activeTurn === turn &&
      turn.turnStartCompleted &&
      !turn.isCompact &&
      !turn.userInterruptRequested &&
      !turn.terminalEmitted &&
      turn.rollover._tag === "idle" &&
      turn.rolloverCount < MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN &&
      currentRuntime()?.isRolloverSafe !== undefined;

    const isSafepointReady = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      if (!canRolloverTurn(turn) || turn.currentInnerProviderTurnId === undefined) {
        return false;
      }
      const runtime = currentRuntime();
      if (
        runtime?.isRolloverSafe === undefined ||
        !matchesLease(pendingRestart, currentPrepared())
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
      return yield* runtime.isRolloverSafe.pipe(Effect.catchCause(() => Effect.succeed(false)));
    });

    const wakeSafepointWatcher = (turn: ActiveProxyTurn) => {
      if (turn.safepointWakeup !== undefined) {
        Queue.offerUnsafe(turn.safepointWakeup, undefined);
      }
    };

    const drainPendingDeadline = (turn: ActiveProxyTurn): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (!canRolloverTurn(turn) || !matchesLease(pendingDeadline, currentPrepared())) {
          return Effect.succeed(false);
        }
        const deadline = pendingDeadline;
        pendingDeadline = undefined;
        return startRotation(turn, generation, {
          kind: "restart_deadline",
          reason: deadline.reason,
        });
      });

    const ensureSafepointWatcher = Effect.fnUntraced(function* (turn: ActiveProxyTurn) {
      const wakeup = turn.safepointWakeup ?? (yield* Queue.unbounded<void>());
      if (!canRolloverTurn(turn)) {
        return;
      }
      if (turn.safepointWakeup !== undefined) {
        wakeSafepointWatcher(turn);
        return;
      }
      turn.safepointWakeup = wakeup;
      let deadlineWaitStartMs: number | undefined = undefined;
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
          const deadlineDue = matchesLease(pendingDeadline, currentPrepared());
          const restart = pendingRestart;
          const hasRestart = matchesLease(restart, currentPrepared());
          const currentGen = generation;
          if (!hasRestart && !deadlineDue) {
            return;
          }
          if (deadlineDue && turn.rollover._tag === "idle") {
            if (turn.currentInnerProviderTurnId !== undefined) {
              if (yield* drainPendingDeadline(turn)) return;
            } else {
              const nowMs = yield* Clock.currentTimeMillis;
              deadlineWaitStartMs ??= nowMs;
              if (nowMs - deadlineWaitStartMs >= interruptTimeoutMs) {
                if (yield* drainPendingDeadline(turn)) return;
              }
            }
          } else {
            deadlineWaitStartMs = undefined;
          }
          if (hasRestart && turn.rollover._tag === "idle" && (yield* isSafepointReady(turn))) {
            if (currentGen !== generation) continue;
            const started = yield* startRotation(turn, currentGen, {
              kind: "restart_graceful",
              reason: restart.reason,
            });
            if (started) return;
          }
          yield* Queue.take(wakeup).pipe(
            Effect.timeoutOption(Duration.millis(safepointPollMs)),
            Effect.ignore,
          );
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

    const schedulePendingRollover = (turn: ActiveProxyTurn): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (!canRolloverTurn(turn)) {
          return Effect.succeed(false);
        }
        if (matchesLease(pendingDeadline, currentPrepared())) {
          return turn.currentInnerProviderTurnId !== undefined
            ? drainPendingDeadline(turn)
            : ensureSafepointWatcher(turn).pipe(Effect.as(true));
        }
        if (hasPendingRestartForCurrentLease()) {
          return ensureSafepointWatcher(turn).pipe(Effect.as(false));
        }
        return Effect.succeed(false);
      });

    const handleRestartRequired = Effect.fnUntraced(function* (
      expectedGeneration: number,
      event: LaunchHookRestartRequiredEvent,
    ) {
      if (closed || expectedGeneration !== generation || !matchesLease(event, currentPrepared())) {
        return;
      }
      pendingRestart = mergePendingRestart(pendingRestart, event);
      const turn = activeTurn;
      if (turn !== null) {
        yield* schedulePendingRollover(turn);
      }
    });

    const handleRestartDeadline = Effect.fnUntraced(function* (
      expectedGeneration: number,
      event: LaunchHookRestartRequiredEvent,
    ): Effect.fn.Return<boolean> {
      const checkGeneration = (): boolean | undefined => {
        if (closed || expectedGeneration < generation) return true;
        if (expectedGeneration > generation) return false;
        if (!matchesLease(event, currentPrepared())) return true;
        return undefined;
      };
      const initialCheck = checkGeneration();
      if (initialCheck !== undefined) return initialCheck;
      const turn = activeTurn;
      if (
        turn === null ||
        turn.terminalEmitted ||
        turn.isCompact ||
        turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN ||
        currentRuntime()?.isRolloverSafe === undefined
      ) {
        return false;
      }
      if (!turn.turnStartCompleted) {
        yield* Deferred.await(turn.startSettled).pipe(
          Effect.timeoutOption(Duration.millis(interruptTimeoutMs)),
        );
        const afterWait = checkGeneration();
        if (afterWait !== undefined) return afterWait;
        if (
          activeTurn !== turn ||
          !turn.turnStartCompleted ||
          turn.terminalEmitted ||
          turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN ||
          currentRuntime()?.isRolloverSafe === undefined
        ) {
          return false;
        }
      }
      if (turn.rollover._tag !== "idle") {
        // Already rotating out this exact generation: no extra work needed.
        if (turn.rollover.fromGeneration === expectedGeneration) {
          return true;
        }
        // New generation is still completing Step 4 continuation: record deadline and act right after.
        pendingDeadline = event;
        return true;
      }
      if (turn.userInterruptRequested) {
        return false;
      }
      pendingDeadline = event;
      return yield* schedulePendingRollover(turn);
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
              isRolloverSuppressingGeneration(activeTurn, gen) &&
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
          if (
            options.driver === "antigravity" &&
            (hasPendingRestartForCurrentLease() || isRolloverSuppressingGeneration(turn, gen)) &&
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
                yield* retireActiveForwardedRootProviderTurn(turn, event.providerTurn.id);
                turn.currentInnerProviderTurnId = event.providerTurn.id;
                turn.lastForwardedRootProviderTurnId = event.providerTurn.id;
                turn.activeForwardedRootProviderTurn = event.providerTurn;
                yield* emitEvent(event);
                if (yield* drainPendingDeadline(turn)) return;
                wakeSafepointWatcher(turn);
                return;
              }
              if (
                event.providerTurn.status === "failed" ||
                ((event.providerTurn.status === "interrupted" ||
                  event.providerTurn.status === "cancelled") &&
                  turn.rollover._tag === "interrupting" &&
                  turn.rollover.fromGeneration === gen)
              ) {
                // Hold terminal provider_turn.updated until turn.terminal clarifies whether we roll over.
                turn.heldTerminalProviderTurnEvent = event;
                return;
              }
              yield* retireActiveForwardedRootProviderTurn(turn, event.providerTurn.id);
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

            const emitRootTerminal = Effect.gen(function* () {
              turn.terminalEmitted = true;
              yield* flushHeldTerminalProviderTurn(turn);
              yield* retireActiveForwardedRootProviderTurn(turn, event.providerTurnId);
              yield* emitEvent(event);
              yield* clearActiveTurn(turn);
            });

            if (turn.rollover._tag === "interrupting" && turn.rollover.fromGeneration === gen) {
              const { settled } = turn.rollover;
              if (event.status === "completed") {
                yield* emitRootTerminal;
                Deferred.doneUnsafe(settled, Exit.succeed({ _tag: "completed" }));
                return;
              }
              if (turn.userInterruptRequested) {
                yield* emitRootTerminal;
                Deferred.doneUnsafe(settled, Exit.succeed({ _tag: "user_interrupted" }));
                return;
              }
              discardHeldTerminalProviderTurnForRollover(turn);
              Deferred.doneUnsafe(settled, Exit.succeed({ _tag: "settled", event }));
              return;
            }

            const hasKnownNativeId =
              (latestProviderThread ?? turn.turnInput.providerThread).nativeThreadRef?.nativeId !=
              null;
            const cannotReplayBrokenResume =
              turn.startedViaResume && (event.threadDisposition === "broken" || !hasKnownNativeId);

            const eligibleForUsageLimitRollover =
              !turn.isCompact &&
              !turn.userInterruptRequested &&
              !cannotReplayBrokenResume &&
              turn.rolloverCount < MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN &&
              event.status === "failed" &&
              event.failure.class === "usage_limit" &&
              event.failure.code !== "no_available_account";

            if (eligibleForUsageLimitRollover && turn.rollover._tag === "idle") {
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

            const step4 = step4ForGeneration(turn, gen);
            if (eligibleForUsageLimitRollover && step4 !== undefined && !step4.usageLimitDeferred) {
              step4.usageLimitDeferred = true;
              discardHeldTerminalProviderTurnForRollover(turn);
              Deferred.doneUnsafe(
                step4.signal,
                Exit.succeed({
                  _tag: "usage_limit",
                  trigger: {
                    kind: "usage_limit",
                    failure: event.failure,
                    promptDropped: event.promptDropped === true,
                    threadDisposition: event.threadDisposition,
                  },
                }),
              );
              return;
            }

            yield* emitRootTerminal;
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
            if (
              turn !== null &&
              turn.rollover._tag === "swapping" &&
              turn.rollover.fromGeneration === gen
            ) {
              return;
            }
            const step4 = step4ForGeneration(turn, gen);
            if (step4?.usageLimitDeferred === true) {
              return;
            }
            if (
              turn !== null &&
              turn.rollover._tag === "interrupting" &&
              turn.rollover.fromGeneration === gen
            ) {
              Deferred.doneUnsafe(turn.rollover.settled, Exit.succeed({ _tag: "stream_closed" }));
              return;
            }
            if (turn !== null) {
              yield* flushHeldTerminalProviderTurn(turn);
              yield* clearActiveTurn(turn);
            }
            yield* endOrFailProxyStream(exit);
            if (step4 !== undefined) {
              Deferred.doneUnsafe(step4.signal, Exit.succeed({ _tag: "stream_closed" }));
            }
          }),
        ),
      );
      return yield* Effect.forkIn(forwarder, options.sessionScope);
    });

    const openGeneration = Effect.fnUntraced(function* (input: {
      readonly resumeNativeThreadId: string | undefined;
      readonly resumeItemIdentityVersion: 2 | undefined;
      readonly modelSelection?: ModelSelection | undefined;
      readonly cwd?: string | undefined;
      readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined;
    }): Effect.fn.Return<
      {
        readonly gen: number;
        readonly innerScope: Scope.Closeable;
        readonly prepared: LaunchHookPreparedSession | undefined;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly consumeBufferedRestart: () => LaunchHookRestartRequiredEvent | undefined;
        readonly consumeBufferedDeadline: () => LaunchHookRestartRequiredEvent | undefined;
      },
      LaunchHookError | EOpen
    > {
      const nextGen = generation + 1;
      const innerScope = yield* Scope.fork(options.sessionScope);
      let bufferedRestart: LaunchHookRestartRequiredEvent | undefined = undefined;
      let bufferedDeadline: LaunchHookRestartRequiredEvent | undefined = undefined;
      const effectiveModelSelection = input.modelSelection ?? options.modelSelection;
      const effectiveCwd = input.cwd ?? options.cwd;
      const effectiveRuntimePolicy = input.runtimePolicy ?? options.runtimePolicy;

      return yield* Effect.gen(function* () {
        const prepared = yield* options.launchHook.prepareForSession({
          providerSessionId: options.providerSessionId,
          threadId: options.threadId,
          driver: options.driver,
          modelSelection: effectiveModelSelection,
          cwd: effectiveCwd,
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
          onRestartDeadline: (event) =>
            Effect.suspend(() => {
              if (closed || generation > nextGen) return Effect.succeed(true);
              if (generation === nextGen) {
                return handleRestartDeadline(nextGen, event);
              }
              const turn = activeTurn;
              if (
                turn !== null &&
                (turn.terminalEmitted ||
                  turn.isCompact ||
                  turn.rolloverCount + 1 >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN)
              ) {
                return Effect.succeed(false);
              }
              bufferedDeadline = event;
              return Effect.succeed(true);
            }),
        });
        const runtime = yield* options.openInnerSession({
          innerScope,
          launchHookSession: prepared,
          resumeNativeThreadId: input.resumeNativeThreadId,
          resumeItemIdentityVersion: input.resumeItemIdentityVersion,
          modelSelection: effectiveModelSelection,
          ...(effectiveRuntimePolicy === undefined
            ? {}
            : { runtimePolicy: effectiveRuntimePolicy }),
        });
        const consumeBufferedRestart = (): LaunchHookRestartRequiredEvent | undefined => {
          const buffered = bufferedRestart;
          bufferedRestart = undefined;
          return matchesLease(buffered, prepared) ? buffered : undefined;
        };
        const consumeBufferedDeadline = (): LaunchHookRestartRequiredEvent | undefined => {
          const buffered = bufferedDeadline;
          bufferedDeadline = undefined;
          return matchesLease(buffered, prepared) ? buffered : undefined;
        };
        return {
          gen: nextGen,
          innerScope,
          prepared,
          runtime,
          consumeBufferedRestart,
          consumeBufferedDeadline,
        };
      }).pipe(Effect.onError(() => closeScope(innerScope, "open_failed")));
    });

    const installGeneration = Effect.fnUntraced(function* (
      opened: Effect.Success<ReturnType<typeof openGeneration>>,
    ) {
      generation = opened.gen;
      lastProviderSessionSnapshot = opened.runtime.providerSession;
      latestProcessExit = opened.runtime.processExit;
      pendingRestart = opened.consumeBufferedRestart();
      pendingDeadline = opened.consumeBufferedDeadline();
      const forwarder = yield* startForwarder(opened.gen, opened.runtime);
      current = {
        innerScope: opened.innerScope,
        prepared: opened.prepared,
        runtime: opened.runtime,
        forwarder,
      };
    });

    const tearDownCurrentInner = Effect.fnUntraced(function* (reason: string) {
      generation += 1;
      const prev = current;
      current = null;
      pendingRestart = undefined;
      pendingDeadline = undefined;
      if (prev !== null) {
        yield* closeScope(prev.innerScope, reason);
        yield* Fiber.interrupt(prev.forwarder).pipe(Effect.forkDetach, Effect.asVoid);
      }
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
          turn.rollover._tag !== "idle"
        ) {
          return Effect.succeed(false);
        }
        // Claim the rotation synchronously before forking so racing triggers cannot queue twice.
        const abort = Deferred.makeUnsafe<void>();
        const done = Deferred.makeUnsafe<void>();
        const phase: RolloverPhase =
          trigger.kind === "usage_limit"
            ? { _tag: "swapping", fromGeneration: expectedGeneration, abort, done }
            : {
                _tag: "interrupting",
                fromGeneration: expectedGeneration,
                settled: Deferred.makeUnsafe<RolloverInterruptOutcome>(),
                abort,
                done,
              };
        turn.rollover = phase;
        return stopSafepointWatcher(turn).pipe(
          Effect.andThen(
            Effect.forkIn(
              executeRotation(turn, expectedGeneration, trigger, phase).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (turn.rollover._tag !== "idle" && turn.rollover.done === done) {
                      turn.rollover = IDLE_ROLLOVER;
                    }
                    Deferred.doneUnsafe(done, Exit.void);
                  }),
                ),
                Effect.flatMap((ok) =>
                  ok ? schedulePendingRollover(turn).pipe(Effect.asVoid) : Effect.void,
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
      initialExpectedGeneration: number,
      initialTrigger: RotationTrigger,
      initialPhaseArg: Exclude<RolloverPhase, { readonly _tag: "idle" }>,
    ): Effect.fn.Return<boolean> {
      return yield* rotationPermit.withPermit(
        Effect.gen(function* () {
          let expectedGeneration = initialExpectedGeneration;
          let trigger = initialTrigger;
          let initialPhase = initialPhaseArg;

          while (true) {
            if (
              closed ||
              activeTurn !== turn ||
              turn.terminalEmitted ||
              expectedGeneration !== generation ||
              turn.rolloverCount >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN
            ) {
              return false;
            }

            const finishWithTerminalAndStop = Effect.fnUntraced(function* (
              outcome:
                | { readonly status: "interrupted" }
                | {
                    readonly status: "failed";
                    readonly failure: OrchestrationV2ProviderFailure;
                    readonly threadDisposition?: "reusable" | "broken" | undefined;
                  },
            ) {
              yield* emitSyntheticTerminal(turn, outcome);
              yield* endProxyStreamWithStoppedSession();
            });

            if (
              (turn.userInterruptRequested || (yield* Deferred.isDone(initialPhase.abort))) &&
              trigger.kind === "usage_limit"
            ) {
              yield* options.launchHook.reportFailure(options.providerSessionId, trigger.failure);
              options.launchHook.noteReleaseReason(options.providerSessionId, "quota_exhausted");
              yield* tearDownCurrentInner("quota_exhausted");
              yield* finishWithTerminalAndStop({ status: "interrupted" });
              return false;
            }

            yield* stopSafepointWatcher(turn);

            const raceAbort = <A, E>(
              effect: Effect.Effect<A, E>,
            ): Effect.Effect<typeof ABORTED | Exit.Exit<A, E>> =>
              Effect.raceFirst(
                Effect.exit(effect),
                Deferred.await(initialPhase.abort).pipe(Effect.as(ABORTED)),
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
            let settledFailure: OrchestrationV2ProviderFailure | undefined = effectiveFailure;
            let promptDropped =
              trigger.kind === "usage_limit"
                ? trigger.promptDropped
                : turn.currentInnerProviderTurnId === undefined && !turn.originalPromptPersisted;
            let threadDisposition: "reusable" | "broken" =
              trigger.kind === "usage_limit" ? trigger.threadDisposition : "reusable";
            let releaseReason =
              trigger.kind === "usage_limit" ? "quota_exhausted" : "credentials_changed";

            // Step 1: For mid-turn restart_required (graceful or deadline), cleanly interrupt the active turn first.
            if (initialPhase._tag === "interrupting") {
              const runtime = currentRuntime();
              const targetProviderTurnId = turn.currentInnerProviderTurnId;
              if (runtime === null) {
                return false;
              }
              const alreadySettled = yield* Deferred.isDone(initialPhase.settled);
              if (alreadySettled || targetProviderTurnId !== undefined) {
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
                  Deferred.await(initialPhase.settled).pipe(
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

                // Check clean inner terminal outcomes (including an already-settled Deferred) before
                // userInterruptRequested so a clean user interrupt keeps the live session.
                const polled = yield* Deferred.poll(initialPhase.settled);
                const settledNow =
                  interruptOutcome !== ABORTED &&
                  Exit.isSuccess(interruptOutcome) &&
                  interruptOutcome.value !== "timeout"
                    ? interruptOutcome.value
                    : Option.isSome(polled)
                      ? yield* polled.value
                      : undefined;
                if (
                  settledNow !== undefined &&
                  (settledNow._tag === "completed" || settledNow._tag === "user_interrupted")
                ) {
                  return false;
                }
                if (interruptOutcome === ABORTED || turn.userInterruptRequested) {
                  options.launchHook.noteReleaseReason(
                    options.providerSessionId,
                    "manual_shutdown",
                  );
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
                if (resolved._tag === "settled") {
                  promptDropped = resolved.event.promptDropped === true || promptDropped;
                  threadDisposition = resolved.event.threadDisposition;
                  if (resolved.event.status === "failed") {
                    settledFailure = resolved.event.failure;
                    if (
                      resolved.event.failure.class === "usage_limit" &&
                      resolved.event.failure.code !== "no_available_account"
                    ) {
                      effectiveFailure = resolved.event.failure;
                      releaseReason = "quota_exhausted";
                    }
                  }
                }
              }
            }

            // Step 2: Report failure / release reason and tear down the old inner scope (strict stop-before-write).
            turn.rollover = {
              _tag: "swapping",
              fromGeneration: expectedGeneration,
              abort: initialPhase.abort,
              done: initialPhase.done,
            };
            if (effectiveFailure !== undefined) {
              yield* options.launchHook.reportFailure(options.providerSessionId, effectiveFailure);
            }
            options.launchHook.noteReleaseReason(options.providerSessionId, releaseReason);

            const knownProviderThread = latestProviderThread ?? turn.turnInput.providerThread;
            const knownNativeId = knownProviderThread.nativeThreadRef?.nativeId ?? undefined;
            const canResumeNativeThread =
              knownNativeId !== undefined && threadDisposition !== "broken";

            if (turn.startedViaResume && !canResumeNativeThread) {
              yield* tearDownCurrentInner(releaseReason);
              yield* finishWithTerminalAndStop({
                status: "failed",
                threadDisposition,
                failure:
                  settledFailure ??
                  makeProviderFailure({
                    class: "provider_error",
                    retryable: true,
                    message:
                      "Launch hook rollover cannot replay a resumed turn after the native thread became unusable.",
                  }),
              });
              return false;
            }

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
            const replayOriginalPrompt =
              !turn.startedViaResume && (!canResumeNativeThread || !turn.originalPromptPersisted);
            const resumeNativeThreadId = canResumeNativeThread ? knownNativeId : undefined;
            const resumeItemIdentityVersion =
              knownProviderThread.nativeMetadata?.itemIdentityVersion === 2 ? 2 : undefined;

            yield* tearDownCurrentInner(releaseReason);

            if (
              closed ||
              turn.userInterruptRequested ||
              (yield* Deferred.isDone(initialPhase.abort))
            ) {
              yield* finishWithTerminalAndStop({ status: "interrupted" });
              return false;
            }

            // Step 3: Prepare replacement lease and open replacement inner session using active turn config.
            const opened = yield* raceAbort(
              openGeneration({
                resumeNativeThreadId,
                resumeItemIdentityVersion,
                modelSelection: turn.turnInput.modelSelection,
                cwd: turn.turnInput.runtimePolicy.cwd ?? options.cwd,
                runtimePolicy: turn.turnInput.runtimePolicy,
              }),
            );
            if (
              opened === ABORTED ||
              closed ||
              turn.userInterruptRequested ||
              (yield* Deferred.isDone(initialPhase.abort))
            ) {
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
            const step4: Step4State = {
              expectedGeneration: next.gen,
              signal: Deferred.makeUnsafe<Step4Signal>(),
              usageLimitDeferred: false,
            };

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
            turn.rollover = {
              _tag: "swapping",
              fromGeneration: expectedGeneration,
              abort: initialPhase.abort,
              done: initialPhase.done,
              step4,
            };

            yield* installGeneration(next);

            const continueEffect = Effect.gen(function* () {
              const threadForSegment = canResumeNativeThread
                ? yield* next.runtime.resumeThread({
                    providerThread: knownProviderThread,
                    threadId: turn.turnInput.threadId,
                    modelSelection: turn.turnInput.modelSelection,
                    runtimePolicy: turn.turnInput.runtimePolicy,
                  })
                : yield* next.runtime.ensureThread({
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
              if (!canResumeNativeThread) {
                yield* emitEvent({
                  type: "provider_thread.updated",
                  driver: options.driver,
                  providerThread: threadForSegment,
                });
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

            const continued = yield* Effect.raceFirst(
              Effect.exit(continueEffect),
              Effect.raceFirst(
                Deferred.await(initialPhase.abort).pipe(Effect.as(ABORTED)),
                Deferred.await(step4.signal),
              ),
            );
            const polledStep4 = yield* Deferred.poll(step4.signal);
            const step4Outcome = Option.isSome(polledStep4) ? yield* polledStep4.value : undefined;
            if (
              continued === ABORTED ||
              closed ||
              turn.userInterruptRequested ||
              (yield* Deferred.isDone(initialPhase.abort))
            ) {
              if (step4Outcome?._tag === "usage_limit") {
                yield* options.launchHook.reportFailure(
                  options.providerSessionId,
                  step4Outcome.trigger.failure,
                );
                options.launchHook.noteReleaseReason(options.providerSessionId, "quota_exhausted");
                yield* tearDownCurrentInner("quota_exhausted");
              } else {
                options.launchHook.noteReleaseReason(options.providerSessionId, "manual_shutdown");
                yield* tearDownCurrentInner("manual_shutdown");
              }
              yield* finishWithTerminalAndStop({ status: "interrupted" });
              return false;
            }
            if (step4Outcome?._tag === "usage_limit") {
              expectedGeneration = next.gen;
              trigger = step4Outcome.trigger;
              initialPhase = {
                _tag: "swapping",
                fromGeneration: next.gen,
                abort: initialPhase.abort,
                done: initialPhase.done,
              };
              turn.rollover = initialPhase;
              continue;
            }
            if (step4Outcome?._tag === "stream_closed") {
              options.launchHook.noteReleaseReason(options.providerSessionId, "runtime_error");
              yield* tearDownCurrentInner("runtime_error");
              return false;
            }
            if (turn.terminalEmitted) {
              return false;
            }
            if (Exit.isExit(continued) && Exit.isFailure(continued)) {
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

            return true;
          }
        }),
      );
    });

    const initialInput = {
      resumeNativeThreadId: options.initialNativeThreadId,
      resumeItemIdentityVersion: undefined,
    };
    let initial = yield* openGeneration(initialInput);
    for (let retries = 0; initial.consumeBufferedDeadline() !== undefined; retries++) {
      options.launchHook.noteReleaseReason(options.providerSessionId, "credentials_changed");
      yield* closeScope(initial.innerScope, "credentials_changed");
      if (retries >= MAX_LAUNCH_HOOK_ROLLOVERS_PER_TURN) {
        return yield* new LaunchHookCommandError({
          subcommand: "prepare",
          exitCode: 0,
          detail: "Every launch hook lease expired while opening the session.",
        });
      }
      initial = yield* openGeneration(initialInput);
    }
    yield* installGeneration(initial);

    yield* Scope.addFinalizer(
      options.sessionScope,
      Effect.gen(function* () {
        closed = true;
        const turn = activeTurn;
        if (turn !== null) {
          if (turn.rollover._tag !== "idle") {
            Deferred.doneUnsafe(turn.rollover.abort, Exit.void);
          }
          yield* stopSafepointWatcher(turn);
          activeTurn = null;
        }
        yield* tearDownCurrentInner("session_closed");
        yield* Queue.end(proxyEvents).pipe(Effect.ignore);
      }),
    );

    const requireRuntime = (): Effect.Effect<
      ProviderAdapter.ProviderAdapterSessionRuntime,
      ProviderAdapter.ProviderAdapterSessionStoppedError
    > =>
      Effect.suspend(() => {
        const runtime = currentRuntime();
        return runtime !== null
          ? Effect.succeed(runtime)
          : Effect.fail(
              new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver: options.driver }),
            );
      });

    const resolveProviderThread = (
      providerThread: OrchestrationV2ProviderThread,
    ): OrchestrationV2ProviderThread =>
      latestProviderThread !== undefined && latestProviderThread.id === providerThread.id
        ? latestProviderThread
        : providerThread;

    const observeThread = (
      effect: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>,
      updateLatest: (providerThread: OrchestrationV2ProviderThread) => boolean = (t) =>
        t.ownerNodeId === null,
    ) =>
      effect.pipe(
        Effect.tap((providerThread) =>
          Effect.sync(() => {
            if (updateLatest(providerThread)) {
              latestProviderThread = providerThread;
            }
          }).pipe(
            Effect.andThen(
              options.launchHook.observeProviderThread(options.providerSessionId, providerThread),
            ),
          ),
        ),
      );

    const targetsActiveTurn = (
      turn: ActiveProxyTurn | null,
      providerThread: OrchestrationV2ProviderThread,
      providerTurnId: ProviderTurnId,
    ): turn is ActiveProxyTurn =>
      turn !== null &&
      (turn.knownProviderTurnIds.has(providerTurnId) ||
        providerThread.id === turn.turnInput.providerThread.id ||
        (latestProviderThread !== undefined && providerThread.id === latestProviderThread.id));

    const forwardOptionalThreadMethod = <
      TInput extends { readonly providerThread: OrchestrationV2ProviderThread },
      TResult,
      TError,
    >(
      pick: (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      ) => ((input: TInput) => Effect.Effect<TResult, TError>) | undefined,
      fallback: () => Effect.Effect<NoInfer<TResult>, NoInfer<TError>>,
    ) => {
      return (input: TInput) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => {
            const method = pick(runtime);
            return method === undefined
              ? fallback()
              : method({
                  ...input,
                  providerThread: resolveProviderThread(input.providerThread),
                });
          }),
        );
    };

    const protocolUnsupported = (feature: string) => () =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: options.driver,
          detail: `Provider ${options.driver} does not support ${feature}.`,
        }),
      );

    const beginTurnTracking = (
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      isCompact: boolean,
      startedViaResume: boolean,
    ): ActiveProxyTurn => {
      latestProviderThread = turnInput.providerThread;
      const turn: ActiveProxyTurn = {
        runId: turnInput.runId,
        attemptId: turnInput.attemptId,
        isCompact,
        startedViaResume,
        turnInput,
        currentProviderTurnOrdinal: turnInput.providerTurnOrdinal,
        currentInnerProviderTurnId: undefined,
        lastForwardedRootProviderTurnId: undefined,
        activeForwardedRootProviderTurn: undefined,
        lastObservedRootProviderTurn: undefined,
        lastObservedRootProviderTurnId: undefined,
        originalPromptPersisted: startedViaResume,
        needsInterruptedContinuationPrompt: false,
        knownProviderTurnIds: new Set(),
        openForegroundItems: new Set(),
        openStreamingItems: new Set(),
        pendingRuntimeRequests: new Set(),
        pendingSteers: new Set(),
        nativeSubagents: new Map(),
        heldTerminalProviderTurnEvent: undefined,
        rolloverCount: 0,
        rollover: IDLE_ROLLOVER,
        turnStartCompleted: false,
        startSettled: Deferred.makeUnsafe<void>(),
        userInterruptRequested: false,
        terminalEmitted: false,
        safepointWatcherFiber: undefined,
        safepointWakeup: undefined,
      };
      activeTurn = turn;
      return turn;
    };

    const maybeArmSafepointForNewTurn = (turn: ActiveProxyTurn) =>
      Effect.suspend(() => {
        turn.turnStartCompleted = true;
        return schedulePendingRollover(turn).pipe(Effect.asVoid);
      });

    const runTurnStart = <E>(
      turn: ActiveProxyTurn,
      providerThread: OrchestrationV2ProviderThread,
      start: Effect.Effect<void, E>,
    ) =>
      options.launchHook.observeProviderThread(options.providerSessionId, providerThread).pipe(
        Effect.andThen(start),
        Effect.tap(() => maybeArmSafepointForNewTurn(turn)),
        Effect.onError(() =>
          Effect.suspend(() => {
            if (activeTurn !== turn) return Effect.void;
            if (turn.rollover._tag !== "idle") {
              Deferred.doneUnsafe(turn.rollover.abort, Exit.void);
              return Effect.void;
            }
            return clearActiveTurn(turn);
          }),
        ),
        Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(turn.startSettled, Exit.void))),
      );

    const events: Stream.Stream<
      ProviderAdapter.ProviderAdapterEvent,
      ProviderAdapter.ProviderAdapterError
    > = Stream.fromQueue(proxyEvents).pipe(
      Stream.mapEffect((signal) =>
        signal.type === "event" ? Effect.succeed(signal.event) : Effect.failCause(signal.cause),
      ),
    );

    const initialRuntime = initial.runtime;
    // Read only for members that the provider has; `supportedMembers` drops the others.
    const supported = initialRuntime as ForwardedRuntime;

    const forwarded: ForwardedRuntime = {
      instanceId: initialRuntime.instanceId,
      driver: initialRuntime.driver,
      providerSessionId: initialRuntime.providerSessionId,
      get providerSession() {
        return currentRuntime()?.providerSession ?? lastProviderSessionSnapshot;
      },
      get canResumeAfterRestart() {
        return currentRuntime()?.canResumeAfterRestart ?? supported.canResumeAfterRestart;
      },
      get waitForCloseBeforeReopen() {
        return currentRuntime()?.waitForCloseBeforeReopen ?? supported.waitForCloseBeforeReopen;
      },
      backgroundTasksEndWithProcess: supported.backgroundTasksEndWithProcess,
      processExit: Effect.suspend(
        () => currentRuntime()?.processExit ?? latestProcessExit ?? Effect.never,
      ),
      reportsSteerAcceptance: supported.reportsSteerAcceptance,
      reportsLaunchNoticeReads: supported.reportsLaunchNoticeReads,
      closeSessionOnStop: supported.closeSessionOnStop,
      holdsTurnForBackgroundWait: supported.holdsTurnForBackgroundWait,
      backgroundWaitTimeoutMs: supported.backgroundWaitTimeoutMs,
      prefersMessageReferences: supported.prefersMessageReferences,
      events,
      hasPendingBackgroundWork: Effect.gen(function* () {
        if (isRolloverActive()) return true;
        const runtime = currentRuntime();
        if (runtime?.hasPendingBackgroundWork === undefined) return false;
        return yield* runtime.hasPendingBackgroundWork;
      }),
      holdsSkillHooks: Effect.suspend(
        () => currentRuntime()?.holdsSkillHooks ?? Effect.succeed(false),
      ),
      idleTimeoutMs: supported.idleTimeoutMs,
      hasRunningDetachedCommand: Effect.suspend(
        () => currentRuntime()?.hasRunningDetachedCommand ?? Effect.succeed(false),
      ),
      idlePinState: Effect.suspend(
        () => currentRuntime()?.idlePinState ?? Effect.succeed({ active: false }),
      ),
      accountChanged: Effect.suspend(
        () => currentRuntime()?.accountChanged ?? Effect.succeed(false),
      ),
      programReplaced: Effect.suspend(
        () => currentRuntime()?.programReplaced ?? Effect.succeed(false),
      ),
      retireProcess: Effect.suspend(() => currentRuntime()?.retireProcess ?? Effect.void),
      releaseOnNetworkChange: Effect.suspend(() =>
        isRolloverActive()
          ? Effect.succeed(false)
          : (currentRuntime()?.releaseOnNetworkChange ?? Effect.succeed(false)),
      ),
      owesBackgroundWake: (providerThread) =>
        Effect.suspend(
          () =>
            currentRuntime()?.owesBackgroundWake?.(resolveProviderThread(providerThread)) ??
            Effect.succeed(false),
        ),
      backgroundTaskProbeAfterStop: (providerThread) =>
        Effect.suspend(
          () =>
            currentRuntime()?.backgroundTaskProbeAfterStop?.(
              resolveProviderThread(providerThread),
            ) ?? Effect.succeed(() => false),
        ),
      preparedCompactionBlocked: (providerThread) =>
        Effect.suspend(
          () =>
            currentRuntime()?.preparedCompactionBlocked?.(resolveProviderThread(providerThread)) ??
            Effect.succeed(false),
        ),
      isThreadArchived: (providerThread) =>
        currentRuntime()?.isThreadArchived?.(resolveProviderThread(providerThread)) ?? false,
      listenerLoadId: (providerThread) =>
        currentRuntime()?.listenerLoadId?.(resolveProviderThread(providerThread)),
      onTurnItemDelivered: (item) => currentRuntime()?.onTurnItemDelivered?.(item),
      endRestartLoad: (input) =>
        Effect.suspend(
          () =>
            currentRuntime()?.endRestartLoad?.({
              ...input,
              providerThread: resolveProviderThread(input.providerThread),
            }) ?? Effect.void,
        ),
      retryRestartLoad: (input) =>
        Effect.suspend(
          () =>
            currentRuntime()?.retryRestartLoad?.({
              ...input,
              providerThread: resolveProviderThread(input.providerThread),
            }) ?? Effect.void,
        ),
      hasPendingBackgroundWorkForThread: (providerThread, opts) =>
        Effect.suspend(() => {
          const resolved = resolveProviderThread(providerThread);
          if (
            activeTurn !== null &&
            activeTurn.rollover._tag !== "idle" &&
            (resolved.id === activeTurn.turnInput.providerThread.id ||
              (latestProviderThread !== undefined && resolved.id === latestProviderThread.id))
          ) {
            return Effect.succeed(true);
          }
          return (
            currentRuntime()?.hasPendingBackgroundWorkForThread?.(resolved, opts) ??
            Effect.succeed(false)
          );
        }),
      getModelContextWindow: (selection, cwd) =>
        currentRuntime()?.getModelContextWindow?.(selection, cwd),
      canReuseContextUsage: (previous, next) =>
        currentRuntime()?.canReuseContextUsage?.(previous, next) ?? false,
      nativeTurnKept: forwardOptionalThreadMethod(
        (runtime) => runtime.nativeTurnKept,
        () => Effect.succeed(true),
      ),
      normalizeThreadLoadModelSelection: (selection) =>
        currentRuntime()?.normalizeThreadLoadModelSelection?.(selection) ?? selection,
      ensureThread: (input) =>
        observeThread(
          requireRuntime().pipe(Effect.flatMap((runtime) => runtime.ensureThread(input))),
        ),
      resumeThread: (input) =>
        observeThread(
          requireRuntime().pipe(Effect.flatMap((runtime) => runtime.resumeThread(input))),
        ),
      injectHistory: forwardOptionalThreadMethod(
        (runtime) => runtime.injectHistory,
        () => Effect.succeed(false),
      ),
      startTurn: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => {
            const turn = beginTurnTracking(input, isCompactTurnText(input.message.text), false);
            return runTurnStart(turn, input.providerThread, runtime.startTurn(input));
          }),
        ),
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
            const turn = beginTurnTracking(ProviderAdapter.resumeTurnInput(input), false, true);
            return runTurnStart(turn, input.providerThread, runtime.resumeTurn(input));
          }),
        ),
      compactThread: (input) =>
        requireRuntime().pipe(
          Effect.flatMap((runtime) => {
            if (runtime.compactThread === undefined) {
              return protocolUnsupported("thread compaction")();
            }
            const turn = beginTurnTracking(input, true, false);
            return runtime.compactThread(input).pipe(Effect.onError(() => clearActiveTurn(turn)));
          }),
        ),
      steerTurn: Effect.fn("launchHook.steerTurn")(function* (
        input: ProviderAdapter.ProviderAdapterSteerInput,
      ) {
        const turn = activeTurn;
        if (isRolloverActive(turn)) {
          return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver: options.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: input.providerTurnId,
          });
        }
        const runtime = yield* requireRuntime();
        const isTarget = targetsActiveTurn(turn, input.providerThread, input.providerTurnId);
        yield* runtime.steerTurn({
          ...input,
          providerThread: isTarget
            ? (latestProviderThread ?? input.providerThread)
            : resolveProviderThread(input.providerThread),
          providerTurnId:
            isTarget && turn.currentInnerProviderTurnId !== undefined
              ? turn.currentInnerProviderTurnId
              : input.providerTurnId,
        });
      }),
      interruptTurn: Effect.fn("launchHook.interruptTurn")(function* (
        input: ProviderAdapter.ProviderAdapterInterruptInput,
      ) {
        const turn = activeTurn;
        const isTarget = targetsActiveTurn(turn, input.providerThread, input.providerTurnId);
        if (isTarget) {
          turn.userInterruptRequested = true;
          if (turn.rollover._tag !== "idle") {
            const { _tag, abort, done } = turn.rollover;
            if (_tag === "swapping") {
              Deferred.doneUnsafe(abort, Exit.void);
            } else {
              // Give an in-flight inner interrupt a short grace to settle cleanly before aborting.
              const settled = yield* Deferred.await(done).pipe(
                Effect.timeoutOption(
                  Duration.millis(Math.min(LAUNCH_HOOK_USER_STOP_GRACE_MS, interruptTimeoutMs)),
                ),
              );
              if (Option.isNone(settled)) {
                Deferred.doneUnsafe(abort, Exit.void);
              }
            }
            yield* Deferred.await(done).pipe(
              Effect.timeoutOption(Duration.millis(interruptTimeoutMs + 1_000)),
              Effect.ignore,
            );
            // Forward hard Stops (requestRuntimeRestart) if the rollover settled cleanly and left
            // the inner session live so adapters stop native subagents and background work.
            if (input.requestRuntimeRestart !== true || closed || currentRuntime() === null) {
              return;
            }
          }
        }
        const runtime = yield* requireRuntime();
        yield* runtime.interruptTurn({
          ...input,
          providerThread:
            isTarget && latestProviderThread !== undefined
              ? latestProviderThread
              : resolveProviderThread(input.providerThread),
          providerTurnId:
            isTarget && turn.currentInnerProviderTurnId !== undefined
              ? turn.currentInnerProviderTurnId
              : input.providerTurnId,
        });
      }),
      applyModelSelection: forwardOptionalThreadMethod(
        (runtime) => runtime.applyModelSelection,
        () => Effect.void,
      ),
      applyThreadTitle: forwardOptionalThreadMethod(
        (runtime) => runtime.applyThreadTitle,
        () => Effect.void,
      ),
      stopTask: forwardOptionalThreadMethod(
        (runtime) => runtime.stopTask,
        () => Effect.void,
      ),
      awaitBackgroundTasks: forwardOptionalThreadMethod(
        (runtime) => runtime.awaitBackgroundTasks,
        () => Effect.succeed({ matched: [] }),
      ),
      stopSubagent: forwardOptionalThreadMethod(
        (runtime) => runtime.stopSubagent,
        () => Effect.void,
      ),
      subagentOutcome: forwardOptionalThreadMethod(
        (runtime) => runtime.subagentOutcome,
        () => Effect.undefined,
      ),
      unloadThread: forwardOptionalThreadMethod(
        (runtime) => runtime.unloadThread,
        () => Effect.void,
      ),
      respondToRuntimeRequest: (input) =>
        requireRuntime().pipe(Effect.flatMap((runtime) => runtime.respondToRuntimeRequest(input))),
      readThreadSnapshot: forwardOptionalThreadMethod(
        (runtime) => runtime.readThreadSnapshot,
        protocolUnsupported("thread snapshots"),
      ),
      uploadFeedback: forwardOptionalThreadMethod(
        (runtime) => runtime.uploadFeedback,
        protocolUnsupported("feedback uploads"),
      ),
      mcpApps: {
        listTools: forwardOptionalThreadMethod(
          (runtime) => runtime.mcpApps?.listTools,
          () => Effect.succeed([]),
        ),
        callTool: forwardOptionalThreadMethod(
          (runtime) => runtime.mcpApps?.callTool,
          protocolUnsupported("MCP apps"),
        ),
        readResource: forwardOptionalThreadMethod(
          (runtime) => runtime.mcpApps?.readResource,
          protocolUnsupported("MCP apps"),
        ),
      },
      mcpSignIn: {
        start: forwardOptionalThreadMethod(
          (runtime) => runtime.mcpSignIn?.start,
          () => Effect.succeed({ authorizationUrl: null }),
        ),
        complete: forwardOptionalThreadMethod(
          (runtime) => runtime.mcpSignIn?.complete,
          () => Effect.void,
        ),
      },
      rollbackThread: forwardOptionalThreadMethod(
        (runtime) => runtime.rollbackThread,
        protocolUnsupported("thread rollback"),
      ),
      forkThread: (input) =>
        observeThread(
          requireRuntime().pipe(
            Effect.flatMap((runtime) =>
              runtime.forkThread({
                ...input,
                sourceProviderThread: resolveProviderThread(input.sourceProviderThread),
              }),
            ),
          ),
          (providerThread) =>
            providerThread.ownerNodeId === null &&
            (latestProviderThread === undefined || latestProviderThread.id === providerThread.id),
        ),
    };
    return supportedMembers(forwarded, initialRuntime);
  },
);
