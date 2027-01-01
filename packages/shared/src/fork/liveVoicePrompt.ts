import {
  ComposerContextId,
  type OrchestrationMessageContext,
  type UnknownContextRecord,
} from "@t3tools/contracts/composerContext";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  LIVE_VOICE_CONTEXT_KIND,
  LIVE_VOICE_MAX_SELECTED_TEXT_CHARS,
  type LiveVoiceChunkRole,
  LiveVoiceContextPayload,
  type LiveVoiceReplyMode,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { disarmSlashCommands } from "../model.ts";
import {
  formatVoiceDuplexPrompt,
  formatVoiceDuplexUpdates,
  formatVoiceFastPreliminaryPrompt,
  SPOKEN_CALL_CONFIRM_PROMPT,
  SPOKEN_CALL_SILENT_REPLY,
  SPOKEN_CALL_STYLE_PROMPT,
} from "./voiceDuplexPrompt.ts";

export const LIVE_VOICE_SYSTEM_PROMPT = [
  "The user is in hands-free live voice discussion mode and reading your text replies on screen.",
  "Keep replies concise and scannable for rapid back-and-forth discussion.",
  'If a spoken clip sounds like casual self-talk, reading aloud, or brief acknowledgment (such as "uh-huh" or "okay") with no new request, reply minimally or acknowledge without taking action.',
  "Before making code edits, deleting files, or running commands with side effects, confirm briefly in text first unless the user explicitly asked you to proceed.",
  "If selected screen text is attached, treat it as optional reference only; the user may not have selected it intentionally.",
].join("\n");

export { SPOKEN_CALL_SILENT_REPLY };

export const isSilentSpokenCallReply = (reply: string): boolean =>
  reply.trim() !== "" && reply.replaceAll(SPOKEN_CALL_SILENT_REPLY, "").trim() === "";

export const SPOKEN_CALL_SYSTEM_PROMPT = [
  `The user is on a live voice call (messages without this note are typed). Plain assistant text is NOT read aloud during a call; call \`${VOICE_SPEAK_TOOL_NAME}\` with \`afterMessageId\` set to the latest user message ID below whenever you speak aloud, and do not repeat spoken text in your plain reply.`,
  SPOKEN_CALL_STYLE_PROMPT,
  "When something is easier to read than to hear (such as code, long explanations, tables, or charts), put it on screen via `html_preview` and `html_render`, let the page do the explaining, and say only the one thing to remember. Otherwise just answer aloud.",
  `Building a page or other slow work leaves the user in silence, so first call \`${VOICE_SPEAK_TOOL_NAME}\` with a short sentence saying what you are about to do.`,
  `If \`${VOICE_SPEAK_TOOL_NAME}\` is rejected because a newer user message arrived, read the incoming message before speaking again. If it is rejected or interrupted because the user is speaking, stop and end your turn without calling \`${VOICE_SPEAK_TOOL_NAME}\` again.`,
  `When it is not your turn (unfinished speech, self-talk, side talk, or acknowledgments that do not answer a question of yours), do not call \`${VOICE_SPEAK_TOOL_NAME}\` and reply only \`${SPOKEN_CALL_SILENT_REPLY}\`.`,
  SPOKEN_CALL_CONFIRM_PROMPT,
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
  readonly fastAgent?: boolean | undefined;
  readonly selectedText?: string | null;
  readonly chunkRole?: LiveVoiceChunkRole | undefined;
  readonly utteranceId?: string | undefined;
  readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
}): UnknownContextRecord {
  const selectedText = normalizeLiveVoiceSelectedText(input?.selectedText);
  const payload: LiveVoiceContextPayload = {
    ...(input?.replyMode === undefined ? {} : { replyMode: input.replyMode }),
    ...(input?.fastAgent === true ? { fastAgent: true } : {}),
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
      /<(?=\/?(?:live_voice_discussion_mode|spoken_voice_call|optional_selected_text|voice_updates)\b)/gi,
      "&lt;",
    )
    .replace(/\p{Sc}(?=[\w:-]*[A-Za-z])/gu, "$&\u200b");
}

function formatLiveVoiceHandoffNote(
  context: OrchestrationMessageContext | undefined,
): string | null {
  const liveVoice = extractLiveVoiceContext(context);
  if (
    liveVoice === null ||
    (liveVoice.chunkRole === undefined && liveVoice.utteranceId === undefined)
  ) {
    return null;
  }
  const part =
    liveVoice.chunkRole === "preliminary"
      ? "early part of spoken message"
      : liveVoice.chunkRole === "final"
        ? "final part of spoken message"
        : "spoken message";
  return liveVoice.utteranceId === undefined
    ? `[Live voice: ${part}]`
    : `[Live voice: ${part} ${liveVoice.utteranceId}]`;
}

export function appendLiveVoiceHandoffNote(
  text: string,
  context: OrchestrationMessageContext | undefined,
): string {
  const note = formatLiveVoiceHandoffNote(context);
  if (note === null) return text;
  return text.length === 0 ? note : `${text}\n${note}`;
}

export function appendLiveVoicePromptContext(
  text: string,
  context: OrchestrationMessageContext | undefined,
  messageId?: MessageId | undefined,
): string {
  const liveVoice = extractLiveVoiceContext(context);
  if (liveVoice === null) return text;

  const updates = formatVoiceDuplexUpdates(liveVoice.duplex?.updates ?? []);
  if (liveVoice.surface === "typed") {
    return [text, updates].filter((block) => block !== null && block.length > 0).join("\n\n");
  }
  const selectedText = normalizeLiveVoiceSelectedText(liveVoice.selectedText);
  const spoken = liveVoice.replyMode === "spoken";
  const tag = spoken ? "spoken_voice_call" : "live_voice_discussion_mode";
  const { duplex } = liveVoice;
  const promptLines = [
    duplex !== undefined
      ? formatVoiceDuplexPrompt(duplex, liveVoice.replyMode ?? "text", liveVoice.surface)
      : spoken
        ? SPOKEN_CALL_SYSTEM_PROMPT
        : LIVE_VOICE_SYSTEM_PROMPT,
  ];
  const latestUserMessageId = duplex?.track === "fast" ? duplex.latestUserMessageId : messageId;
  if ((spoken || duplex !== undefined) && latestUserMessageId !== undefined) {
    promptLines.push(`Latest user message ID: ${latestUserMessageId}`);
  }
  if (liveVoice.chunkRole !== undefined) {
    promptLines.push(
      duplex?.track === "fast" && liveVoice.chunkRole === "preliminary"
        ? formatVoiceFastPreliminaryPrompt()
        : formatLiveVoiceChunkPrompt(
            liveVoice.chunkRole,
            liveVoice.utteranceId,
            duplex === undefined ? liveVoice.replyMode : "spoken",
          ),
    );
  }
  const blocks = [`<${tag}>\n${promptLines.join("\n")}\n</${tag}>`];
  if (updates !== null) blocks.push(updates);
  if (selectedText !== undefined) {
    blocks.push(
      `<optional_selected_text note="The user had this screen text selected while speaking; treat it as optional reference only, as the selection may be unintentional.">\n${escapeSelectedTextForPrompt(selectedText)}\n</optional_selected_text>`,
    );
  }
  const suffix = blocks.join("\n\n");
  return text.length === 0 ? suffix : `${text}\n\n${suffix}`;
}
