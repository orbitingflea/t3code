import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import {
  ACCOUNT_SWITCH_ROLLOVER_CANCEL_TIMEOUT_MS,
  ACCOUNT_SWITCH_ROLLOVER_POLL_MS,
  ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS,
  MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN,
  buildAccountSwitchRolloverPrompt,
  createAcpAccountSwitchRolloverAdapterController,
  createAcpAccountSwitchRolloverController,
} from "./acpAccountSwitchRollover.ts";

type FakeTurn = {
  readonly providerTurnId: ProviderTurnId;
  promptSequence: number;
  finalized: boolean;
  interrupted: boolean;
  interruptRequested: boolean;
};

type FakeRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "cancel" | "accountChanged" | "gracefulShutdown"
>;

const makeTurn = (id = "turn-1"): FakeTurn => ({
  providerTurnId: ProviderTurnId.make(id),
  promptSequence: 1,
  finalized: false,
  interrupted: false,
  interruptRequested: false,
});

function makeHarness(options?: {
  readonly accountChanged?: () => boolean;
  readonly hasAccountChanged?: boolean;
  readonly hasGracefulShutdown?: boolean;
  readonly cancelEffect?: Effect.Effect<void>;
  readonly gracefulShutdownEffect?: Effect.Effect<void>;
  readonly prepareSubagents?: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
  }>;
  readonly resumeEffect?: Effect.Effect<void, string>;
  readonly continueEffect?: Effect.Effect<void, string>;
  readonly autoCancelOutcome?: "cancelled" | "failed" | "end_turn" | "hang";
}) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const transitionPermit = yield* Semaphore.make(1);
    const callbackPermit = yield* Semaphore.make(1);
    const events: Array<string> = [];
    const stopReasons: Array<unknown> = [];
    let isSafe = true;
    let changed = options?.accountChanged ?? (() => false);
    let currentTurn: FakeTurn | null = makeTurn();
    let pollCalls = 0;

    const makeRuntime = (): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
      const rt: FakeRuntime = {
        cancel: Effect.suspend(() => {
          events.push("cancel");
          const mode = options?.autoCancelOutcome ?? "cancelled";
          if (mode === "hang") return options?.cancelEffect ?? Effect.never;
          return (options?.cancelEffect ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (currentTurn === null) return;
                if (mode === "failed") {
                  controller.interceptPrompt(currentTurn, currentTurn.promptSequence);
                } else {
                  controller.interceptPrompt(currentTurn, currentTurn.promptSequence, {
                    stopReason: mode,
                  });
                }
              }),
            ),
          );
        }),
        ...(options?.hasAccountChanged === false
          ? {}
          : {
              accountChanged: Effect.sync(() => {
                pollCalls += 1;
                return changed();
              }),
            }),
        ...(options?.hasGracefulShutdown === false
          ? {}
          : {
              gracefulShutdown: Effect.suspend(() => {
                events.push("gracefulShutdown");
                return options?.gracefulShutdownEffect ?? Effect.void;
              }),
            }),
      };
      return rt as AcpSessionRuntime.AcpSessionRuntime["Service"];
    };

    let runtime = makeRuntime();

    const controller = createAcpAccountSwitchRolloverController<FakeTurn, string>({
      scope,
      transitionPermit,
      callbackPermit,
      getRuntime: () => runtime,
      closeScope: Effect.sync(() => {
        events.push("closeScope");
      }),
      isLive: (c) => currentTurn === c && !c.finalized && !c.interrupted && !c.interruptRequested,
      isSafe: () => isSafe,
      onArmed: () =>
        Effect.sync(() => {
          events.push("armed");
        }),
      prepare: () =>
        Effect.sync(() => {
          events.push("prepare");
          return options?.prepareSubagents ?? [];
        }),
      resume: () =>
        Effect.suspend(() => {
          events.push("resume");
          runtime = makeRuntime();
          return options?.resumeEffect ?? Effect.void;
        }),
      continueTurn: (c, text) =>
        Effect.suspend(() => {
          c.promptSequence += 1;
          events.push(`continue:${text}`);
          return options?.continueEffect ?? Effect.void;
        }),
      stopTurn: (_c, reason) =>
        Effect.sync(() => {
          events.push(
            `stop:${typeof reason === "string" ? reason : reason === null ? "null" : "error"}`,
          );
          stopReasons.push(reason);
        }),
    });

    return {
      scope,
      turn: currentTurn,
      controller,
      events,
      stopReasons,
      getPollCalls: () => pollCalls,
      setSafe: (v: boolean) => {
        isSafe = v;
      },
      setChanged: (fn: () => boolean) => {
        changed = fn;
      },
      setCurrentTurn: (t: FakeTurn | null) => {
        currentTurn = t;
      },
    };
  });
}

