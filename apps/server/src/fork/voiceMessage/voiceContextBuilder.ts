import {
  isChatThread,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { isChatVisibleMessage, isHiddenInternalUserRecord } from "../chatMode/ChatFilter.ts";

const DEFAULT_VOICE_CONTEXT_MAX_TURNS = 8;
const DEFAULT_VOICE_CONTEXT_MAX_CHARS = 3_000;
const SINGLE_MESSAGE_MAX_CHARS = 900;

interface ContextTurn {
  readonly role: "User" | "Assistant";
  readonly text: string;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function truncateExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function formatContextTurns(turns: ReadonlyArray<ContextTurn>, maxChars: number): string {
  if (turns.length === 0 || maxChars <= 0) return "";
  const selected: Array<string> = [];
  let used = 0;

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const prefix = `${turn.role}: `;
    const cleaned = normalizeWhitespace(turn.text);
    if (cleaned.length === 0) continue;

    const separator = selected.length === 0 ? 0 : 2;
    const remaining = maxChars - used - separator;
    if (remaining <= prefix.length + 12) break;

    const bodyLimit = Math.min(SINGLE_MESSAGE_MAX_CHARS, remaining - prefix.length);
    const line = `${prefix}${truncateExcerpt(cleaned, bodyLimit)}`;
    selected.push(line);
    used += separator + line.length;
  }

  selected.reverse();
  return selected.join("\n\n");
}

function isVisibleContextMessage(message: OrchestrationV2ConversationMessage): boolean {
  if (message.role === "assistant") {
    return !message.streaming && message.text.trim().length > 0;
  }
  if (message.role !== "user") return false;
  return !isHiddenInternalUserRecord({
    id: message.id,
    text: message.text,
    attachments: message.attachments,
    createdBy: message.createdBy,
    creationSource: message.creationSource,
    idleCompaction: message.idleCompaction,
    senderThreadId: message.senderThreadId,
    scheduledTaskId: message.scheduledTaskId,
    delegatedCompletion: message.delegatedCompletion,
    notification: message.notification,
  });
}

export function buildChatTranscriptionContext(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "tags">;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly beforeMessageId: MessageId;
  readonly maxTurns?: number | undefined;
  readonly maxChars?: number | undefined;
}): string {
  const maxTurns = input.maxTurns ?? DEFAULT_VOICE_CONTEXT_MAX_TURNS;
  const maxChars = input.maxChars ?? DEFAULT_VOICE_CONTEXT_MAX_CHARS;
  const sourceMessages = isChatThread(input.thread)
    ? input.messages.filter(isChatVisibleMessage)
    : input.messages;
  const orderedMessages = [...sourceMessages].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
  const targetIndex = orderedMessages.findIndex((message) => message.id === input.beforeMessageId);
  const priorMessages = targetIndex >= 0 ? orderedMessages.slice(0, targetIndex) : orderedMessages;

  const visible: Array<ContextTurn> = [];
  for (const message of priorMessages) {
    if (!isVisibleContextMessage(message)) continue;
    const cleaned = normalizeWhitespace(message.text);
    if (cleaned.length === 0) continue;
    visible.push({
      role: message.role === "user" ? "User" : "Assistant",
      text: cleaned,
    });
  }

  const recent = visible.slice(Math.max(0, visible.length - maxTurns));
  return formatContextTurns(recent, maxChars);
}

export function buildVoiceTranscriptionPrompt(contextText: string): string {
  const instructions = [
    "Transcribe the attached user voice message verbatim in its original spoken language(s).",
    "Rules:",
    "- Do not call any tools, read or write files, run commands, or ask questions.",
    "- Preserve the speaker's meaning, mixed languages, negations, self-corrections, numbers, and technical terms accurately.",
    "- Output only the clean transcript text. No preface, no quotes, no speaker label, no timestamps, no explanations.",
  ];
  const trimmedContext = contextText.trim();
  if (trimmedContext.length === 0) {
    return instructions.join("\n");
  }
  return [
    ...instructions,
    "",
    "Recent conversation context before this voice message (use only to disambiguate names, acronyms, and technical terms; do not repeat or summarize it):",
    "<conversation_context>",
    trimmedContext,
    "</conversation_context>",
  ].join("\n");
}
