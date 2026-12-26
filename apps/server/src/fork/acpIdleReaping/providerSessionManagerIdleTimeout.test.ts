import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import { makeIdleSessionHarness } from "../acpIdlePinning/providerSessionManagerIdle.testkit.ts";

const {
  MODEL_SELECTION,
  RUNTIME_POLICY,
  makeTestLayer: makeBaseTestLayer,
  seedThread,
} = makeIdleSessionHarness({
  instanceId: "antigravity-idle-timeout-test",
  envId: "env-idle-timeout-test",
  port: 43125,
  projectId: "project-idle-timeout",
  title: "Idle timeout thread",
});

const ACP_NO_NATIVE_RESUME = {
  ...AcpProviderCapabilities,
  turns: {
    ...AcpProviderCapabilities.turns,
    supportsNativeResume: false,
  },
};

const makeTestLayer = (options: Omit<Parameters<typeof makeBaseTestLayer>[0], "capabilities">) =>
  makeBaseTestLayer({ ...options, capabilities: ACP_NO_NATIVE_RESUME });

describe("ProviderSessionManagerV2 resumable ACP idle timeout & dynamic growth guard", () => {
  it.effect(
    "releases a resumable ACP session after 2 minutes even when supportsNativeResume is false",
    () =>
      Effect.gen(function* () {
        const counters = yield* Ref.make({ opens: 0, closes: 0 });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread-acp-resumable-2m");
          const providerSessionId = yield* seedThread(threadId);

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          yield* TestClock.adjust("119 seconds");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("1 second");
          assert.equal((yield* Ref.get(counters)).closes, 1);
          assert.equal(yield* manager.isLive(providerSessionId), false);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              getCanResumeAfterRestart: () => true,
              counters,
            }),
          ),
        );
      }),
  );

  it.effect("extends an armed 2-minute timer to 30 minutes on downgrade", () =>
    Effect.gen(function* () {
      let resumable = true;
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-acp-dynamic-growth");
        const providerSessionId = yield* seedThread(threadId);

        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // Flip to non-resumable while the 2-minute timer is already armed.
        yield* TestClock.adjust("1 minute");
        resumable = false;

        // At 2 minutes the armed timer wakes up, sees 30m > 2m, and extends by 28m instead of reaping.
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* Ref.get(counters)).closes, 0);
        assert.equal(yield* manager.isLive(providerSessionId), true);

        // Still alive at 29m59s.
        yield* TestClock.adjust("27 minutes");
        yield* TestClock.adjust("59 seconds");
        assert.equal((yield* Ref.get(counters)).closes, 0);

        // Released at 30m.
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Ref.get(counters)).closes, 1);
        assert.equal(yield* manager.isLive(providerSessionId), false);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            getCanResumeAfterRestart: () => resumable,
            counters,
          }),
        ),
      );
    }),
  );

  it.effect(
    "extends wait to 30 minutes when canResumeAfterRestart flips false during an idle-pin deferral window",
    () =>
      Effect.gen(function* () {
        let resumable = true;
        let pinned = true;
        const counters = yield* Ref.make({ opens: 0, closes: 0 });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread-acp-pin-growth");
          const providerSessionId = yield* seedThread(threadId);

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          // At 2m, idlePinState defers release and sleeps another 2m recheck interval.
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          // Pin clears and resumability drops before the 2m recheck finishes.
          pinned = false;
          resumable = false;

          // At 4m, the recheck sees 30m > 2m and extends by 28m (to 32m total).
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("27 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("1 second");
          assert.equal((yield* Ref.get(counters)).closes, 1);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              getCanResumeAfterRestart: () => resumable,
              idlePinState: Effect.sync(() => ({ active: pinned })),
              counters,
            }),
          ),
        );
      }),
  );
});
