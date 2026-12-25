import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

import { LaunchHookSessionContext, type LaunchHookPreparedSession } from "./launchHook.ts";

/** Lets a process that an open session starts later join that session's lease. */
export const makeLaunchHookSessionByThread = () => {
  const byThread = new Map<string, LaunchHookPreparedSession>();
  return {
    current: Effect.gen(function* () {
      const threadId = yield* AgentScopeThreadId;
      return (
        (yield* LaunchHookSessionContext) ??
        (threadId === undefined ? undefined : byThread.get(threadId))
      );
    }),
    /** Holds the context's session for the thread until the scope closes. */
    hold: Effect.fnUntraced(function* (threadId: string) {
      const session = yield* LaunchHookSessionContext;
      if (session === undefined) return;
      byThread.set(threadId, session);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (byThread.get(threadId) === session) byThread.delete(threadId);
        }),
      );
    }),
  };
};
