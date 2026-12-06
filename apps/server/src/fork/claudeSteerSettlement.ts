import type * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export function shouldHoldAbortedSteer(
  context: { readonly pendingSteers: { readonly size: number } },
  interrupted: boolean,
  wasSteered: boolean,
  isAbortResult: boolean,
): boolean {
  return !interrupted && wasSteered && context.pendingSteers.size > 0 && isAbortResult;
}

export function takeHeldResult<TResult>(
  context: { heldResult: TResult | undefined },
  isAbortResult: (result: TResult) => boolean,
): { readonly status: "completed" | "interrupted"; readonly result: TResult } {
  const result = context.heldResult;
  if (result === undefined) {
    throw new Error("Expected heldResult to be defined");
  }
  context.heldResult = undefined;
  return {
    status: isAbortResult(result) ? "interrupted" : "completed",
    result,
  };
}

export const clearSteeredTurn = <T>(ref: Ref.Ref<Set<T>>, turnId: T): Effect.Effect<void> =>
  Ref.update(ref, (current) => {
    if (!current.has(turnId)) return current;
    const next = new Set(current);
    next.delete(turnId);
    return next;
  });
