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

export function hideMatchesSeen(stored: string, live: string): boolean {
  try {
    const a = JSON.parse(stored) as unknown[];
    const b = JSON.parse(live) as unknown[];
    if (!Array.isArray(a) || a[9] !== b[9]) return false;
    if (a.length > 10 && JSON.stringify(a[10]) !== JSON.stringify(b[10])) return false;
    const moved = [0, 1, 2, 3].some((i) => a[i] !== b[i]);
    if ((a[7] !== b[7] || a[8] !== b[8]) && (!moved || a[7] == null || b[7] != null)) return false;
    if (a[4] === b[4] && a[5] === b[5] && a[6] === b[6]) return true;
    return moved && ((b[4] === null && b[5] === null) || (b[4] === "settled" && a[6] === b[6]));
  } catch {
    return false;
  }
}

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
