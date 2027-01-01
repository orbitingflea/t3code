import * as Schema from "effect/Schema";

import { MessageId } from "../baseSchemas.ts";
import { VoiceDuplexContext } from "./voiceDuplex.ts";

export const VOICE_TURN_ENDPOINT_HTTP_PATH = "/api/fork/voice/turn-endpoint" as const;
export const VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH =
  "/api/fork/voice/turn-endpoint/prepare" as const;
export const VOICE_VAD_MODEL_HTTP_PATH = "/api/fork/voice/vad-model" as const;

export const LIVE_VOICE_CONTEXT_KIND = "fork-live-voice" as const;
export const LIVE_VOICE_MAX_SELECTED_TEXT_CHARS = 2_000 as const;
export const LIVE_VOICE_MAX_SELECTIONS = 20 as const;
export const LIVE_VOICE_MAX_SCREEN_VIEWS = 8 as const;
export const LIVE_VOICE_MAX_SCREEN_EXCERPT_CHARS = 160 as const;

export const LiveVoiceChunkRole = Schema.Literals(["preliminary", "final"]);
export type LiveVoiceChunkRole = typeof LiveVoiceChunkRole.Type;

/** How the user takes in replies: reading them on screen, or hearing them on a voice call. */
export const LiveVoiceReplyMode = Schema.Literals(["text", "spoken"]);
export type LiveVoiceReplyMode = typeof LiveVoiceReplyMode.Type;

const LiveVoiceSelectedText = Schema.String.check(
  Schema.isMaxLength(LIVE_VOICE_MAX_SELECTED_TEXT_CHARS),
);

/** Something the user selected on screen around or while speaking. */
export const LiveVoiceSelection = Schema.Struct({
  /** From the start of this message's recording; zero or less is before it. */
  atMs: Schema.Int,
  text: LiveVoiceSelectedText,
  /** An earlier message already carried it in full and it is still selected; `text` is an excerpt. */
  held: Schema.optionalKey(Schema.Literal(true)),
});
export type LiveVoiceSelection = typeof LiveVoiceSelection.Type;

const LiveVoiceScreenExcerpt = Schema.String.check(
  Schema.isMaxLength(LIVE_VOICE_MAX_SCREEN_EXCERPT_CHARS),
);

/** The part of the chat that was on screen from one moment of the speech on. */
export const LiveVoiceScreenView = Schema.Struct({
  /** From the start of this message's recording. */
  atMs: Schema.Int,
  /** The newest messages, older ones the user scrolled up to, or no chat at all. */
  shows: Schema.Literals(["latest", "earlier", "nothing"]),
  /** The first words on screen; all of them when `to` is absent. */
  from: Schema.optionalKey(LiveVoiceScreenExcerpt),
  /** The last words on screen. */
  to: Schema.optionalKey(LiveVoiceScreenExcerpt),
  /** The title of the chat on screen when it is not the one the user talks to. */
  otherThread: Schema.optionalKey(LiveVoiceScreenExcerpt),
});
export type LiveVoiceScreenView = typeof LiveVoiceScreenView.Type;

export const LiveVoiceContextPayload = Schema.Struct({
  /** Absent means "text". */
  replyMode: Schema.optionalKey(LiveVoiceReplyMode),
  /** Whether the user chose the fast voice agent for this live-voice message. */
  fastAgent: Schema.optionalKey(Schema.Boolean),
  /** In the order they were made. */
  selections: Schema.optionalKey(
    Schema.Array(LiveVoiceSelection).check(Schema.isMaxLength(LIVE_VOICE_MAX_SELECTIONS)),
  ),
  /** What older clients send instead: the one text selected when the recording ended. */
  selectedText: Schema.optionalKey(LiveVoiceSelectedText),
  /** What the chat showed during the speech, in order. */
  screen: Schema.optionalKey(
    Schema.Array(LiveVoiceScreenView).check(Schema.isMaxLength(LIVE_VOICE_MAX_SCREEN_VIEWS)),
  ),
  chunkRole: Schema.optionalKey(LiveVoiceChunkRole),
  utteranceId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))),
  /** Messages carrying the earlier parts of the same utterance, in spoken order. */
  precedingMessageIds: Schema.optionalKey(Schema.Array(MessageId)),
  /** Set when the message does not come from the app's own microphone. A typed one only carries updates. */
  surface: Schema.optionalKey(Schema.Literals(["meeting", "typed"])),
  duplex: Schema.optionalKey(VoiceDuplexContext),
});
export type LiveVoiceContextPayload = typeof LiveVoiceContextPayload.Type;

export const VOICE_TURN_ENDPOINT_SAMPLE_RATE = 16_000 as const;
export const VOICE_TURN_ENDPOINT_WINDOW_SECONDS = 8 as const;
export const VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD = 0.5 as const;
export const VOICE_TURN_ENDPOINT_MAX_BODY_BYTES = 2 * 1024 * 1024;

export const VoiceTurnEndpointResult = Schema.Struct({
  complete: Schema.Boolean,
  probability: Schema.Number,
  threshold: Schema.Number,
  inferenceMs: Schema.Number,
});
export type VoiceTurnEndpointResult = typeof VoiceTurnEndpointResult.Type;

export const VoiceTurnEndpointPrepareResult = Schema.Struct({
  ready: Schema.Literal(true),
  earlyChunkSupported: Schema.optionalKey(Schema.Boolean),
});
export type VoiceTurnEndpointPrepareResult = typeof VoiceTurnEndpointPrepareResult.Type;

export const VoiceTurnEndpointErrorCode = Schema.Literals([
  "invalid_audio",
  "model_download_failed",
  "inference_failed",
]);
export type VoiceTurnEndpointErrorCode = typeof VoiceTurnEndpointErrorCode.Type;

export const VoiceTurnEndpointErrorResponse = Schema.Struct({
  code: VoiceTurnEndpointErrorCode,
  message: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});
export type VoiceTurnEndpointErrorResponse = typeof VoiceTurnEndpointErrorResponse.Type;
