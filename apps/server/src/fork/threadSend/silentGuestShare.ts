import {
  isSilentTriggerMessageId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts/fork/threadSendOptions";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as SqlClient from "effect/sql/SqlClient";

const isSilentTriggerUserItem = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "user_message" && isSilentTriggerMessageId(item.messageId);

const isSilentTriggerUserMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" && isSilentTriggerMessageId(message.id);

export const isGuestVisibleStoredEvent = (stored: OrchestrationV2StoredEvent): boolean => {
  const { event } = stored;
  if (event.type === "message.updated") return !isSilentTriggerUserMessage(event.payload);
  if (event.type === "turn-item.updated") return !isSilentTriggerUserItem(event.payload);
  return true;
};

export function filterGuestOpeningSnapshot<
  Snapshot extends { readonly projection: OrchestrationV2ThreadProjection },
>(snapshot: Snapshot): Snapshot {
  const { projection } = snapshot;
  const messages = projection.messages.filter((message) => !isSilentTriggerUserMessage(message));
  const turnItems = projection.turnItems.filter((item) => !isSilentTriggerUserItem(item));
  const visibleTurnItems = projection.visibleTurnItems
    .filter((row) => !isSilentTriggerUserItem(row.item))
    .map((row, position) => (row.position === position ? row : { ...row, position }));
  if (
    messages.length === projection.messages.length &&
    turnItems.length === projection.turnItems.length &&
    visibleTurnItems.length === projection.visibleTurnItems.length
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    projection: {
      ...projection,
      messages,
      turnItems,
      visibleTurnItems,
    },
  };
}

export function filterGuestHistoryItems<Row extends { readonly item: OrchestrationV2TurnItem }>(
  items: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  return items.filter((row) => !isSilentTriggerUserItem(row.item));
}

export function projectGuestItem(
  item: OrchestrationV2TurnItem,
  helpers: {
    readonly withoutFileText: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem;
    readonly projectTurnItemForDetail: (item: OrchestrationV2TurnItem) => OrchestrationV2TurnItem;
  },
): OrchestrationV2TurnItem | null {
  if (isSilentTriggerUserItem(item)) return null;
  return helpers.projectTurnItemForDetail(helpers.withoutFileText(item));
}

export function visibleGuestMessages(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyArray<OrchestrationV2ConversationMessage> {
  return messages.filter((message) => !isSilentTriggerUserMessage(message));
}

export function guestAttachmentsFromTimelineItem(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<ChatAttachment> {
  return item.type === "user_message" && !isSilentTriggerUserItem(item) ? item.attachments : [];
}

export const silentTriggerIndexedMessageGuardSql = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(`NOT (${row}.message_id GLOB '${SILENT_TRIGGER_MESSAGE_ID_PREFIX}*')`);
