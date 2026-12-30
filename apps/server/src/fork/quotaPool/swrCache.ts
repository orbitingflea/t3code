import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
    options?: { readonly force?: boolean | undefined },
  ) => Effect.Effect<V, E>;
  readonly warm: (
    key: string,
    fetch: Effect.Effect<V, E>,
    warmTtlMs?: number,
  ) => Effect.Effect<void>;
  readonly peek: (key: string) => V | undefined;
}

interface CacheEntry<V> {
  readonly fetchedAtMs: number;
  readonly generation: number;
  readonly value: V;
}

export const makeSwrCache = Effect.fn("SwrCache.make")(function* <V, E = never>(
  options: SwrCacheOptions<V>,
): Effect.fn.Return<SwrCache<V, E>> {
  const scope = yield* Effect.serviceOption(Scope.Scope);
  const entries = new Map<string, CacheEntry<V>>();
  const inFlight = new Map<string, Deferred.Deferred<V, E>>();
  const lastAttemptAt = new Map<string, number>();
  let nextGeneration = 0;

  const isCacheable = options.isCacheable ?? (() => true);
  const isStaleUsable = options.isStaleUsable ?? (() => true);
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;

  const forkBackground = <A, Err>(effect: Effect.Effect<A, Err>) =>
    Option.isSome(scope) ? Effect.forkIn(effect, scope.value) : Effect.forkDetach(effect);

  const putEntry = (key: string, entry: CacheEntry<V>) => {
    const current = entries.get(key);
    if (current !== undefined && entry.generation <= current.generation) return;
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
      lastAttemptAt.delete(oldestKey);
    }
  };

  const startFetch = (
    key: string,
    fetch: Effect.Effect<V, E>,
    joinInFlight: boolean,
  ): Effect.Effect<Deferred.Deferred<V, E>> =>
    Effect.suspend(() => {
      if (joinInFlight) {
        const existing = inFlight.get(key);
        if (existing !== undefined) return Effect.succeed(existing);
      }
      const deferred = Deferred.makeUnsafe<V, E>();
      const generation = ++nextGeneration;
      inFlight.set(key, deferred);
      const run = Effect.gen(function* () {
        lastAttemptAt.set(key, yield* Clock.currentTimeMillis);
        const value = yield* fetch;
        if (isCacheable(value)) {
          putEntry(key, {
            fetchedAtMs: yield* Clock.currentTimeMillis,
            generation,
            value,
          });
        }
        return value;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (inFlight.get(key) === deferred) {
              inFlight.delete(key);
            }
          }).pipe(Effect.andThen(Deferred.done(deferred, exit))),
        ),
        Effect.ignore,
        Effect.withTracerEnabled(false),
      );
      return forkBackground(run).pipe(Effect.as(deferred));
    });

  const get: SwrCache<V, E>["get"] = Effect.fn("SwrCache.get")(function* (
    key: string,
    fetch: Effect.Effect<V, E>,
    getOptions?: { readonly force?: boolean | undefined },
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
      const deferred = yield* startFetch(key, fetch, false);
      return yield* Deferred.await(deferred);
    }

    if (cached !== undefined) {
      const ageMs = nowMs - cached.fetchedAtMs;
      if (ageMs < options.ttlMs) {
        return cached.value;
      }
      if (ageMs < options.staleMaxAgeMs && isStaleUsable(cached.value)) {
        const lastAttempt = lastAttemptAt.get(key) ?? Number.NEGATIVE_INFINITY;
        if (!inFlight.has(key) && nowMs - lastAttempt >= options.retryCooldownMs) {
          yield* startFetch(key, fetch, true);
        }
        return cached.value;
      }
    }

    const deferred = yield* startFetch(key, fetch, true);
    return yield* Deferred.await(deferred);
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
    const deferred = yield* startFetch(key, fetch, true);
    yield* Deferred.await(deferred).pipe(Effect.ignore);
  });

  return {
    get,
    warm,
    peek: (key) => entries.get(key)?.value,
  };
});
