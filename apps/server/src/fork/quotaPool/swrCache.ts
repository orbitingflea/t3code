import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

export interface SwrCacheOptions<V> {
  readonly ttlMs: number;
  readonly staleMaxAgeMs: number;
  readonly retryCooldownMs: number;
  readonly forceCooldownMs?: number;
  readonly maxEntries?: number;
  readonly isCacheable?: (value: V) => boolean;
  readonly isStaleUsable?: (value: V) => boolean;
}

export interface SwrCache<V, E = never> {
  readonly get: (
    key: string,
    fetch: Effect.Effect<V, E>,
    options?: {
      readonly force?: boolean | undefined;
      readonly staleMaxAgeMs?: number | undefined;
    },
  ) => Effect.Effect<V, E>;
  readonly warm: (
    key: string,
    fetch: Effect.Effect<V, E>,
    warmTtlMs?: number,
  ) => Effect.Effect<void>;
  readonly peek: (key: string) => Effect.Effect<V | undefined>;
  readonly staleError: (key: string) => Effect.Effect<E | undefined>;
}

interface CacheEntry<V> {
  readonly fetchedAtMs: number;
  readonly generation: number;
  readonly value: V;
}

interface InFlightFetch<V, E> {
  readonly fiber: Fiber.Fiber<Result.Result<V, E>>;
  readonly forced: boolean;
}

interface RefreshError<E> {
  readonly generation: number;
  readonly error: E;
}

export const makeSwrCache = Effect.fn("SwrCache.make")(function* <V, E = never>(
  options: SwrCacheOptions<V>,
): Effect.fn.Return<SwrCache<V, E>> {
  const scope = yield* Effect.serviceOption(Scope.Scope);
  const entries = new Map<string, CacheEntry<V>>();
  const inFlight = new Map<string, InFlightFetch<V, E>>();
  const lastAttemptAt = new Map<string, number>();
  const lastErrors = new Map<string, RefreshError<E>>();
  let nextGeneration = 0;

  const isCacheable = options.isCacheable ?? (() => true);
  const isStaleUsable = options.isStaleUsable ?? (() => true);
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;

  const forkBackground = <A, Err>(effect: Effect.Effect<A, Err>) =>
    Option.isSome(scope) ? Effect.forkIn(effect, scope.value) : Effect.forkDetach(effect);

  const setBounded = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  const putEntry = (key: string, entry: CacheEntry<V>) => {
    const current = entries.get(key);
    if (current !== undefined && entry.generation <= current.generation) return;
    setBounded(entries, key, entry);
    const existingErr = lastErrors.get(key);
    if (existingErr !== undefined && entry.generation >= existingErr.generation) {
      lastErrors.delete(key);
    }
  };

  const startFetch = (
    key: string,
    fetch: Effect.Effect<V, E>,
    forced: boolean,
  ): Effect.Effect<Fiber.Fiber<Result.Result<V, E>>> =>
    Effect.suspend(() => {
      const existing = inFlight.get(key);
      if (existing !== undefined && (!forced || existing.forced)) {
        return Effect.succeed(existing.fiber);
      }
      const generation = ++nextGeneration;
      let startedFiber: Fiber.Fiber<Result.Result<V, E>> | undefined;
      const run = Effect.gen(function* () {
        setBounded(lastAttemptAt, key, yield* Clock.currentTimeMillis);
        const outcome = yield* Effect.result(fetch);
        if (Result.isFailure(outcome)) {
          const latestGen = Math.max(
            entries.get(key)?.generation ?? 0,
            lastErrors.get(key)?.generation ?? 0,
          );
          if (generation >= latestGen) {
            setBounded(lastErrors, key, { generation, error: outcome.failure });
          }
          return outcome;
        }
        const value = outcome.success;
        if (isCacheable(value)) {
          putEntry(key, {
            fetchedAtMs: yield* Clock.currentTimeMillis,
            generation,
            value,
          });
        }
        return outcome;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(key)?.fiber === startedFiber) {
              inFlight.delete(key);
            }
          }),
        ),
        Effect.withTracerEnabled(false),
      );
      return forkBackground(run).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            startedFiber = fiber;
            inFlight.set(key, { fiber, forced });
          }),
        ),
      );
    });

  const awaitFetch = (fiber: Fiber.Fiber<Result.Result<V, E>>): Effect.Effect<V, E> =>
    Fiber.join(fiber).pipe(Effect.flatMap(Effect.fromResult));

  const get: SwrCache<V, E>["get"] = Effect.fn("SwrCache.get")(function* (
    key: string,
    fetch: Effect.Effect<V, E>,
    getOptions?: {
      readonly force?: boolean | undefined;
      readonly staleMaxAgeMs?: number | undefined;
    },
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = entries.get(key);

    if (getOptions?.force) {
      if (
        options.forceCooldownMs !== undefined &&
        cached !== undefined &&
        nowMs - cached.fetchedAtMs < options.forceCooldownMs
      ) {
        return cached.value;
      }
      const fiber = yield* startFetch(key, fetch, true);
      return yield* awaitFetch(fiber);
    }

    if (cached !== undefined) {
      const ageMs = nowMs - cached.fetchedAtMs;
      const staleMaxAgeMs = Math.min(
        options.staleMaxAgeMs,
        getOptions?.staleMaxAgeMs ?? options.staleMaxAgeMs,
      );
      if (ageMs < Math.min(options.ttlMs, staleMaxAgeMs)) {
        return cached.value;
      }
      if (ageMs < staleMaxAgeMs && isStaleUsable(cached.value)) {
        const lastAttempt = lastAttemptAt.get(key) ?? Number.NEGATIVE_INFINITY;
        if (!inFlight.has(key) && nowMs - lastAttempt >= options.retryCooldownMs) {
          yield* startFetch(key, fetch, false);
        }
        return cached.value;
      }
    }

    const fiber = yield* startFetch(key, fetch, false);
    return yield* awaitFetch(fiber);
  });

  const warm: SwrCache<V, E>["warm"] = Effect.fn("SwrCache.warm")(function* (
    key: string,
    fetch: Effect.Effect<V, E>,
    warmTtlMs: number = options.ttlMs,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = entries.get(key);
    if (cached !== undefined && nowMs - cached.fetchedAtMs < warmTtlMs) return;
    const lastAttempt = lastAttemptAt.get(key) ?? Number.NEGATIVE_INFINITY;
    if (inFlight.has(key) || nowMs - lastAttempt < options.retryCooldownMs) return;
    const fiber = yield* startFetch(key, fetch, false);
    yield* Fiber.join(fiber).pipe(Effect.ignore);
  });

  const staleError: SwrCache<V, E>["staleError"] = Effect.fn("SwrCache.staleError")(function* (
    key: string,
  ) {
    const recorded = lastErrors.get(key);
    if (recorded === undefined) return undefined;
    const cached = entries.get(key);
    if (cached === undefined) return recorded.error;
    const nowMs = yield* Clock.currentTimeMillis;
    return recorded.generation > cached.generation && nowMs - cached.fetchedAtMs >= options.ttlMs
      ? recorded.error
      : undefined;
  });

  const peek: SwrCache<V, E>["peek"] = Effect.fn("SwrCache.peek")(function* (key: string) {
    const cached = entries.get(key);
    if (cached === undefined) return undefined;
    const nowMs = yield* Clock.currentTimeMillis;
    return nowMs - cached.fetchedAtMs < options.staleMaxAgeMs ? cached.value : undefined;
  });

  return {
    get,
    warm,
    peek,
    staleError,
  };
});
