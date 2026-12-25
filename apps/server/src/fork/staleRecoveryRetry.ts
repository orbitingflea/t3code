import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type * as EventSink from "../orchestration-v2/EventSink.ts";
import { isStaleAccountSwitchRetryUnderLock } from "./antigravityAccountSwitchRecovery/AntigravityAccountSwitchRecovery.ts";
import { isStaleTransientRetryUnderLock } from "./transientFailureRecovery/TransientFailureRecovery.ts";

/** The empty result of an automatic retry the thread no longer needs; it leaves no receipt. */
export const staleRecoveryRetryResult = Effect.fnUntraced(function* (
  command: OrchestrationV2ServerCommand,
  deps: Parameters<typeof isStaleTransientRetryUnderLock>[1] & {
    readonly eventSink: Pick<EventSink.EventSinkV2Shape, "latestSequence">;
  },
) {
  if (command.type !== "message.dispatch") return;
  const stale =
    (yield* isStaleTransientRetryUnderLock(command, deps)) ||
    (yield* isStaleAccountSwitchRetryUnderLock(command, deps));
  if (!stale) return;
  return {
    sequence: yield* deps.eventSink.latestSequence({ threadId: command.threadId }),
    storedEvents: [],
  };
});
