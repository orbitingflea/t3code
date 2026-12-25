import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export class ForegroundCommands extends Context.Reference<{
  readonly onRunUpdated: (threadId: ThreadId, run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly interrupt: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  readonly stopThreadJobs: (threadId: ThreadId) => Effect.Effect<void>;
}>("t3/fork/backgroundJobs/ForegroundCommands", {
  defaultValue: () => ({
    interrupt: () => Effect.void,
    onRunUpdated: () => Effect.void,
    stopThreadJobs: () => Effect.void,
  }),
}) {}

export function makeForegroundCommands() {
  const active = new Map<RunId, Set<Deferred.Deferred<void>>>();
  // Stop can commit between MCP caller validation and registration.
  const stopped = new Map<ThreadId, RunId>();

  const interrupt = Effect.fn("ForegroundCommands.interrupt")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    stopped.delete(threadId);
    stopped.set(threadId, runId);
    if (stopped.size > 1024) stopped.delete(stopped.keys().next().value!);
    for (const cancel of active.get(runId) ?? []) yield* Deferred.succeed(cancel, undefined);
  });

  const run = <A, E, R>(threadId: ThreadId, runId: RunId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const cancel = Deferred.makeUnsafe<void>();
        const group = active.get(runId) ?? new Set<Deferred.Deferred<void>>();
        group.add(cancel);
        active.set(runId, group);
        return { cancel, group };
      }),
      ({ cancel }) =>
        stopped.get(threadId) === runId
          ? Effect.interrupt
          : Effect.raceFirst(effect, Deferred.await(cancel).pipe(Effect.andThen(Effect.interrupt))),
      ({ cancel, group }) =>
        Effect.sync(() => {
          group.delete(cancel);
          if (group.size === 0) active.delete(runId);
        }),
    );
  const onRunUpdated = (threadId: ThreadId, run: OrchestrationV2Run) =>
    run.status === "interrupted" || run.status === "cancelled"
      ? interrupt(threadId, run.id)
      : Effect.void;
  return { interrupt, onRunUpdated, run };
}
