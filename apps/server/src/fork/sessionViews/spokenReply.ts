import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";

/** What the user heard of a spoken reply, as the assistant message it was in the conversation. */
export function spokenReply(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem | undefined {
  if (item.type !== "dynamic_tool") return undefined;
  const spoken = spokenMessageFromToolItem(item);
  if (spoken === undefined || spoken.status === "speaking" || spoken.heardCount === 0) {
    return undefined;
  }
  const { toolName: _toolName, input: _input, output: _output, ...shared } = item;
  return {
    ...shared,
    type: "assistant_message",
    messageId: MessageId.make(item.id),
    text: spoken.text.slice(0, spoken.cutoffCharIndex),
    streaming: false,
  };
}
