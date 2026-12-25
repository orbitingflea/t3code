import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { assert, it } from "@effect/vitest";

import { scheduleCompileCacheFlush, WINDOWS_COMPILE_CACHE_FLUSH_DELAY } from "./compileCache.ts";

const preparedCacheSymbol = Symbol.for("t3code.preparedServerCache");

const makeRuntime = (cacheDir: string | undefined) => {
  let getDirCalls = 0;
  let flushCalls = 0;
  return {
    get getDirCalls() {
      return getDirCalls;
    },
    get flushCalls() {
      return flushCalls;
    },
    getCompileCacheDir: () => {
      getDirCalls += 1;
      return cacheDir;
    },
    flushCompileCache: () => {
      flushCalls += 1;
    },
  };
};

it.effect("skips startup compile-cache flushing on POSIX platforms", () =>
  Effect.gen(function* () {
    const runtime = makeRuntime("/tmp/t3-cache");

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* scheduleCompileCacheFlush(runtime);
        yield* TestClock.adjust(WINDOWS_COMPILE_CACHE_FLUSH_DELAY);
      }),
    ).pipe(Effect.provideService(HostProcess.Platform, "linux"));

    assert.equal(runtime.getDirCalls, 0);
    assert.equal(runtime.flushCalls, 0);
  }),
);

it.effect("defers compile-cache flushing on Windows until after the post-startup delay", () =>
  Effect.gen(function* () {
    const runtime = makeRuntime("C:\\t3-cache");
    const previousPrepared = Reflect.get(globalThis, preparedCacheSymbol);
    Reflect.deleteProperty(globalThis, preparedCacheSymbol);

    try {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* scheduleCompileCacheFlush(runtime);
          assert.equal(runtime.flushCalls, 0);

          yield* TestClock.adjust(WINDOWS_COMPILE_CACHE_FLUSH_DELAY);
          assert.equal(runtime.flushCalls, 1);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
    } finally {
      if (previousPrepared !== undefined) {
        Reflect.set(globalThis, preparedCacheSymbol, previousPrepared);
      }
    }
  }),
);

it.effect("cancels a pending Windows compile-cache flush when the server scope closes early", () =>
  Effect.gen(function* () {
    const runtime = makeRuntime("C:\\t3-cache");
    const previousPrepared = Reflect.get(globalThis, preparedCacheSymbol);
    Reflect.deleteProperty(globalThis, preparedCacheSymbol);

    try {
      const scope = yield* Scope.make();
      yield* scheduleCompileCacheFlush(runtime).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(WINDOWS_COMPILE_CACHE_FLUSH_DELAY);

      assert.equal(runtime.flushCalls, 0);
    } finally {
      if (previousPrepared !== undefined) {
        Reflect.set(globalThis, preparedCacheSymbol, previousPrepared);
      }
    }
  }),
);

it.effect("skips Windows compile-cache flushing when a prepared server cache is active", () =>
  Effect.gen(function* () {
    const runtime = makeRuntime("C:\\t3-cache");
    const previousPrepared = Reflect.get(globalThis, preparedCacheSymbol);
    Reflect.set(globalThis, preparedCacheSymbol, true);

    try {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* scheduleCompileCacheFlush(runtime);
          yield* TestClock.adjust(WINDOWS_COMPILE_CACHE_FLUSH_DELAY);
        }),
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

      assert.equal(runtime.flushCalls, 0);
    } finally {
      if (previousPrepared === undefined) {
        Reflect.deleteProperty(globalThis, preparedCacheSymbol);
      } else {
        Reflect.set(globalThis, preparedCacheSymbol, previousPrepared);
      }
    }
  }),
);
