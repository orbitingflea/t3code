import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import {
  clearSteeredTurn,
  shouldHoldAbortedSteer,
  takeHeldResult,
} from "./claudeSteerSettlement.ts";

describe("claudeSteerSettlement", () => {
  it("holds an aborted steer result only when un-interrupted, steered, aborted, and a steer stays queued", () => {
    assert.isTrue(shouldHoldAbortedSteer({ pendingSteers: { size: 1 } }, false, true, true));
    assert.isFalse(shouldHoldAbortedSteer({ pendingSteers: { size: 0 } }, false, true, true));
    assert.isFalse(shouldHoldAbortedSteer({ pendingSteers: { size: 1 } }, true, true, true));
    assert.isFalse(shouldHoldAbortedSteer({ pendingSteers: { size: 1 } }, false, false, true));
    assert.isFalse(shouldHoldAbortedSteer({ pendingSteers: { size: 1 } }, false, true, false));
  });

  it("consumes a held result and classifies abort vs normal completion", () => {
    const abortedContext: { heldResult: { readonly reason: string } | undefined } = {
      heldResult: { reason: "aborted_tools" },
    };
    const aborted = takeHeldResult(abortedContext, (result) => result.reason === "aborted_tools");
    assert.deepEqual(aborted, { status: "interrupted", result: { reason: "aborted_tools" } });
    assert.isUndefined(abortedContext.heldResult);

    const completedContext: { heldResult: { readonly reason: string } | undefined } = {
      heldResult: { reason: "end_turn" },
    };
    const completed = takeHeldResult(
      completedContext,
      (result) => result.reason === "aborted_tools",
    );
    assert.deepEqual(completed, { status: "completed", result: { reason: "end_turn" } });
    assert.isUndefined(completedContext.heldResult);

    assert.throws(
      () => takeHeldResult({ heldResult: undefined }, () => false),
      /Expected heldResult to be defined/,
    );
  });

  it.effect("removes a finalized turn from steeredTurns without mutating the prior Set", () =>
    Effect.gen(function* () {
      const initial = new Set(["turn-1", "turn-2"]);
      const ref = yield* Ref.make(initial);

      yield* clearSteeredTurn(ref, "turn-missing");
      assert.strictEqual(yield* Ref.get(ref), initial);

      yield* clearSteeredTurn(ref, "turn-1");
      const updated = yield* Ref.get(ref);
      assert.notStrictEqual(updated, initial);
      assert.isTrue(initial.has("turn-1"));
      assert.isFalse(updated.has("turn-1"));
      assert.isTrue(updated.has("turn-2"));
    }),
  );
});
