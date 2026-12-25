import * as NodeModule from "node:module";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { withoutParentSpan } from "./serverActivation.ts";

class CompileCacheFlushError extends Schema.TaggedError<CompileCacheFlushError>()(
  "CompileCacheFlushError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not flush the module compile cache.";
  }
}

export const WINDOWS_COMPILE_CACHE_FLUSH_DELAY = Duration.seconds(15);

type CompileCacheRuntime = Pick<typeof NodeModule, "getCompileCacheDir" | "flushCompileCache">;

const flushCompileCacheNow = (runtime: CompileCacheRuntime) =>
  Effect.try({
    try: () => {
      runtime.flushCompileCache();
    },
    catch: (cause) => new CompileCacheFlushError({ cause }),
  }).pipe(Effect.ignore);

// POSIX persists the compile cache on normal exit. Windows force-kills on quit,
// so defer the synchronous flush past initial startup and client connect.
export const scheduleCompileCacheFlush = Effect.fnUntraced(function* (
  runtime: CompileCacheRuntime = NodeModule,
): Effect.fn.Return<void, never, Scope.Scope> {
  if (!(yield* HostProcess.isWindows)) return;
  if (Reflect.get(globalThis, Symbol.for("t3code.preparedServerCache"))) return;
  if (runtime.getCompileCacheDir() === undefined) return;
  yield* withoutParentSpan(
    Effect.sleep(WINDOWS_COMPILE_CACHE_FLUSH_DELAY).pipe(
      Effect.andThen(flushCompileCacheNow(runtime)),
    ),
  ).pipe(Effect.forkScoped, Effect.asVoid);
});
