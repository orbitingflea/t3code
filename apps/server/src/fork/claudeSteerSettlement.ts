export function takeHeldResult<TResult>(
  context: { heldResult: TResult | undefined },
  isAbortResult: (result: TResult) => boolean,
): { readonly status: "completed" | "interrupted"; readonly result: TResult } | undefined {
  const result = context.heldResult;
  if (result === undefined) return undefined;
  context.heldResult = undefined;
  return {
    status: isAbortResult(result) ? "interrupted" : "completed",
    result,
  };
}
