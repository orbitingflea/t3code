import {
  ComposerContextId,
  LIVE_VOICE_CONTEXT_KIND,
  LIVE_VOICE_MAX_SELECTED_TEXT_CHARS,
  LiveVoiceContextPayload,
  type LiveVoiceChunkRole,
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

export const LIVE_VOICE_FINALIZE_ONLY_TEXT = "Finished speaking.";

export function formatLiveVoiceChunkPrompt(
  chunkRole: LiveVoiceChunkRole,
  utteranceId?: string | undefined,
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
      "If you finish read-only preparation before the rest arrives, reply briefly in one short sentence that you are ready for the rest.",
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
  readonly selectedText?: string | null;
  readonly chunkRole?: LiveVoiceChunkRole | undefined;
  readonly utteranceId?: string | undefined;
  readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
}): UnknownContextRecord {
  const selectedText = normalizeLiveVoiceSelectedText(input?.selectedText);
  const payload: LiveVoiceContextPayload = {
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
    .replace(/<(?=\/?(?:live_voice_discussion_mode|optional_selected_text)\b)/gi, "&lt;")
    .replace(/(^|[\s([{'"`])\$(?=[A-Za-z])/g, "$1$\u200b");
}

export function appendLiveVoicePromptContext(
  text: string,
  context: OrchestrationMessageContext | undefined,
): string {
  const liveVoice = extractLiveVoiceContext(context);
  if (liveVoice === null) return text;

  const selectedText = normalizeLiveVoiceSelectedText(liveVoice.selectedText);
  const promptLines = [LIVE_VOICE_SYSTEM_PROMPT];
  if (liveVoice.chunkRole !== undefined) {
    promptLines.push(formatLiveVoiceChunkPrompt(liveVoice.chunkRole, liveVoice.utteranceId));
  }
  const blocks = [
    `<live_voice_discussion_mode>\n${promptLines.join("\n")}\n</live_voice_discussion_mode>`,
  ];
  if (selectedText !== undefined) {
    blocks.push(
      `<optional_selected_text note="The user had this screen text selected while speaking; treat it as optional reference only, as the selection may be unintentional.">\n${escapeSelectedTextForPrompt(selectedText)}\n</optional_selected_text>`,
    );
  }
  const suffix = blocks.join("\n\n");
  return text.length === 0 ? suffix : `${text}\n\n${suffix}`;
}
