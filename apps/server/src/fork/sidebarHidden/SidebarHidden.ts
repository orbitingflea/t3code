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

export const SIDEBAR_HIDDEN_MIGRATION_KEY = "sidebar_hidden_v1" as const;
export const SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY = "sidebar_hidden_v2" as const;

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

interface LegacyThreadPayloadShape {
  readonly archivedAt?: unknown;
  readonly deletedAt?: unknown;
  readonly pinnedAt?: unknown;
  readonly snoozedUntil?: unknown;
  readonly settledOverride?: unknown;
  readonly tags?: unknown;
  readonly lineage?: {
    readonly relationshipToParent?: unknown;
    readonly sideChat?: unknown;
    readonly workflowStep?: unknown;
  } | null;
}

function readStringTags(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function isEligibleTopLevelActivePayload(thread: LegacyThreadPayloadShape): boolean {
  if (thread.deletedAt != null || thread.archivedAt != null) return false;
  const lineage = thread.lineage;
  return !(
    lineage?.relationshipToParent === "subagent" ||
    lineage?.sideChat === true ||
    lineage?.workflowStep === true
  );
}

export function shouldMigrateLegacyThreadPayloadToHidden(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const thread = payload as LegacyThreadPayloadShape;
  if (!isEligibleTopLevelActivePayload(thread)) return false;
  const tags = readStringTags(thread.tags);
  if (isHiddenThread({ tags })) return false;
  if (thread.settledOverride === "settled") return true;
  return false;
}

export function shouldBackfillMigratedHiddenThreadPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const thread = payload as LegacyThreadPayloadShape;
  if (!isEligibleTopLevelActivePayload(thread)) return false;
  if (thread.pinnedAt != null || thread.snoozedUntil != null) return false;
  return isHiddenThread({ tags: readStringTags(thread.tags) });
}
