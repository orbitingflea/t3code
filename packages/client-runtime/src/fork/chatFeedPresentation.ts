import {
  isCompactionCommandMessage,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";

interface ChatFilterableFeedEntry {
  readonly type: string;
  readonly message?: Parameters<typeof isCompactionCommandMessage>[0];
  readonly activities?: ReadonlyArray<{
    readonly projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "item">;
  }>;
}

export interface ChatFeedDisplayInput {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  readonly chatPresentation?: boolean;
}

export function resolveChatFeedDisplay(display: ChatFeedDisplayInput): {
  readonly toolCallVisibility: ToolCallVisibility;
  readonly revealedMessageId: MessageId | null;
  readonly allowRunFolds: boolean;
} {
  if (display.chatPresentation === true) {
    return {
      toolCallVisibility: "showAll",
      revealedMessageId: display.revealedMessageId,
      allowRunFolds: false,
    };
  }
  return {
    toolCallVisibility: display.toolCallVisibility,
    revealedMessageId: display.revealedMessageId,
    allowRunFolds: true,
  };
}

function isSuppressedChatActivityItem(
  projectedItem: Pick<OrchestrationV2ProjectedTurnItem, "item">,
): boolean {
  const { item } = projectedItem;
  return item.type === "compaction" || item.type === "run_interrupt_result";
}

export function filterChatFeedEntry<TEntry extends ChatFilterableFeedEntry>(
  entry: TEntry,
  chatPresentation: boolean | undefined,
): TEntry | null {
  if (chatPresentation !== true) return entry;
  if (entry.type === "message" && entry.message !== undefined) {
    return isCompactionCommandMessage(entry.message) ? null : entry;
  }
  if (entry.type === "activity-group" && entry.activities !== undefined) {
    const activities = entry.activities.filter(
      (activity) => !isSuppressedChatActivityItem(activity.projectedItem),
    );
    if (activities.length === 0) return null;
    if (activities.length === entry.activities.length) return entry;
    return { ...entry, activities };
  }
  return entry;
}