describe("acpAccountSwitchRollover", () => {
  it("builds continuation prompts with and without stopped subagents", () => {
    assert.strictEqual(buildAccountSwitchRolloverPrompt([]), "Continue where you left off.");
    assert.strictEqual(
      buildAccountSwitchRolloverPrompt([
        { nativeTaskId: "sub-1", title: "  Explore parser  " },
        { nativeTaskId: "sub-2", title: null },
        { nativeTaskId: "sub-3", title: "   " },
      ]),
      "Continue where you left off. Active subagents were stopped during the process restart (Explore parser (sub-1), sub-2, sub-3); check their state or relaunch them if still needed.",
    );
  });

  it.effect("does not start watcher when runtime omits accountChanged or gracefulShutdown", () =>
    Effect.gen(function* () {
      const noAccount = yield* makeHarness({
        hasAccountChanged: false,
        accountChanged: () => true,
      });
      yield* noAccount.controller.onTurnStarted(noAccount.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS * 3} millis`);
      assert.deepEqual(noAccount.events, []);
      yield* Scope.close(noAccount.scope, Exit.void);

      const noGrace = yield* makeHarness({
        hasGracefulShutdown: false,
        accountChanged: () => true,
      });
      yield* noGrace.controller.onTurnStarted(noGrace.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS * 3} millis`);
      assert.strictEqual(noGrace.getPollCalls(), 0);
      assert.deepEqual(noGrace.events, []);
      yield* Scope.close(noGrace.scope, Exit.void);
    }),
  );

  it.effect(
    "polls every 5s when unchanged, 1s while waiting for safe point, and rolls over in order",
    () =>
      Effect.gen(function* () {
        let accountDirty = false;
        const h = yield* makeHarness({
          accountChanged: () => accountDirty,
          prepareSubagents: [{ nativeTaskId: "sub-a", title: "Worker" }],
        });
        h.setSafe(false);
        yield* h.controller.onTurnStarted(h.turn);

        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.strictEqual(h.getPollCalls(), 1);
        assert.deepEqual(h.events, []);

        // Account changes, but safe-point is false -> switches to 1s polling.
        accountDirty = true;
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.strictEqual(h.getPollCalls(), 2);
        assert.deepEqual(h.events, []);

        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS} millis`);
        assert.strictEqual(h.getPollCalls(), 3);
        assert.deepEqual(h.events, []);

        // Safe point reached -> executes rollover strictly in order.
        h.setSafe(true);
        accountDirty = true;
        const originalChanged = () => {
          const was = accountDirty;
          if (h.events.includes("resume")) accountDirty = false;
          return was;
        };
        h.setChanged(originalChanged);
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS} millis`);

        assert.deepEqual(h.events, [
          "armed",
          "cancel",
          "prepare",
          "gracefulShutdown",
          "closeScope",
          "resume",
          "continue:Continue where you left off. Active subagents were stopped during the process restart (Worker (sub-a)); check their state or relaunch them if still needed.",
        ]);
        yield* Scope.close(h.scope, Exit.void);
      }),
  );

  it.effect("delays rollover while steer is pending until progress clears it", () =>
    Effect.gen(function* () {
      let accountDirty = true;
      const h = yield* makeHarness({
        accountChanged: () => {
          if (h.events.includes("resume")) accountDirty = false;
          return accountDirty;
        },
      });
      yield* h.controller.onTurnStarted(h.turn);
      h.controller.setSteerPending(h.turn, true);

      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h.events, []);

      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS} millis`);
      assert.deepEqual(h.events, []);

      h.controller.setSteerPending(h.turn, false);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS} millis`);
      assert.include(h.events, "continue:Continue where you left off.");
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect("proceeds with rollover when old prompt fails during cancel", () =>
    Effect.gen(function* () {
      let dirty = true;
      const h = yield* makeHarness({
        accountChanged: () => {
          if (h.events.includes("resume")) dirty = false;
          return dirty;
        },
        autoCancelOutcome: "failed",
      });
      yield* h.controller.onTurnStarted(h.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h.events, [
        "armed",
        "cancel",
        "prepare",
        "gracefulShutdown",
        "closeScope",
        "resume",
        "continue:Continue where you left off.",
      ]);
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect("does not restart runtime if old prompt completes naturally with end_turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        accountChanged: () => true,
        autoCancelOutcome: "end_turn",
      });
      yield* h.controller.onTurnStarted(h.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h.events, ["armed", "cancel"]);
      assert.deepEqual(h.stopReasons, []);
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect("fails turn cleanly and closes scope when cancel times out after 10s", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        accountChanged: () => true,
        autoCancelOutcome: "hang",
      });
      yield* h.controller.onTurnStarted(h.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h.events, ["armed", "cancel"]);

      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_CANCEL_TIMEOUT_MS} millis`);
      assert.deepEqual(h.events, ["armed", "cancel", "stop:timeout", "closeScope"]);
      assert.deepEqual(h.stopReasons, ["timeout"]);
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect(
    "Stop aborts immediately during cancel, uninterruptible gracefulShutdown, and resume",
    () =>
      Effect.gen(function* () {
        // 1. Stop during cancel wait (before interception)
        const h1 = yield* makeHarness({
          accountChanged: () => true,
          autoCancelOutcome: "hang",
        });
        yield* h1.controller.onTurnStarted(h1.turn);
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.deepEqual(h1.events, ["armed", "cancel"]);
        h1.turn.interruptRequested = true;
        h1.controller.abortActiveRollover(h1.turn.providerTurnId);
        yield* TestClock.adjust("0 millis");
        assert.deepEqual(h1.events, ["armed", "cancel", "stop:null"]);
        yield* Scope.close(h1.scope, Exit.void);

        // 2. Stop during uninterruptible gracefulShutdown skips waiting and closes scope
        const graceGate = yield* Deferred.make<void>();
        const h2 = yield* makeHarness({
          accountChanged: () => true,
          gracefulShutdownEffect: Effect.uninterruptible(Deferred.await(graceGate)),
        });
        yield* h2.controller.onTurnStarted(h2.turn);
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.deepEqual(h2.events, ["armed", "cancel", "prepare", "gracefulShutdown"]);
        h2.turn.interruptRequested = true;
        h2.controller.abortActiveRollover(h2.turn.providerTurnId);
        yield* TestClock.adjust("0 millis");
        assert.deepEqual(h2.events, [
          "armed",
          "cancel",
          "prepare",
          "gracefulShutdown",
          "closeScope",
          "stop:interrupted",
        ]);
        yield* Deferred.succeed(graceGate, undefined);
        yield* Scope.close(h2.scope, Exit.void);

        // 3. Stop during resume immediately aborts and closes scope
        const resumeGate = yield* Deferred.make<void>();
        const h3 = yield* makeHarness({
          accountChanged: () => true,
          resumeEffect: Deferred.await(resumeGate),
        });
        yield* h3.controller.onTurnStarted(h3.turn);
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.deepEqual(h3.events, [
          "armed",
          "cancel",
          "prepare",
          "gracefulShutdown",
          "closeScope",
          "resume",
        ]);
        h3.turn.interruptRequested = true;
        h3.controller.abortActiveRollover(h3.turn.providerTurnId);
        yield* TestClock.adjust("0 millis");
        assert.deepEqual(h3.events, [
          "armed",
          "cancel",
          "prepare",
          "gracefulShutdown",
          "closeScope",
          "resume",
          "stop:interrupted",
          "closeScope",
        ]);
        yield* Scope.close(h3.scope, Exit.void);
      }),
  );

  it.effect("stops cleanly when resume or continueTurn fails", () =>
    Effect.gen(function* () {
      const h1 = yield* makeHarness({
        accountChanged: () => true,
        resumeEffect: Effect.fail("resume-boom"),
      });
      yield* h1.controller.onTurnStarted(h1.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h1.stopReasons, [{ cause: "resume-boom" }]);
      assert.include(h1.events, "closeScope");
      yield* Scope.close(h1.scope, Exit.void);

      const h2 = yield* makeHarness({
        accountChanged: () => true,
        continueEffect: Effect.fail("continue-boom"),
      });
      yield* h2.controller.onTurnStarted(h2.turn);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      assert.deepEqual(h2.stopReasons, [{ cause: "continue-boom" }]);
      yield* Scope.close(h2.scope, Exit.void);
    }),
  );

  it.effect("caps rollovers at MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN per turn", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ accountChanged: () => true });
      yield* h.controller.onTurnStarted(h.turn);
      for (let i = 0; i < MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN + 2; i += 1) {
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
      }
      const resumes = h.events.filter((e) => e === "resume");
      assert.strictEqual(resumes.length, MAX_ACCOUNT_SWITCH_ROLLOVERS_PER_TURN);
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect("stopTracking halts watcher on turn end and session close", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ accountChanged: () => true });
      yield* h.controller.onTurnStarted(h.turn);
      yield* h.controller.stopTracking(h.turn.providerTurnId);
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS * 2} millis`);
      assert.strictEqual(h.getPollCalls(), 0);
      assert.deepEqual(h.events, []);

      // Session close prevents future turns from starting watchers.
      yield* h.controller.stopTracking();
      yield* h.controller.onTurnStarted(makeTurn("turn-2"));
      yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS * 2} millis`);
      assert.strictEqual(h.getPollCalls(), 0);
      yield* Scope.close(h.scope, Exit.void);
    }),
  );

  it.effect(
    "adapter controller reads replaced openAgentRequests Set dynamically for safepoint and quarantine",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const transitionPermit = yield* Semaphore.make(1);
        const callbackPermit = yield* Semaphore.make(1);
        const generation = yield* Ref.make(0);
        const activeSessionId = yield* Ref.make<string | null>("sess-1");
        const loadingSessionId = yield* Ref.make<string | null>(null);
        const activeSelection = yield* Ref.make<ModelSelection | null>(null);
        const runtimeRestartRequired = yield* Ref.make(false);
        const pendingRuntimeRequests = yield* Ref.make(new Map<string, unknown>());
        const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());

        let openAgentRequests = new Set<string>();
        let changed = false;
        let spawns = 0;

        const makeRt = () =>
          ({
            cancel: Effect.sync(() => {
              controller.interceptPrompt(turn, turn.promptSequence, { stopReason: "cancelled" });
            }),
            accountChanged: Effect.sync(() => changed),
            gracefulShutdown: Effect.void,
            drainEvents: Effect.void,
            prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          }) as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        let runtime = makeRt();
        const dispatched = Deferred.makeUnsafe<void, never>();
        Deferred.doneUnsafe(dispatched, Exit.void);
        const turn = {
          providerTurnId: ProviderTurnId.make("turn-adapter-1"),
          promptSequence: 1,
          nativeThreadId: "sess-1",
          input: {
            threadId: ThreadId.make("thread-1"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("inst-1"),
              model: "test-model",
            },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/tmp",
            }),
          },
          tools: new Map<string, unknown>(),
          subagents: new Map(),
          backgroundCommands: new Map<string, unknown>(),
          runtime,
          finalized: false,
          interrupted: false,
          interruptRequested: false,
          promptSettled: false,
          promptDispatched: dispatched,
          promptWireSettled: Deferred.makeUnsafe<void, never>(),
          foregroundIdle: Deferred.makeUnsafe<void>(),
          replyOpen: false,
          promptSentAt: null as number | null,
          inactivityWatchdog: undefined,
          turnOutcomeCheck: undefined,
          inactivityOutcomeCheck: undefined,
        };
        const activeTurn = yield* Ref.make<typeof turn | null>(turn);

        const controller = createAcpAccountSwitchRolloverAdapterController({
          sessionScope: scope,
          runtimeTransitionPermit: transitionPermit,
          runtimeCallbackPermit: callbackPermit,
          runtimeCallbackGeneration: generation,
          activeTurn,
          activeSessionId,
          loadingSessionId,
          activeSelection,
          runtimeRestartRequired,
          pendingRuntimeRequests,
          runningBackgroundTaskIds,
          openAgentRequests: () => openAgentRequests,
          agentRequests: new Set(),
          steerInjections: new Map(),
          getRuntime: () => runtime,
          takeRuntimeScope: () => undefined,
          foregroundIdleController: undefined,
          promptInactivityTimeoutMillis: undefined,
          onTurnRuntimeReady: undefined,
          watchPromptOutcome: undefined,
          promptFailure: undefined,
          clearPromptDelivery: () => {},
          isBlockingTool: () => false,
          subagentBlocksSettlement: () => false,
          quarantineNativeTransport: () => Effect.void,
          advanceCallbackGeneration: Ref.updateAndGet(generation, (n) => n + 1),
          closeTextStreams: () => Effect.void,
          emitSubagent: () => Effect.void,
          stopSubagentTranscriptFollower: () => Effect.void,
          startAcpRuntime: () =>
            Effect.sync(() => {
              spawns += 1;
              openAgentRequests = new Set<string>();
              runtime = makeRt();
              return {
                sessionId: "sess-1",
                initializeResult: { protocolVersion: 1 },
                sessionSetupResult: { sessionId: "sess-1" },
                modelConfigId: "model",
              } as unknown as AcpSessionRuntime.AcpSessionRuntimeStartResult;
            }),
          setActiveSessionSetup: () => Effect.void,
          configureSession: () => Effect.void,
          watchPromptInactivity: () => Effect.void,
          followPrompt: (c) =>
            Effect.sync(() => {
              c.promptSequence += 1;
              Deferred.doneUnsafe(c.promptDispatched, Exit.void);
            }),
          requireRuntimeRestart: Effect.void,
          terminalizeOpenForegroundTools: () => Effect.void,
          finalizeTurn: () => Effect.void,
        });

        yield* controller.onTurnStarted(turn);
        openAgentRequests = new Set(["req-99"]);
        changed = true;
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.strictEqual(spawns, 0);

        openAgentRequests.delete("req-99");
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_SAFEPOINT_POLL_MS} millis`);
        assert.strictEqual(spawns, 1);

        openAgentRequests.add("req-100");
        yield* TestClock.adjust(`${ACCOUNT_SWITCH_ROLLOVER_POLL_MS} millis`);
        assert.strictEqual(spawns, 1);

        yield* controller.stopTracking();
        yield* Scope.close(scope, Exit.void);
      }),
  );
});
