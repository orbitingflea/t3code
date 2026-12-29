import type { SpeechSynthesisCatalog } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

/**
 * Queries each target at most once in order for the first catalog with voices, falling back to the
 * first voiceless catalog (which still reports missing setup such as an API key).
 */
export function resolveReplyVoiceCatalog<Target, E, R>(
  targets: ReadonlyArray<Target>,
  fetchCatalog: (target: Target) => Effect.Effect<SpeechSynthesisCatalog, E, R>,
): Effect.Effect<SpeechSynthesisCatalog | null, E, R> {
  const [first, ...rest] = targets;
  if (first === undefined) return Effect.succeed(null);
  if (rest.length === 0) return fetchCatalog(first);
  return Effect.gen(function* () {
    let fallback: SpeechSynthesisCatalog | null = null;
    let lastOutcome = yield* Effect.result(fetchCatalog(first));
    for (let index = 0; ; index++) {
      if (Result.isSuccess(lastOutcome)) {
        if (lastOutcome.success.models.some((model) => model.voices.length > 0)) {
          return lastOutcome.success;
        }
        fallback ??= lastOutcome.success;
      }
      const next = rest[index];
      if (next === undefined) break;
      lastOutcome = yield* Effect.result(fetchCatalog(next));
    }
    if (fallback !== null) return fallback;
    return Result.isSuccess(lastOutcome)
      ? lastOutcome.success
      : yield* Effect.fail(lastOutcome.failure);
  });
}
