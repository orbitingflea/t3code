import {
  HIDDEN_THREAD_TAG,
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

export function applyOptimisticThreadTag(
  thread: OrchestrationV2ThreadShell,
  input: { readonly tag: string; readonly tagged: boolean },
  now: DateTime.Utc,
): OrchestrationV2ThreadShell {
  const current = thread.tags ?? [];
  const nextTags = input.tagged
    ? current.includes(input.tag)
      ? current
      : [...current, input.tag]
    : current.filter((tag) => tag !== input.tag);
  if (input.tag !== HIDDEN_THREAD_TAG) {
    return { ...thread, tags: nextTags };
  }
  if (input.tagged) {
    return {
      ...thread,
      tags: withHiddenThreadTag(thread.tags),
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      activeOrderAt: null,
      snoozedAt: null,
      snoozedUntil: null,
    };
  }
  const clearsLegacySettled = thread.settledOverride === "settled";
  return {
    ...thread,
    tags: withoutHiddenThreadTag(thread.tags),
    ...(clearsLegacySettled
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : isHiddenThread(thread)
        ? { unsettledAt: now }
        : {}),
    updatedAt: now,
  };
}

export function stripHiddenTagFromOptimisticPin(
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  if (!isHiddenThread(thread)) return thread;
  return { ...thread, tags: withoutHiddenThreadTag(thread.tags) };
}
