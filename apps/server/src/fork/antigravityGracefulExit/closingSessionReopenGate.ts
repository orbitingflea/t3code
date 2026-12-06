import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export interface ClosingSessionReopenGate {
  readonly trackRemoval: <TOutcome extends string, TValue, E, R>(
    key: string,
    sessionClosed: Deferred.Deferred<void> | undefined,
    remove: Effect.Effect<readonly [TOutcome, TValue], E, R>,
  ) => Effect.Effect<readonly [TOutcome, TValue], E, R>;
  readonly unregister: (key: string, sessionClosed: Deferred.Deferred<void>) => Effect.Effect<void>;
  readonly awaitClosed: (key: string, timeoutMs: number) => Effect.Effect<void>;
}

/**
 * Tracks sessions that must finish closing before the same session key reopens.
 * Registers under a per-attempt token before removal so concurrent non-removing attempts
 * cannot clear the winning remover's active gate.
 */
export const makeClosingSessionReopenGate = Effect.fn("ClosingSessionReopenGate.make")(
  function* (): Effect.fn.Return<ClosingSessionReopenGate> {
    const closingSessions = yield* Ref.make(
      new Map<string, ReadonlyMap<symbol, Deferred.Deferred<void>>>(),
    );
    const activeTokenByDeferred = new WeakMap<Deferred.Deferred<void>, symbol>();

    const registerToken = (key: string, token: symbol, closed: Deferred.Deferred<void>) =>
      Ref.update(closingSessions, (current) => {
        const next = new Map(current);
        const entries = new Map(current.get(key));
        entries.set(token, closed);
        next.set(key, entries);
        return next;
      });

    const unregisterToken = (key: string, token: symbol) =>
      Ref.update(closingSessions, (current) => {
        const entries = current.get(key);
        if (entries === undefined || !entries.has(token)) return current;
        const next = new Map(current);
        if (entries.size <= 1) {
          next.delete(key);
        } else {
          const nextEntries = new Map(entries);
          nextEntries.delete(token);
          next.set(key, nextEntries);
        }
        return next;
      });

    const unregister = (key: string, sessionClosed: Deferred.Deferred<void>) =>
      Effect.suspend(() => {
        const token = activeTokenByDeferred.get(sessionClosed);
        if (token === undefined) return Effect.void;
        activeTokenByDeferred.delete(sessionClosed);
        return unregisterToken(key, token);
      });

    const trackRemoval: ClosingSessionReopenGate["trackRemoval"] = (key, sessionClosed, remove) => {
      if (sessionClosed === undefined) return remove;
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const token = Symbol();
          yield* registerToken(key, token, sessionClosed);
          let keptRegistered = false;
          return yield* restore(remove).pipe(
            Effect.tap(([outcome]) =>
              outcome === "removed"
                ? Effect.sync(() => {
                    activeTokenByDeferred.set(sessionClosed, token);
                    keptRegistered = true;
                  })
                : Effect.void,
            ),
            Effect.onExit(() => (keptRegistered ? Effect.void : unregisterToken(key, token))),
          );
        }),
      );
    };

    const awaitClosed = Effect.fn("ClosingSessionReopenGate.awaitClosed")(function* (
      key: string,
      timeoutMs: number,
    ) {
      const pendingCloses = Array.from((yield* Ref.get(closingSessions)).get(key)?.values() ?? []);
      if (pendingCloses.length === 0) return;
      yield* Effect.forEach(pendingCloses, Deferred.await, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.timeoutOption(timeoutMs));
    });

    return { trackRemoval, unregister, awaitClosed };
  },
);
