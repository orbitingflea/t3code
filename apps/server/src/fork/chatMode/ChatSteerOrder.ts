import {
  isChatReplyTurnItemId,
  isChatThread,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isProviderCommand } from "../../orchestration-v2/runOutput.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { isChatVisibleTurnItem } from "./ChatFilter.ts";

type UserMessageTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

function isSteerUserTurnItem(item: OrchestrationV2TurnItem): item is UserMessageTurnItem {
  return (
    item.type === "user_message" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
  );
}

function isChatAcknowledgedUserTurnItem(item: UserMessageTurnItem): boolean {
  return isChatVisibleTurnItem(item) && !isProviderCommand(item);
}

function hasChatReplyAfterOrdinal(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  steerOrdinal: number,
): boolean {
  return turnItems.some(
    (candidate) =>
      candidate.type === "assistant_message" &&
      isChatReplyTurnItemId(candidate.id) &&
      candidate.ordinal > steerOrdinal,
  );
}

/**
 * Returns pending steer turn items in `runId` that are already acknowledged by `acknowledgedMessageIds`.
 */
export function pendingAcknowledgedSteerTurnItems(input: {
  readonly runId: RunId;
  readonly acknowledgedMessageIds: ReadonlySet<MessageId>;
  readonly runUserTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlyArray<UserMessageTurnItem> {
  if (input.acknowledgedMessageIds.size === 0) return [];
  const acknowledged: Array<UserMessageTurnItem> = [];
  for (const item of input.runUserTurnItems) {
    if (
      item.runId === input.runId &&
      item.status === "pending" &&
      isSteerUserTurnItem(item) &&
      isChatAcknowledgedUserTurnItem(item) &&
      input.acknowledgedMessageIds.has(item.messageId)
    ) {
      acknowledged.push(item);
    }
  }
  return acknowledged;
}

/**
 * Returns true when a late `steer.updated(pending)` must be ignored because a `chat_reply`
 * already acknowledged the steer on this `t3:chat` thread.
 */
export const shouldIgnoreSteerUpdate = Effect.fn("chatMode.shouldIgnoreSteerUpdate")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  item: OrchestrationV2TurnItem,
  nextStatus: "pending" | "completed" | "cancelled",
) {
  if (
    nextStatus !== "pending" ||
    item.runId === null ||
    !isSteerUserTurnItem(item) ||
    !isChatAcknowledgedUserTurnItem(item)
  ) {
    return false;
  }
  const thread = yield* projections
    .getThread(item.threadId)
    .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
  if (thread === null || !isChatThread(thread)) {
    return false;
  }
  const { turnItems } = yield* projections.getThreadRecords(item.threadId, ["turnItems"], {
    turnItemRunIds: [item.runId],
    turnItemTypes: ["assistant_message"],
  });
  return hasChatReplyAfterOrdinal(turnItems, item.ordinal);
});

/**
 * Returns true when a `steer.updated(completed, atPromptStart)` event should move its `user_message`
 * turn item to the end of the run (Classic threads only; `t3:chat` preserves commit order).
 */
export const shouldMoveSteerToEnd = Effect.fn("chatMode.shouldMoveSteerToEnd")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  event: ProviderAdapter.ProviderAdapterV2Event,
  update: OrchestrationV2DomainEvent | undefined,
) {
  if (
    event.type !== "steer.updated" ||
    event.status !== "completed" ||
    !event.atPromptStart ||
    update?.type !== "turn-item.updated" ||
    update.payload.type !== "user_message"
  ) {
    return false;
  }
  const thread = yield* projections
    .getThread(threadId)
    .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
  return thread === null || !isChatThread(thread);
});

/**
 * Returns true when a declined or missed steer on a `t3:chat` thread was already answered by a
 * `chat_reply` in the same run, so no duplicate follow-up run should be dispatched.
 */
export const isSteerAnsweredByChatReply = Effect.fn("chatMode.isSteerAnsweredByChatReply")(
  function* (
    threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">,
    input: {
      readonly thread: Pick<OrchestrationV2AppThread, "tags">;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly messageId: MessageId;
    },
  ) {
    if (!isChatThread(input.thread)) {
      return false;
    }
    const projection = yield* threads.getThreadRecords(input.threadId, ["turnItems"], {
      turnItemRunIds: [input.runId],
      turnItemTypes: ["user_message", "assistant_message"],
    });
    const steerItem = projection.turnItems.find(
      (item): item is UserMessageTurnItem =>
        isSteerUserTurnItem(item) && item.messageId === input.messageId,
    );
    if (steerItem === undefined || !isChatAcknowledgedUserTurnItem(steerItem)) {
      return false;
    }
    return hasChatReplyAfterOrdinal(projection.turnItems, steerItem.ordinal);
  },
);
