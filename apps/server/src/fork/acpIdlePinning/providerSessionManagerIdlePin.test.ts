import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { makeIdleSessionHarness } from "./providerSessionManagerIdle.testkit.ts";

const { DRIVER, INSTANCE_ID, MODEL_SELECTION, RUNTIME_POLICY, makeTestLayer, seedThread } =
  makeIdleSessionHarness({
    instanceId: "antigravity-idle-pin-test",
    envId: "env-idle-pin-test",
    port: 43124,
    projectId: "project-idle-pin",
    title: "Idle pin thread",
  });

it.effect(
  "defers idle release while idlePinState is active and expires after maxIdlePinMs of silence",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const pinState = yield* Ref.make<ProviderAdapter.ProviderAdapterV2IdlePinState>({
        active: true,
        lastActivityAtMs: 0,
      });

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-silent-expiry");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // First check at 1_000ms starts pinnedSinceMs = 1_000; silent cap is 1_000 + 3_000 = 4_000ms.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(counters)).closes, 1);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 3_000,
            idlePinState: Ref.get(pinState),
            counters,
          }),
        ),
      );
    }),
);

it.effect(
  "renews the maxIdlePinMs silence budget when idlePinState.lastActivityAtMs advances",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const pinState = yield* Ref.make<ProviderAdapter.ProviderAdapterV2IdlePinState>({
        active: true,
        lastActivityAtMs: 0,
      });

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-renewal");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // T=1_000ms: first deferral pins at 1_000ms.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=3_000ms: daemon reports progress at 2_500ms, renewing pinnedSinceMs to 2_500ms.
        yield* Ref.set(pinState, { active: true, lastActivityAtMs: 2_500 });
        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=5_000ms: past original 4_000ms deadline, still inside 2_500 + 3_000 = 5_500ms.
        yield* TestClock.adjust("2000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));

        // T=6_000ms: past 5_500ms with no newer progress -> expires and releases.
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(counters)).closes, 1);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 3_000,
            idlePinState: Ref.get(pinState),
            counters,
          }),
        ),
      );
    }),
);

it.effect(
  "probes idlePinState before hasPendingBackgroundWork and degrades probe failures safely",
  () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      const probeOrder = yield* Ref.make<ReadonlyArray<string>>([]);
      const shouldFailProbe = yield* Ref.make(false);

      const program = Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-idle-pin-probe-order");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: INSTANCE_ID,
        });
        yield* seedThread(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.deepEqual(yield* Ref.get(probeOrder), ["idlePinState", "hasPendingBackgroundWork"]);

        // A failing idlePinState probe degrades to inactive rather than keeping the session pinned.
        yield* Ref.set(shouldFailProbe, true);
        yield* Ref.set(probeOrder, []);
        yield* TestClock.adjust("1000 millis");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(yield* Ref.get(probeOrder), ["idlePinState", "hasPendingBackgroundWork"]);
      });

      yield* program.pipe(
        Effect.provide(
          makeTestLayer({
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 5_000,
            idlePinState: Effect.gen(function* () {
              yield* Ref.update(probeOrder, (log) => [...log, "idlePinState"]);
              if (yield* Ref.get(shouldFailProbe)) {
                return yield* Effect.die("boom");
              }
              return { active: false };
            }),
            hasPendingBackgroundWork: Effect.gen(function* () {
              yield* Ref.update(probeOrder, (log) => [...log, "hasPendingBackgroundWork"]);
              return !(yield* Ref.get(shouldFailProbe));
            }),
            counters,
          }),
        ),
      );
    }),
);

it.effect.each([
  { name: "an idle session, even while pinned", work: "none", opens: 2 },
  { name: "no session with pending background work", work: "background", opens: 1 },
  { name: "no session with a running turn", work: "turn", opens: 1 },
  { name: "no session with a resumed turn", work: "resume", opens: 1 },
  { name: "no session with a running compaction", work: "compaction", opens: 1 },
] as const)("an account change restarts $name", ({ work, opens }) =>
  Effect.gen(function* () {
    const counters = yield* Ref.make({ opens: 0, closes: 0 });
    const accountChanged = yield* Ref.make(false);

    const program = Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadA = ThreadId.make("thread-idle-pin-acct-a");
      const threadB = ThreadId.make("thread-idle-pin-acct-b");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: INSTANCE_ID,
      });
      yield* seedThread(threadA);
      yield* seedThread(threadB);
      const session = yield* manager.open({
        threadId: threadA,
        providerSessionId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });
      if (work === "turn" || work === "resume" || work === "compaction") {
        const appThread = yield* projectionStore.getThread(threadA);
        const runId = idAllocator.derive.run({ threadId: threadA, ordinal: 1 });
        const input = {
          appThread,
          threadId: threadA,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: {
            id: appThread.activeProviderThreadId!,
            driver: DRIVER,
            providerInstanceId: INSTANCE_ID,
            providerSessionId,
            appThreadId: threadA,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: appThread.createdAt,
            updatedAt: appThread.createdAt,
          },
          message: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            messageId: yield* idAllocator.allocate.message({ threadId: threadA, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        };
        if (work === "turn") {
          yield* session.startTurn(input);
        } else if (work === "resume") {
          yield* session.resumeTurn!({ ...input, messageId: input.message.messageId });
        } else {
          yield* session.compactThread!(input);
        }
      }

      yield* Ref.set(accountChanged, true);
      yield* manager.open({
        threadId: threadB,
        providerSessionId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });
      assert.deepEqual(yield* Ref.get(counters), { opens, closes: opens - 1 });
    });

    yield* program.pipe(
      Effect.provide(
        makeTestLayer({
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 60_000,
          idlePinState: Effect.succeed({ active: true, lastActivityAtMs: 0 }),
          hasPendingBackgroundWork: Effect.succeed(work === "background"),
          accountChanged: Ref.get(accountChanged),
          counters,
        }),
      ),
    );
  }),
);
