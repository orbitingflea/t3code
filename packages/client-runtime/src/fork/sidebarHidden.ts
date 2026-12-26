import {
  HIDDEN_THREAD_TAG,
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ThreadTag } from "@t3tools/contracts/threadTags";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { allocateCommandId, dispatch, type ThreadCommandInput } from "../operations/commands.ts";
import type { PendingThreadTriage } from "../platform/threadTriageOutboxStore.ts";
import type { ThreadShellUpdate } from "../state/threadCommandQueue.ts";

interface SetThreadTagInput extends ThreadCommandInput {
  readonly tag: ThreadTag;
  readonly tagged: boolean;
}

const setThreadTag = Effect.fn("SidebarHidden.setThreadTag")(function* (input: SetThreadTagInput) {
  return yield* dispatch({
    type: "thread.tag.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    tag: input.tag,
    tagged: input.tagged,
  });
});

export const hideThread = Effect.fn("SidebarHidden.hideThread")((input: ThreadCommandInput) =>
  setThreadTag({ ...input, tag: HIDDEN_THREAD_TAG, tagged: true }),
);

export const unhideThread = Effect.fn("SidebarHidden.unhideThread")((input: ThreadCommandInput) =>
  setThreadTag({ ...input, tag: HIDDEN_THREAD_TAG, tagged: false }),
);

/** Returning the thread itself tells the offline queue there is nothing to send. */
export const showHidden: ThreadShellUpdate = (thread) =>
  isHiddenThread(thread) && thread.snoozedUntil == null
    ? thread
    : {
        ...thread,
        tags: withHiddenThreadTag(thread.tags),
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        snoozedAt: null,
        snoozedUntil: null,
      };

/** Hide holds through new activity, so a queued Hide is judged without what activity changes. */
export const judgedThread = (
  action: PendingThreadTriage["action"],
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell =>
  action.type === "hide"
    ? {
        ...thread,
        latestRunId: null,
        status: "idle",
        itemCount: 0,
        pendingRuntimeRequest: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
      }
    : thread;

export const showUnhidden: ThreadShellUpdate = (thread, now) => ({
  ...thread,
  tags: withoutHiddenThreadTag(thread.tags),
  ...(thread.settledOverride === "settled"
    ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
    : isHiddenThread(thread)
      ? { unsettledAt: now }
      : {}),
  updatedAt: now,
});

export function unhideOptimisticallyUnsettledThread(
  thread: OrchestrationV2ThreadShell,
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  if (!isHiddenThread(thread)) return thread;
  return showUnhidden(thread, now, false);
}

export function stripHiddenTagFromOptimisticPin(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  if (!isHiddenThread(thread)) return thread;
  return { ...thread, tags: withoutHiddenThreadTag(thread.tags) };
}

/** Lists without a Hidden section put a hidden thread with the settled ones. */
export function isSettledOrHiddenThread(thread: {
  readonly settledOverride: "settled" | "active" | null;
  readonly source?: { readonly tags?: ReadonlyArray<string> | undefined } | undefined;
}): boolean {
  return thread.settledOverride === "settled" || isHiddenThread(thread.source);
}
