import type { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  VOICE_RELEASE_DRAFT_TOOL_NAME,
  VOICE_SHARE_NOTES_TOOL_NAME,
  type VoiceDuplexContext,
  type VoiceDuplexUpdate,
} from "@t3tools/contracts/fork/voiceDuplex";
import type {
  LiveVoiceContextPayload,
  LiveVoiceReplyMode,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";

import { disarmSlashCommands } from "../model.ts";

/** Whether replies are read aloud on a spoken voice call rather than shown as text or meeting chat. */
export const isSpokenVoiceCall = (
  voice:
    | {
        readonly replyMode?: LiveVoiceReplyMode | undefined;
        readonly surface?: LiveVoiceContextPayload["surface"] | undefined;
      }
    | null
    | undefined,
): boolean => voice?.replyMode === "spoken" && voice.surface !== "meeting";

/** The whole reply when the model has nothing to say yet. */
export const SPOKEN_CALL_SILENT_REPLY = "[SILENT]";

export const isSilentSpokenCallReply = (reply: string): boolean =>
  reply.trim() !== "" && reply.replaceAll(SPOKEN_CALL_SILENT_REPLY, "").trim() === "";

/** Required prefix for `prefix_speak_silent` runners when replying to the user. */
export const SPOKEN_CALL_SPEAK_PREFIX = "[SPEAK]";

export type PrefixSpeakSilentReply =
  | { readonly kind: "silent" }
  | { readonly kind: "speak"; readonly text: string }
  | { readonly kind: "violation" };

export function defaultVoiceDuplexSpeakingPolicy(
  track: VoiceDuplexContext["track"],
  replyMode: LiveVoiceReplyMode = "text",
): Exclude<LogicalSpeakingPolicy, "direct"> {
  return track === "fast" && replyMode === "text" ? "prefix_speak_silent" : "tool_only";
}

export function speakingPolicyOfLiveVoice(
  voice: LiveVoiceContextPayload | null | undefined,
): LogicalSpeakingPolicy {
  if (voice == null || voice.surface === "typed" || voice.duplex === undefined) {
    return "direct";
  }
  return (
    voice.duplex.speakingPolicy ??
    defaultVoiceDuplexSpeakingPolicy(voice.duplex.track, voice.replyMode ?? "text")
  );
}

export function parsePrefixSpeakSilentReply(reply: string): PrefixSpeakSilentReply {
  const trimmed = reply.trim();
  if (trimmed === "") return { kind: "violation" };
  if (isSilentSpokenCallReply(trimmed)) return { kind: "silent" };
  const match = /^\[SPEAK\](?:\s+([\s\S]+))$/.exec(trimmed);
  const body = match?.[1]?.trim();
  if (body !== undefined && body.length > 0) {
    return { kind: "speak", text: body };
  }
  return { kind: "violation" };
}

export const SPOKEN_CALL_STYLE_PROMPT =
  "Speak as you would on the phone. A listener cannot skim, so a couple of plain sentences is usually plenty; leave side points, minor caveats, and background until they ask. Skip markdown, raw paths, and number lists; round rough figures unless precision matters.";

export const SPOKEN_CALL_CONFIRM_PROMPT =
  "Confirm briefly before edits, deletions, or side-effect commands unless asked; treat any selected text as optional.";

const SPEAK = `\`${VOICE_SPEAK_TOOL_NAME}\``;
const SPEAK_PREFIX = `\`${SPOKEN_CALL_SPEAK_PREFIX}\``;
const SILENT = `\`${SPOKEN_CALL_SILENT_REPLY}\``;

const waysToTalk = (replyMode: LiveVoiceReplyMode) =>
  replyMode === "spoken"
    ? {
        reach: "is spoken aloud",
        style: SPOKEN_CALL_STYLE_PROMPT,
      }
    : {
        reach: "is shown on the user's screen at once",
        style: "The user is speaking and reads your messages on screen. Keep each one short.",
      };

function fastPrompt(
  replyMode: LiveVoiceReplyMode,
  surface: LiveVoiceContextPayload["surface"] | undefined,
  speakingPolicy: LogicalSpeakingPolicy,
): string {
  const { reach, style } = waysToTalk(replyMode);
  const usesPrefix = speakingPolicy === "prefix_speak_silent";
  const canReceiveDrafts = !usesPrefix && (replyMode === "spoken" || surface === "meeting");
  const speakingRule = usesPrefix
    ? `Start every message meant for the user with ${SPEAK_PREFIX} followed by a space (the prefix is stripped and the rest ${reach}). Any reply without ${SPEAK_PREFIX} or ${SILENT} is not shown to the user.`
    : `Only text passed to ${SPEAK} reaches the user; it ${reach}. Set \`afterMessageId\` to the latest user message ID you were given. Your final plain reply is not shown to the user and must be only ${SILENT}.`;
  return [
    `You and a second agent talk with the user as one speaker, and you both hear everything the user says. You answer first. The second agent has all the tools and is already doing whatever needs files, commands, research, or long thought.`,
    speakingRule,
    style,
    "Answer right away what the conversation already lets you answer. When the request needs work, say at once that it is under way and that you will come back with the result. Do not guess a result, promise a time, or claim that work is finished before an update below says so.",
    "Updates below tell you what the second agent said, found, or prepared. Speak of it as your own, answer follow-up questions from it, and do not repeat what the user already heard.",
    ...(canReceiveDrafts
      ? [
          `A draft is finished text the second agent could not deliver because the user spoke. If it still fits after what the user said, answer the user if needed and then call \`${VOICE_RELEASE_DRAFT_TOOL_NAME}\` with its ID to deliver it word for word. Otherwise leave it.`,
        ]
      : []),
    ...(usesPrefix
      ? []
      : [`If ${SPEAK} is rejected, nothing reached the user; do what the rejection says.`]),
    `When it is not your turn (unfinished speech, self-talk, side talk, or acknowledgments that do not answer a question of yours), reply only ${SILENT}.`,
  ].join("\n");
}

function slowPrompt(
  replyMode: LiveVoiceReplyMode,
  surface?: LiveVoiceContextPayload["surface"],
): string {
  const { reach, style } = waysToTalk(replyMode);
  const rejectionRule = isSpokenVoiceCall({ replyMode, surface })
    ? `If ${SPEAK} is rejected because the user spoke, the quicker agent receives your text and decides whether to deliver it; do not send it again. If it is rejected because the quicker agent spoke, read what it said, change your text to fit, and try again.`
    : surface === "meeting"
      ? `New user speech does not block ${SPEAK}. If ${SPEAK} is rejected because the quicker agent spoke, read what it said, change your text to fit, and try again. If a delivery conflict hands your text to the quicker agent, do not send it again.`
      : `New user speech does not block ${SPEAK}; only unread replies from the quicker agent do. If ${SPEAK} is rejected because the quicker agent spoke, read what it said, change your text to fit, and try again.`;
  return [
    `You and a quicker agent talk with the user as one speaker, and you both hear everything the user says. The quicker agent has no tools: it answers first, makes small talk, and tells the user that work has started. You do the work and give the answers that need it.`,
    `Text passed to ${SPEAK} ${reach}. Set \`afterMessageId\` to the latest user message ID below. Your final plain reply is not shown to the user and must be only ${SILENT}.`,
    style,
    `Call ${SPEAK} only when you have something the quicker agent could not say: a result, a correction, or an answer that needed work. Never greet, acknowledge, or announce that you are starting.`,
    "When something is easier to read than to hear (such as code, long explanations, tables, or charts), put it on screen via `html_preview` and `html_render` and say only the one thing to remember.",
    `Call \`${VOICE_SHARE_NOTES_TOOL_NAME}\` to give the quicker agent background it needs for follow-up questions, such as the findings behind a short spoken answer. The user does not see notes.`,
    rejectionRule,
    `When you have nothing to add, do not call ${SPEAK} and reply only ${SILENT}.`,
    SPOKEN_CALL_CONFIRM_PROMPT,
  ].join("\n");
}

export const escapeUpdateText = (text: string) =>
  disarmSlashCommands(text)
    .replace(
      /<(?=\/?(?:voice_updates|spoken_voice_call|live_voice_discussion_mode|runner_note|runner_task|chat_updates)\b)/gi,
      "&lt;",
    )
    .replace(/\p{Sc}(?=[\w:-]*[A-Za-z])/gu, "$&\u200b");

const updateHeading = (update: VoiceDuplexUpdate): string => {
  switch (update.kind) {
    case "speech":
      return `Said to the user (${update.heard ?? "delivered in full"})`;
    case "draft":
      return `Draft ${update.draftId ?? ""}, not delivered`.replace("  ", " ");
    case "notes":
      return "Notes, not shown to the user";
    case "activity":
      return "Meanwhile in the chat";
    case "summary":
      return "Summary of the conversation so far";
    case "user":
      return "The user said";
    case "fyi":
      return "FYI";
  }
};

const formatVoiceDuplexUpdate = (update: VoiceDuplexUpdate): string =>
  `[${updateHeading(update)}]\n${escapeUpdateText(update.text)}`;

export function formatVoiceDuplexUpdates(updates: ReadonlyArray<VoiceDuplexUpdate>): string | null {
  if (updates.length === 0) return null;
  const note =
    updates[0]?.kind === "summary"
      ? "Your conversation with the user until now. The files it names are attached first, then those of the new message."
      : "What happened since your last message.";
  return `<voice_updates note="${note}">\n${updates.map(formatVoiceDuplexUpdate).join("\n\n")}\n</voice_updates>`;
}

export const formatVoiceDuplexPrompt = (
  duplex: VoiceDuplexContext,
  replyMode: LiveVoiceReplyMode,
  surface?: LiveVoiceContextPayload["surface"],
): string => {
  const speakingPolicy =
    duplex.speakingPolicy ?? defaultVoiceDuplexSpeakingPolicy(duplex.track, replyMode);
  return duplex.track === "fast"
    ? fastPrompt(replyMode, surface, speakingPolicy)
    : slowPrompt(replyMode, surface);
};

export const formatVoiceFastPreliminaryPrompt = (): string =>
  `This audio clip is an early part of a longer message; the user is still speaking. Reply with only ${SILENT} and wait for the rest.`;
