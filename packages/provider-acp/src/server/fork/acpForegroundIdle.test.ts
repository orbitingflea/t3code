import { assert, describe, it } from "@effect/vitest";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import { makeOpenSlotWatchdog } from "./foregroundIdle/openSlotWatchdog.ts";
import {
  AcpForegroundIdleContainmentError,
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
} from "./foregroundIdle/types.ts";
import { createForegroundIdleWireMachine } from "./foregroundIdle/wireMachine.ts";

const makeHarness = Effect.fnUntraced(function* (options?: {
  readonly containAfterClose?: Effect.Effect<void, AcpForegroundIdleContainmentError>;
  readonly watchdogTimeoutMs?: number;
  readonly readOutcome?: () => Effect.Effect<
    | { readonly kind: "clean" }
    | {
        readonly kind: "failed";
        readonly failure: ReturnType<typeof makeProviderFailure>;
        readonly threadDisposition: "reusable" | "broken";
      }
  >;
  readonly readConversationSummary?: () => Effect.Effect<
    | { readonly status: string; readonly notFullyIdle: number; readonly stepCount: number }
    | undefined
  >;
}) {
  const sessionScope = yield* Scope.make();
  const runtimeScope = yield* Scope.make();
  let scopeClosedCount = 0;
  yield* Scope.addFinalizer(
    runtimeScope,
    Effect.sync(() => {
      scopeClosedCount += 1;
    }),
  );

  const runtimeTransitionPermit = yield* Semaphore.make(1);
  const runtimeCallbackPermit = yield* Semaphore.make(1);
  const continuationPermit = yield* Semaphore.make(1);
  const runtimeCallbackGeneration = yield* Ref.make(1);
  const activeSessionSetup = yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(
    null,
  );
  const activeTurn = yield* Ref.make<AcpForegroundIdleTurnView | null>(null);
  const continuationRequested = yield* Ref.make<"provider" | "worker" | false>(false);
  const continuationGeneration = yield* Ref.make(0);
  const stoppedRunQuarantine = yield* Ref.make(false);
  const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
  let nextSlot = 0;
  let clearedCompactionOfferCount = 0;
  let requireRestartCount = 0;
  const recordedPendingFailures: Array<string> = [];

  const runtime = {
    containAfterClose: options?.containAfterClose ?? Effect.void,
  } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

  const host: AcpForegroundIdleHost<AcpForegroundIdleTurnView> = {
    flavor: {
      supported: () => true,
      countUserInputs: () => Effect.succeed(0),
      probeDiskSandwich: () => Effect.succeed({ kind: "lagging" }),
      readOutcome: () =>
        options?.readOutcome ? options.readOutcome() : Effect.succeed({ kind: "clean" }),
      readB1Outcome: () => Effect.succeed({ kind: "clean" }),
      readConversationSummary: () =>
        options?.readConversationSummary
          ? options.readConversationSummary()
          : Effect.succeed({
              status: "CASCADE_RUN_STATUS_IDLE",
              notFullyIdle: 0,
              stepCount: 1,
            }),
      readCompactionCheckpoint: () => Effect.succeed({ kind: "missing" }),
    },
    runtimeHarness: "Antigravity",
    watchdogTimeoutMs: options?.watchdogTimeoutMs ?? 120_000,
    sessionScope,
    runtimeTransitionPermit,
    runtimeCallbackPermit,
    continuationPermit,
    runtimeCallbackGeneration,
    activeSessionSetup,
    activeTurn,
    continuationRequested,
    continuationGeneration,
    stoppedRunQuarantine,
    wakeBuffer,
    resetWakeReports: Effect.void,
    allocateSlotId: Effect.sync(() => `slot-${++nextSlot}`),
    getRuntime: () => runtime,
    getRuntimeScope: () => runtimeScope,
    hasOpenRequests: () => Effect.succeed(false),
    clearOpenAgentRequests: () => {},
    clearAgentRequests: () => {},
    isAwaitedTool: () => false,
    isDaemonTool: () => false,
    isSubagentTool: () => false,
    isCompactionTurn: () => false,
    subagentStatuses: () => [],
    normalizeToolStatus: (status) =>
      status === "completed" || status === "failed" || status === "pending" ? status : "running",
    hasRunningDetachedAwaitedTool: () => Effect.succeed(false),
    hasDetachedTool: () => Effect.succeed(false),
    hasSubagentById: () => false,
    hasRunningCarryoverSubagent: () => Effect.succeed(false),
    hasActiveTurnDeferredOrOpenWork: () => false,
    runCallbackAtGeneration: (generation, effect) =>
      runtimeCallbackPermit.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.get(runtimeCallbackGeneration)) !== generation) {
            return Option.none();
          }
          return Option.some(yield* effect);
        }),
      ),
    advanceCallbackGeneration: Ref.updateAndGet(runtimeCallbackGeneration, (value) => value + 1),
    quarantineNativeTransport: () => Effect.void,
    requireRuntimeRestart: Effect.sync(() => {
      requireRestartCount += 1;
    }),
    cancelPendingRuntimeRequests: () => Effect.void,
    completeDetachedUnawaitedTools: () => Effect.void,
    failReleasedTools: () => Effect.void,
    idleCarryoverSubagents: () => Effect.void,
    terminalizeCarryoverAndIdleSubagents: () => Effect.void,
    terminalizeOpenForegroundTools: () => Effect.void,
    terminalizeOpenRunOwnedItems: () => Effect.void,
    quarantineStoppedRun: () => Effect.void,
    reconcileOutlivingSubagents: () => Effect.void,
    scheduleDeferredFinalize: () => Effect.void,
    finalizeTurn: () => Effect.void,
    publishProviderThreadState: () => Effect.void,
    clearPersistedPendingWakeFailureInCache: () => {},
    offerContinuationRun: () => Effect.succeed(false),
    classifyPromptError: (cause) => makeProviderFailure({ cause, class: "provider_error" }),
    classifyStopReasonError: () => undefined,
  };

  const wire = createForegroundIdleWireMachine({
    host,
    recordPendingWakeFailure: (sessionId) => {
      recordedPendingFailures.push(sessionId);
    },
    clearPendingWakeFailure: () => {},
    cancelTurnProbe: () => Effect.void,
    clearCompactionWakeOffer: () => {
      clearedCompactionOfferCount += 1;
    },
  });

  const noopWatchdog = () => Effect.forkIn(Effect.void, sessionScope);

  return {
    host,
    wire,
    runtime,
    runtimeScope,
    sessionScope,
    noopWatchdog,
    getScopeClosedCount: () => scopeClosedCount,
    getClearedCompactionOfferCount: () => clearedCompactionOfferCount,
    getRequireRestartCount: () => requireRestartCount,
    recordedPendingFailures,
  };
});

