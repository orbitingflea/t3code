// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 keeps receipt derivation pure across prompt and handoff formatters.
import * as NodeCrypto from "node:crypto";

import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";

import { isProviderCommand } from "../../orchestration-v2/runOutput.ts";
import { isChatVisibleMessage, isChatVisibleTurnItem } from "./ChatFilter.ts";

const RECEIPT_DOMAIN = "t3:chat:user-msg-receipt:v1";
const LINE_BREAK_RE = /\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/gu;
const TRUNCATION_SUFFIX = "... [truncated]";

const CHAT_REPLY_AFTER_NONE = "none" as const;
export const CHAT_REPLY_CONFLICT_MAX_MESSAGES = 20;
export const CHAT_REPLY_CONFLICT_MAX_BYTES = 16 * 1024;
export const CHAT_REPLY_DISPATCH_ERROR_MAX_CHARS = 20_000;

export interface ChatUserReceiptEntry {
  readonly message: OrchestrationV2ConversationMessage;
  readonly receiptId: string;
}

export type ChatReplyAfterValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Deterministic unguessable receipt id derived from `(threadId, messageId)`.
 * Stable across restarts without DB storage or client exposure.
 */
export function chatUserMessageReceiptId(threadId: ThreadId, messageId: MessageId): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([RECEIPT_DOMAIN, threadId, messageId]))
    .digest("hex")
    .slice(0, 12);
  return `m-${hash}`;
}

export function formatChatUserReceiptTag(receiptId: string): string {
  return `[t3_chat_msg_id:${receiptId}]`;
}

/**
 * Appends the hidden receipt tag at the end so leading slash commands and `$skill`
 * prefixes remain intact at index 0.
 */
function appendChatUserReceiptTag(text: string, receiptId: string): string {
  const tag = formatChatUserReceiptTag(receiptId);
  return text.length === 0 ? tag : `${text}\n\n${tag}`;
}

export function annotateChatUserMessageForProvider(input: {
  readonly chatThread: boolean;
  readonly message: OrchestrationV2ConversationMessage;
  readonly text: string;
  readonly skipAnnotation?: boolean;
}): string {
  if (!input.chatThread || input.skipAnnotation === true) return input.text;
  if (input.message.role !== "user" || !isChatVisibleMessage(input.message)) return input.text;
  if (isProviderCommand(input.message)) return input.text;
  return appendChatUserReceiptTag(
    input.text,
    chatUserMessageReceiptId(input.message.threadId, input.message.id),
  );
}

/**
 * Wraps `historicalMessage` to append hidden receipt tags to Chat-visible,
 * non-provider-command `user_message` items belonging to `targetThreadId`.
 * Cross-thread items (fork/merge-back) are left untouched.
 */
export function chatHistoricalMessage(
  item: OrchestrationV2TurnItem,
  targetThreadId: ThreadId,
  chatMode: boolean | undefined,
): OrchestrationV2HistoricalMessage | null {
  const message = historicalMessage(item);
  if (message === null || chatMode !== true || item.type !== "user_message") return message;
  if (item.threadId !== targetThreadId) return message;
  if (!isChatVisibleTurnItem(item) || isProviderCommand(item)) return message;
  return {
    ...message,
    text: appendChatUserReceiptTag(
      message.text,
      chatUserMessageReceiptId(item.threadId, item.messageId),
    ),
  };
}

export function excludedChatReceiptRunIds(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>,
): ReadonlySet<RunId> {
  const excluded = new Set<RunId>();
  for (const run of runs) {
    if (run.status === "rolled_back" || (run.status === "cancelled" && run.startedAt === null)) {
      excluded.add(run.id);
    }
  }
  return excluded;
}

export function visibleChatUserMessagesForReceipt(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  excludedRunIds: ReadonlySet<RunId>,
): ReadonlyArray<OrchestrationV2ConversationMessage> {
  return messages.filter(
    (message) =>
      message.role === "user" &&
      isChatVisibleMessage(message) &&
      !isProviderCommand(message) &&
      (message.runId === null || !excludedRunIds.has(message.runId)),
  );
}

export const chatReplyEditRecords = [
  ["messages", "turnItems", "runs"],
  {
    messageRoles: ["user"],
    turnItemTypes: ["user_message"],
    runStatuses: ["rolled_back", "cancelled"],
  },
] as const;

export function chatReplyEditWindow(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "runs">,
) {
  const messages = visibleChatUserMessagesForReceipt(
    projection.messages,
    excludedChatReceiptRunIds(projection.runs),
  );
  // Requeued messages keep their first position. Queued input has no position yet.
  const positions = new Map<MessageId, number>();
  for (const item of projection.turnItems) {
    if (item.type === "user_message" && !positions.has(item.messageId)) {
      positions.set(item.messageId, item.ordinal);
    }
  }
  const position = (message: OrchestrationV2ConversationMessage) =>
    positions.get(message.id) ?? Number.POSITIVE_INFINITY;
  const latest = messages.at(-1);
  const canEdit = (ordinal: number) => latest === undefined || ordinal > position(latest);
  return {
    canEdit,
    conflict(ordinal: number) {
      const newer = messages.filter((message) => position(message) >= ordinal);
      return formatChatReplyConflict(
        newer.map((message) => ({
          message,
          receiptId: chatUserMessageReceiptId(message.threadId, message.id),
        })),
        { edit: true },
      );
    },
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");
  if (maxBytes <= suffixBytes) {
    let out = "";
    let used = 0;
    for (const char of text) {
      const charBytes = Buffer.byteLength(char, "utf8");
      if (used + charBytes > maxBytes) break;
      out += char;
      used += charBytes;
    }
    return out;
  }
  const bodyBudget = maxBytes - suffixBytes;
  let out = "";
  let used = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (used + charBytes > bodyBudget) break;
    out += char;
    used += charBytes;
  }
  return `${out}${TRUNCATION_SUFFIX}`;
}

