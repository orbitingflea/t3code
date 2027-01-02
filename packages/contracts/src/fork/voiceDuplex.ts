import * as Schema from "effect/Schema";

import { MessageId, ThreadId } from "../baseSchemas.ts";
import { LogicalSpeakingPolicy } from "./logicalSession.ts";

export const VOICE_RELEASE_DRAFT_TOOL_NAME = "voice_release_draft" as const;
export const VOICE_SHARE_NOTES_TOOL_NAME = "voice_share_notes" as const;
export const VOICE_SHARE_NOTES_MAX_LENGTH = 20_000 as const;

export const VOICE_FAST_ID_PREFIX = "voice-fast:" as const;

/** The hidden thread whose agent answers first while `threadId`'s own agent does the work. */
export const voiceFastThreadIdOf = (threadId: ThreadId): ThreadId =>
  ThreadId.make(`${VOICE_FAST_ID_PREFIX}${threadId}`);

export const isVoiceFastThreadId = (threadId: string): boolean =>
  threadId.startsWith(VOICE_FAST_ID_PREFIX);

export const voiceParentThreadIdOf = (threadId: ThreadId): ThreadId | undefined =>
  isVoiceFastThreadId(threadId)
    ? ThreadId.make(threadId.slice(VOICE_FAST_ID_PREFIX.length))
    : undefined;

export const voiceFastMessageIdOf = (messageId: MessageId): MessageId =>
  MessageId.make(`${VOICE_FAST_ID_PREFIX}${messageId}`);

export const voiceParentMessageIdOf = (messageId: MessageId): MessageId | undefined =>
  messageId.startsWith(VOICE_FAST_ID_PREFIX)
    ? MessageId.make(messageId.slice(VOICE_FAST_ID_PREFIX.length))
    : undefined;

export const VoiceDuplexTrack = Schema.Literals(["fast", "slow"]);
export type VoiceDuplexTrack = typeof VoiceDuplexTrack.Type;

export const VoiceDuplexUpdateKind = Schema.Literals([
  "speech",
  "draft",
  "notes",
  "activity",
  /** The conversation that a fresh session replaces. */
  "summary",
  /** What the user said between that summary and now. */
  "user",
  /** System notice attached on the runner's next wakeup. */
  "fyi",
]);
export type VoiceDuplexUpdateKind = typeof VoiceDuplexUpdateKind.Type;

/** Something a voice agent's session has not been told yet. */
export const VoiceDuplexUpdate = Schema.Struct({
  kind: VoiceDuplexUpdateKind,
  text: Schema.String,
  /** How much of a speech the user heard, in words the model reads. */
  heard: Schema.optionalKey(Schema.String),
  draftId: Schema.optionalKey(Schema.String),
});
export type VoiceDuplexUpdate = typeof VoiceDuplexUpdate.Type;

/** Filled in by the server; a value a client sends is replaced. */
export const VoiceDuplexContext = Schema.Struct({
  track: VoiceDuplexTrack,
  /** How this runner addresses the user for this turn. */
  speakingPolicy: Schema.optionalKey(LogicalSpeakingPolicy),
  /** On the fast track, the user message this one copies. Absent when it copies none. */
  latestUserMessageId: Schema.optionalKey(MessageId),
  updates: Schema.optionalKey(Schema.Array(VoiceDuplexUpdate)),
});
export type VoiceDuplexContext = typeof VoiceDuplexContext.Type;
