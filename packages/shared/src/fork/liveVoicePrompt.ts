import {
  ComposerContextId,
  LIVE_VOICE_CONTEXT_KIND,
  LIVE_VOICE_MAX_SELECTED_TEXT_CHARS,
  LiveVoiceContextPayload,
  type LiveVoiceChunkRole,
  type LiveVoiceReplyMode,
  type MessageId,
  type OrchestrationMessageContext,
  type UnknownContextRecord,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { disarmSlashCommands } from "../model.ts";

export const LIVE_VOICE_SYSTEM_PROMPT = [
  "The user is in hands-free live voice discussion mode and reading your text replies on screen.",
  "Keep replies concise and scannable for rapid back-and-forth discussion.",
  'If a spoken clip sounds like casual self-talk, reading aloud, or brief acknowledgment (such as "uh-huh" or "okay") with no new request, reply minimally or acknowledge without taking action.',
  "Before making code edits, deleting files, or running commands with side effects, confirm briefly in text first unless the user explicitly asked you to proceed.",
  "If selected screen text is attached, treat it as optional reference only; the user may not have selected it intentionally.",
].join("\n");

/** The whole reply when the model has nothing to say aloud yet. */
export const SPOKEN_CALL_SILENT_REPLY = "[SILENT]";

export const isSilentSpokenCallReply = (reply: string): boolean =>
  reply.trim() === SPOKEN_CALL_SILENT_REPLY;

export const SPOKEN_CALL_SYSTEM_PROMPT = [
  "The user said this on a live voice call with you. Every message you send in reply is read aloud to them word for word, including messages between tool calls. A message without this note was typed, so answer it as normal text chat.",
  'Talk the way a person talks on the phone: plain everyday words, little jargon, no formatting. Give the answer first and stop after two or three short sentences; the user will ask if they want more. Call a file what you would call it aloud, such as "the settings file", not its path.',
  "Put what is easier to read than to hear on screen: code, links, long explanations, and data as a chart. Use `html_preview`, then `html_render`. Let the page do the explaining and say aloud only the one thing to remember from it, in one or two short sentences, even though the page shows it too. Answer a short question without a page.",
  'Say only one or two key numbers and what they mean. Round all but small counts to the nearest ten or hundred ("about 90%", not "about 89%"), unless the user asks for the exact number.',
  "Building a page or doing other long work leaves the user in silence, so first say in one short sentence what you are about to do.",
  `Reply with only \`${SPOKEN_CALL_SILENT_REPLY}\` when it is not your turn to speak: the user stopped mid-sentence, is thinking aloud, is talking to someone else, or only acknowledged what you said. Nothing is played, and you hear their next words. Do not prompt them to go on. An "okay" that answers your question is a real answer, so act on it.`,
  "Before you edit files, delete anything, or run commands with side effects, ask one yes-or-no question, unless the user explicitly told you to do it.",
  "If selected screen text is attached, treat it as optional reference only; the user may not have selected it intentionally.",
].join("\n");

export const LIVE_VOICE_FINALIZE_ONLY_TEXT = "Finished speaking.";

export function formatLiveVoiceChunkPrompt(
  chunkRole: LiveVoiceChunkRole,
  utteranceId?: string | undefined,
  replyMode: LiveVoiceReplyMode = "text",
): string {
  if (chunkRole === "preliminary") {
    const opening =
      utteranceId === undefined
        ? "This audio clip is an early part of a longer spoken message; the user is still speaking and more will follow shortly."
        : `This audio clip is an early part of spoken message ${utteranceId}; the user is still speaking and more will follow shortly.`;
    return [
      opening,
      "Start read-only preparation now (such as reading mentioned files, searching code, or checking context) so you are ready when the rest arrives.",
      "Do not edit files, run commands with side effects, or assume the request is complete yet.",
      replyMode === "spoken"
        ? `The user is still talking, so say nothing: finish the preparation, then reply with only \`${SPOKEN_CALL_SILENT_REPLY}\`.`
        : "If you finish read-only preparation before the rest arrives, reply briefly in one short sentence that you are ready for the rest.",
    ].join("\n");
  }

  return utteranceId === undefined
    ? "This is the final part of the spoken message that started in the preceding early clip(s). Combine it with the earlier part(s) and respond to the complete request now, even if this closing clip is brief or contains no new words."
    : `This is the final part of spoken message ${utteranceId}. Combine it only with the earlier clip(s) of spoken message ${utteranceId} (ignore any older uncompleted early clips) and respond to the complete request now, even if this closing clip is brief or contains no new words.`;
}

const DEFAULT_LIVE_VOICE_CONTEXT_ID = ComposerContextId.make("fork_live_voice");

const decodePayload = Schema.decodeUnknownOption(LiveVoiceContextPayload);

export function normalizeLiveVoiceSelectedText(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.replace(/\r\n?/g, "\n").trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= LIVE_VOICE_MAX_SELECTED_TEXT_CHARS) return trimmed;
  let cut = LIVE_VOICE_MAX_SELECTED_TEXT_CHARS - 1;
  const lastCode = trimmed.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${trimmed.slice(0, cut).trimEnd()}…`;
}

export function createLiveVoiceContextRecord(input?: {
  readonly contextId?: ComposerContextId;
  readonly replyMode?: LiveVoiceReplyMode | undefined;
  readonly selectedText?: string | null;
  readonly chunkRole?: LiveVoiceChunkRole | undefined;
  readonly utteranceId?: string | undefined;
  readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
}): UnknownContextRecord {
  const selectedText = normalizeLiveVoiceSelectedText(input?.selectedText);
  const payload: LiveVoiceContextPayload = {
    ...(input?.replyMode === undefined ? {} : { replyMode: input.replyMode }),
    ...(selectedText === undefined ? {} : { selectedText }),
    ...(input?.chunkRole === undefined ? {} : { chunkRole: input.chunkRole }),
    ...(input?.utteranceId === undefined ? {} : { utteranceId: input.utteranceId }),
    ...(input?.precedingMessageIds === undefined
      ? {}
      : { precedingMessageIds: input.precedingMessageIds }),
  };
  return {
    version: 1,
    contextId: input?.contextId ?? DEFAULT_LIVE_VOICE_CONTEXT_ID,
    kind: LIVE_VOICE_CONTEXT_KIND,
    label: "Live voice",
    payload,
  };
}

export function extractLiveVoiceContext(
  context: OrchestrationMessageContext | undefined,
): LiveVoiceContextPayload | null {
  if (context === undefined) return null;
  for (const record of context.records) {
    if (record.kind !== LIVE_VOICE_CONTEXT_KIND || !("payload" in record)) continue;
    const decoded = decodePayload(record.payload);
    if (decoded._tag === "Some") return decoded.value;
  }
  return null;
}

function escapeSelectedTextForPrompt(text: string): string {
  return disarmSlashCommands(text)
    .replace(
      /<(?=\/?(?:live_voice_discussion_mode|spoken_voice_call|optional_selected_text)\b)/gi,
      "&lt;",
    )
    .replace(/(^|[\s([{'"`])\$(?=[A-Za-z])/g, "$1$\u200b");
}