function formatUnreadEntry(entry: ChatUserReceiptEntry): string {
  const parts: Array<string> = [];
  if (entry.message.text.length > 0) {
    parts.push(entry.message.text);
  }
  for (const attachment of entry.message.attachments) {
    const label = attachment.name.trim().length > 0 ? attachment.name : attachment.mimeType;
    parts.push(`[attachment: ${label}]`);
  }
  const rawBody = parts.length > 0 ? parts.join("\n") : "(empty message)";
  const body = rawBody.replace(LINE_BREAK_RE, "\n  ");
  return `[${entry.receiptId}] user: ${body}`;
}

export function formatChatReplyConflict(
  unread: ReadonlyArray<ChatUserReceiptEntry>,
  options?: {
    readonly edit?: boolean;
    readonly maxMessages?: number;
    readonly maxBytes?: number;
  },
): string {
  const maxMessages = options?.maxMessages ?? CHAT_REPLY_CONFLICT_MAX_MESSAGES;
  const maxBytes = options?.maxBytes ?? CHAT_REPLY_CONFLICT_MAX_BYTES;
  const totalUnread = unread.length;
  const latest = unread.at(-1)!;

  const header = options?.edit
    ? "Edit rejected. These user messages came after that reply:"
    : `Reply rejected: ${totalUnread} unread user message(s) arrived after your last seen message:`;
  const footer = [
    options?.edit
      ? "The original reply is unchanged. Answer below the newer messages."
      : "Your previous draft is now stale and was NOT sent. Do NOT blindly resend it. Read the unread user message(s) above and write a new reply that addresses them (or skip replying if no longer needed).",
    "",
    `Latest user msg_id: ${latest.receiptId}`,
    `When ready, call \`chat_reply\` with \`after: "${latest.receiptId}"\`.`,
  ].join("\n");

  const render = (lines: ReadonlyArray<string>, omitted: number): string => {
    const omittedLine =
      omitted > 0
        ? `(${omitted} earlier unread message(s) omitted; showing the latest ${lines.length})`
        : undefined;
    const bodyBlock =
      omittedLine === undefined ? lines.join("\n") : `${omittedLine}\n${lines.join("\n")}`;
    return `${header}\n\n${bodyBlock}\n\n${footer}`;
  };

  const candidates = unread.slice(-Math.max(1, maxMessages));
  const formattedCandidates = candidates.map(formatUnreadEntry);

  const kept: Array<string> = [];
  for (let index = formattedCandidates.length - 1; index >= 0; index -= 1) {
    const nextKept = [formattedCandidates[index]!, ...kept];
    const omitted = totalUnread - nextKept.length;
    const rendered = render(nextKept, omitted);
    if (Buffer.byteLength(rendered, "utf8") <= maxBytes) {
      kept.unshift(formattedCandidates[index]!);
      continue;
    }
    if (kept.length === 0) {
      const prefix = `[${latest.receiptId}] user: `;
      const overheadBytes = Buffer.byteLength(render([prefix], totalUnread - 1), "utf8");
      const remainingBytes = Math.max(0, maxBytes - overheadBytes);
      const rawLine = formattedCandidates[index]!;
      const rawBody = rawLine.startsWith(prefix) ? rawLine.slice(prefix.length) : rawLine;
      kept.push(`${prefix}${truncateUtf8(rawBody, remainingBytes)}`);
    }
    break;
  }

  return render(kept, totalUnread - kept.length);
}

export function validateChatReplyAfter(input: {
  readonly threadId: ThreadId;
  readonly after: string;
  readonly userMessages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly excludedRunIds: ReadonlySet<RunId>;
}): ChatReplyAfterValidation {
  const after = input.after.trim();
  if (after.length === 0) {
    return {
      ok: false,
      reason:
        'chat_reply requires `after` set to the latest user message receipt id from `[t3_chat_msg_id:<id>]`, or `"none"` if no user messages exist.',
    };
  }

  const visible = visibleChatUserMessagesForReceipt(input.userMessages, input.excludedRunIds);
  if (visible.length === 0) {
    if (after === CHAT_REPLY_AFTER_NONE) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: `Unknown \`after\` message id: ${JSON.stringify(after)}. Use the latest \`[t3_chat_msg_id:<id>]\` from the conversation, or \`"none"\` if no user messages exist or earlier messages were compacted.`,
    };
  }

  const entries: ReadonlyArray<ChatUserReceiptEntry> = visible.map((message) => ({
    message,
    receiptId: chatUserMessageReceiptId(input.threadId, message.id),
  }));
  const latest = entries.at(-1)!;
  if (after === latest.receiptId) {
    return { ok: true };
  }

  if (after === CHAT_REPLY_AFTER_NONE) {
    return {
      ok: false,
      reason: formatChatReplyConflict(entries),
    };
  }

  const matchedIndex = entries.findIndex((entry) => entry.receiptId === after);
  if (matchedIndex === -1) {
    return {
      ok: false,
      reason: `Unknown \`after\` message id: ${JSON.stringify(after)}. Use the latest \`[t3_chat_msg_id:<id>]\` from the conversation, or \`"none"\` if earlier messages were compacted.`,
    };
  }

  return {
    ok: false,
    reason: formatChatReplyConflict(entries.slice(matchedIndex + 1)),
  };
}
