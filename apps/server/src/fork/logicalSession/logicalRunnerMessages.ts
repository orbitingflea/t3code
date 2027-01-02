import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { LogicalRunnerId } from "@t3tools/contracts/fork/logicalSession";

/** Starts the message that carries a runner's post to a runner it mentions. */
export const RUNNER_POST_MESSAGE_ID_PREFIX = "logical-post:";

const relayPrefixOf = (runnerId: LogicalRunnerId) => `logical-relay:${runnerId}:`;

/** A runner's own copy of a message the user sent in the main thread. */
export const relayedMessageIdOf = (runnerId: LogicalRunnerId, messageId: MessageId) =>
  MessageId.make(`${relayPrefixOf(runnerId)}${messageId}`);

export const relaySourceMessageIdOf = (
  runnerId: LogicalRunnerId,
  messageId: MessageId,
): MessageId | undefined => {
  const prefix = relayPrefixOf(runnerId);
  return messageId.startsWith(prefix) ? MessageId.make(messageId.slice(prefix.length)) : undefined;
};