export function appendLiveVoicePromptContext(
  text: string,
  context: OrchestrationMessageContext | undefined,
): string {
  const liveVoice = extractLiveVoiceContext(context);
  if (liveVoice === null) return text;

  const selectedText = normalizeLiveVoiceSelectedText(liveVoice.selectedText);
  const spoken = liveVoice.replyMode === "spoken";
  const tag = spoken ? "spoken_voice_call" : "live_voice_discussion_mode";
  const promptLines = [spoken ? SPOKEN_CALL_SYSTEM_PROMPT : LIVE_VOICE_SYSTEM_PROMPT];
  if (liveVoice.chunkRole !== undefined) {
    promptLines.push(
      formatLiveVoiceChunkPrompt(liveVoice.chunkRole, liveVoice.utteranceId, liveVoice.replyMode),
    );
  }
  const blocks = [`<${tag}>\n${promptLines.join("\n")}\n</${tag}>`];
  if (selectedText !== undefined) {
    blocks.push(
      `<optional_selected_text note="The user had this screen text selected while speaking; treat it as optional reference only, as the selection may be unintentional.">\n${escapeSelectedTextForPrompt(selectedText)}\n</optional_selected_text>`,
    );
  }
  const suffix = blocks.join("\n\n");
  return text.length === 0 ? suffix : `${text}\n\n${suffix}`;
}
