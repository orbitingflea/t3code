import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { makeClosingSessionReopenGate } from "./closingSessionReopenGate.ts";

describe("makeClosingSessionReopenGate", () => {
  it.effect(
    "awaits a removed session until its deferred completes and unregisters idempotently",
    () =>
      Effect.gen(function* () {
        const gate = yield* makeClosingSessionReopenGate();
        const closed = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();

        const [outcome, value] = yield* gate.trackRemoval(
          "ps-1",
          closed,
          Effect.succeed(["removed", 42] as const),
        );
        assert.strictEqual(outcome, "removed");
        assert.strictEqual(value, 42);

        const waiter = yield* gate
          .awaitClosed("ps-1", 5_000)
          .pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(finished));

        yield* Deferred.succeed(closed, undefined);
        yield* Fiber.join(waiter);
        assert.isTrue(yield* Deferred.isDone(finished));

        yield* gate.unregister("ps-1", closed);
        yield* gate.unregister("ps-1", closed);
        yield* gate.awaitClosed("ps-1", 5_000);
      }),
  );

  it.effect("does not register when sessionClosed is omitted or removal keeps the entry", () =>
    Effect.gen(function* () {
      const gate = yield* makeClosingSessionReopenGate();
      const closed = yield* Deferred.make<void>();

      yield* gate.trackRemoval("ps-omit", undefined, Effect.succeed(["removed", "ok"] as const));
      yield* gate.trackRemoval("ps-kept", closed, Effect.succeed(["kept", "ok"] as const));

      yield* gate.awaitClosed("ps-omit", 5_000);
      yield* gate.awaitClosed("ps-kept", 5_000);
    }),
  );

  it.effect("unregisters on failed removal without leaking a closing entry", () =>
    Effect.gen(function* () {
      const gate = yield* makeClosingSessionReopenGate();
      const closed = yield* Deferred.make<void>();

      const exit = yield* gate
        .trackRemoval("ps-fail", closed, Effect.fail("boom"))
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      yield* gate.awaitClosed("ps-fail", 5_000);
    }),
  );

  it.effect("keeps the winning remover gate when a concurrent attempt returns changed", () =>
    Effect.gen(function* () {
      const gate = yield* makeClosingSessionReopenGate();
      const closed = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();

      yield* gate.trackRemoval("ps-race", closed, Effect.succeed(["removed", 1] as const));
      yield* gate.trackRemoval("ps-race", closed, Effect.succeed(["changed", 2] as const));

      const waiter = yield* gate
        .awaitClosed("ps-race", 5_000)
        .pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(finished));

      yield* Deferred.succeed(closed, undefined);
      yield* Fiber.join(waiter);
      assert.isTrue(yield* Deferred.isDone(finished));
      yield* gate.unregister("ps-race", closed);
    }),
  );

  it.effect("awaits multiple closing generations for the same key and bounds stuck closes", () =>
    Effect.gen(function* () {
      const gate = yield* makeClosingSessionReopenGate();
      const first = yield* Deferred.make<void>();
      const second = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();

      yield* gate.trackRemoval("ps-multi", first, Effect.succeed(["removed", 1] as const));
      yield* gate.trackRemoval("ps-multi", second, Effect.succeed(["removed", 2] as const));

      const waiter = yield* gate
        .awaitClosed("ps-multi", 5_000)
        .pipe(Effect.andThen(Deferred.succeed(finished, undefined)), Effect.forkChild);
      yield* Deferred.succeed(first, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(finished));

      yield* Deferred.succeed(second, undefined);
      yield* Fiber.join(waiter);
      assert.isTrue(yield* Deferred.isDone(finished));

      yield* gate.unregister("ps-multi", first);
      yield* gate.unregister("ps-multi", second);

      const stuck = yield* Deferred.make<void>();
      yield* gate.trackRemoval("ps-stuck", stuck, Effect.succeed(["removed", 3] as const));
      const stuckWaiter = yield* gate.awaitClosed("ps-stuck", 10).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(10);
      yield* Fiber.join(stuckWaiter);
      yield* gate.unregister("ps-stuck", stuck);
    }),
  );
});
