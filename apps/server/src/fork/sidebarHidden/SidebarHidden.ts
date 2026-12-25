import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HIDDEN_THREAD_TAG,
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
import type {
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

export function makeHiddenOrganizeCommand(
  common: { readonly commandId: CommandId; readonly threadId: ThreadId },
  action: "hide" | "unhide",
): Extract<OrchestrationV2Command, { readonly type: "thread.tag.set" }> {
  return {
    ...common,
    type: "thread.tag.set",
    tag: HIDDEN_THREAD_TAG,
    tagged: action === "hide",
  };
}

export function resolveInitialThreadHidden(input: {
  readonly hidden?: boolean | undefined;
  readonly createdBy: OrchestrationV2Actor;
}): boolean {
  return input.hidden ?? input.createdBy === "agent";
}

export function initialForkThreadTags(input: {
  readonly hidden?: boolean | undefined;
  readonly createdBy: OrchestrationV2Actor;
}): { readonly tags?: ReadonlyArray<string> } {
  if (!resolveInitialThreadHidden(input)) {
    return {};
  }
  return { tags: withHiddenThreadTag(undefined) };
}

export function applyHiddenTagTransition(
  previous: OrchestrationV2AppThread,
  command: { readonly tag: string; readonly tagged: boolean },
  now: DateTime.Utc,
  next: OrchestrationV2AppThread,
): OrchestrationV2AppThread {
  if (command.tag !== HIDDEN_THREAD_TAG) return next;
  if (command.tagged) {
    return {
      ...next,
      ...(isHiddenThread(previous) ? {} : { lastHiddenAt: now }),
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      activeOrderAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      updatedAt: previous.updatedAt,
    };
  }
  const clearsLegacySettled = previous.settledOverride === "settled";
  const wasHidden = isHiddenThread(previous);
  const changed = wasHidden || clearsLegacySettled;
  return {
    ...next,
    ...(clearsLegacySettled
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : wasHidden
        ? { unsettledAt: now }
        : {}),
    updatedAt: changed ? now : previous.updatedAt,
  };
}

/** Un-settling a hidden thread unhides it, so clients without a Hidden list can bring it back. */
export function unhideUnsettledThread(
  previous: OrchestrationV2AppThread,
  now: DateTime.Utc,
  next: OrchestrationV2AppThread,
): OrchestrationV2AppThread {
  if (!isHiddenThread(previous)) return next;
  return applyHiddenTagTransition(previous, { tag: HIDDEN_THREAD_TAG, tagged: false }, now, {
    ...next,
    tags: withoutHiddenThreadTag(next.tags),
  });
}

export function stripHiddenTagFromPinnedThread(
  previous: OrchestrationV2AppThread,
  next: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  if (!isHiddenThread(previous)) return next;
  return {
    ...next,
    tags: withoutHiddenThreadTag(next.tags),
    updatedAt: now,
  };
}