describe("foregroundIdle wireMachine and watchdog", () => {
  it.effect(
    "joins concurrent stopping callers and retries containment after transient failure",
    () =>
      Effect.gen(function* () {
        const firstGate = yield* Deferred.make<void>();
        let containAttempts = 0;
        const harness = yield* makeHarness({
          containAfterClose: Effect.gen(function* () {
            containAttempts += 1;
            if (containAttempts === 1) {
              yield* Deferred.await(firstGate);
              return yield* new AcpForegroundIdleContainmentError({ detail: "transient failure" });
            }
          }),
        });

        yield* harness.wire.openSlot({
          sessionId: "sess-1",
          generation: 1,
          idleIdx: 3,
          startWatchdog: harness.noopWatchdog,
        });

        const firstStop = yield* Effect.forkChild(
          Effect.exit(harness.wire.hardStopIfOpenOrStopping()),
        );
        yield* Effect.yieldNow;
        assert.isTrue(harness.wire.isOpenOrStopping());

        const joinedCaller = yield* Effect.forkChild(
          Effect.exit(harness.wire.awaitOrRetryStopping()),
        );
        yield* Effect.yieldNow;
        assert.strictEqual(containAttempts, 1);

        yield* Deferred.succeed(firstGate, undefined);
        const firstExit = yield* Fiber.join(firstStop);
        const joinedExit = yield* Fiber.join(joinedCaller);
        assert.isTrue(Exit.isFailure(firstExit));
        assert.isTrue(Exit.isFailure(joinedExit));
        assert.strictEqual(containAttempts, 1);
        assert.isTrue(harness.wire.isOpenOrStopping());

        yield* harness.wire.awaitOrRetryStopping();
        assert.strictEqual(containAttempts, 2);
        assert.isFalse(harness.wire.isOpenOrStopping());
        assert.strictEqual(harness.getScopeClosedCount(), 1);
        yield* Scope.close(harness.sessionScope, Exit.void);
      }),
  );

  it.effect("retires Stopping to Idle during rollback even when containment fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        containAfterClose: Effect.fail(
          new AcpForegroundIdleContainmentError({ detail: "rollback contain failed" }),
        ),
      });

      yield* harness.wire.openSlot({
        sessionId: "sess-rollback",
        generation: 1,
        idleIdx: 2,
        startWatchdog: harness.noopWatchdog,
      });

      yield* harness.wire.handleRollback("sess-rollback");
      assert.isFalse(harness.wire.isOpenOrStopping());
      assert.strictEqual(harness.getRequireRestartCount(), 1);
      assert.strictEqual(harness.getClearedCompactionOfferCount(), 1);
      yield* Scope.close(harness.sessionScope, Exit.void);
    }),
  );

  it.effect("hands off Open slot teardown cleanly via beginRuntimeTeardown", () =>
    Effect.gen(function* () {
      let containCalls = 0;
      const harness = yield* makeHarness({
        containAfterClose: Effect.sync(() => {
          containCalls += 1;
        }),
      });

      yield* harness.wire.openSlot({
        sessionId: "sess-teardown",
        generation: 1,
        idleIdx: 4,
        startWatchdog: harness.noopWatchdog,
      });

      const handoff = yield* harness.wire.beginRuntimeTeardown(
        harness.runtimeScope,
        harness.runtime,
      );
      assert.deepEqual(handoff, { handledScope: true, needsFinish: true });
      assert.strictEqual(harness.getClearedCompactionOfferCount(), 1);
      assert.isUndefined(harness.wire.getOpenSlot("sess-teardown"));
      assert.isTrue(harness.wire.isOpenOrStopping());

      yield* harness.wire.awaitOrRetryStopping();
      assert.isFalse(harness.wire.isOpenOrStopping());
      assert.strictEqual(containCalls, 1);
      assert.strictEqual(harness.getScopeClosedCount(), 1);
      yield* Scope.close(harness.sessionScope, Exit.void);
    }),
  );

  it.effect("extends watchdog deadline on wire activity and retires after real idle timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        watchdogTimeoutMs: 60_000,
        readConversationSummary: () =>
          Effect.succeed({
            status: "CASCADE_RUN_STATUS_RUNNING",
            notFullyIdle: 1,
            stepCount: 2,
          }),
      });
      const startWatchdog = makeOpenSlotWatchdog(harness.host, harness.wire);

      const slot = yield* harness.wire.openSlot({
        sessionId: "sess-watchdog",
        generation: 1,
        idleIdx: 1,
        startWatchdog,
      });

      yield* TestClock.adjust("30 seconds");
      assert.isTrue(harness.wire.isOpenSlotActive(slot));
      yield* harness.wire.recordWireActivity("sess-watchdog");

      yield* TestClock.adjust("30 seconds");
      assert.isTrue(harness.wire.isOpenSlotActive(slot));
      assert.deepEqual(harness.recordedPendingFailures, []);

      yield* TestClock.adjust("30 seconds");
      assert.isFalse(harness.wire.isOpenOrStopping());
      assert.deepEqual(harness.recordedPendingFailures, ["sess-watchdog"]);
      assert.strictEqual(harness.getRequireRestartCount(), 1);
      yield* Scope.close(harness.sessionScope, Exit.void);
    }),
  );
});
