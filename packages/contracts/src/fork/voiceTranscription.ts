import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { SpeechTranscriptionOptions } from "../speech.ts";

export const VOICE_TRANSCRIPTION_PENDING_MARKER = "[Voice message: transcription pending]" as const;
export const VOICE_TRANSCRIPTION_FAILED_MARKER = "[Voice message: transcription failed]" as const;
export const VOICE_TRANSCRIPTION_FAILED_ERROR_CODE = "t3_voice_transcription_failed" as const;

export const VoiceMessageTranscriptStatus = Schema.Literals(["pending", "completed", "failed"]);
export type VoiceMessageTranscriptStatus = typeof VoiceMessageTranscriptStatus.Type;

/** For each on-screen selection of a live voice message, its position in the transcript. */
const selectionOffsets = Schema.optionalKey(Schema.Array(NonNegativeInt));

export const VoiceMessageTranscriptEntry = Schema.Struct({
  status: VoiceMessageTranscriptStatus,
  transcript: Schema.optional(TrimmedNonEmptyString),
  selectionOffsets,
  error: Schema.optional(Schema.String),
  updatedAt: IsoDateTime,
});
export type VoiceMessageTranscriptEntry = typeof VoiceMessageTranscriptEntry.Type;

export const VoiceMessageTranscripts = Schema.Record(
  TrimmedNonEmptyString,
  VoiceMessageTranscriptEntry,
);
export type VoiceMessageTranscripts = typeof VoiceMessageTranscripts.Type;

export const VoiceMessageTranscriptApplyOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("completed"),
    transcript: TrimmedNonEmptyString,
    selectionOffsets,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    error: Schema.String,
  }),
]);
export type VoiceMessageTranscriptApplyOutcome = typeof VoiceMessageTranscriptApplyOutcome.Type;

export const ThreadVoiceTranscriptApplyCommand = Schema.Struct({
  type: Schema.Literal("thread.voice-transcript.apply"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: TrimmedNonEmptyString,
  /** The pending entry's `updatedAt` when its transcription began. */
  attempt: IsoDateTime,
  outcome: VoiceMessageTranscriptApplyOutcome,
});
export type ThreadVoiceTranscriptApplyCommand = typeof ThreadVoiceTranscriptApplyCommand.Type;

export const ThreadVoiceTranscriptRetryCommand = Schema.Struct({
  type: Schema.Literal("thread.voice-transcript.retry"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadVoiceTranscriptRetryCommand = typeof ThreadVoiceTranscriptRetryCommand.Type;

export const VOICE_TRANSCRIPTION_WS_METHODS = {
  retryChatMessage: "fork.voiceTranscription.retryChatMessage",
} as const;

export class VoiceTranscriptionRpcError extends Schema.TaggedError<VoiceTranscriptionRpcError>()(
  "VoiceTranscriptionRpcError",
  {
    message: Schema.String,
  },
) {}

export const RetryChatVoiceTranscriptionInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: Schema.optional(TrimmedNonEmptyString),
});
export type RetryChatVoiceTranscriptionInput = typeof RetryChatVoiceTranscriptionInput.Type;

export const RetryChatVoiceTranscriptionResult = Schema.Struct({
  retried: Schema.Boolean,
});
export type RetryChatVoiceTranscriptionResult = typeof RetryChatVoiceTranscriptionResult.Type;

const WsRetryChatVoiceTranscriptionRpc = Rpc.make(VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage, {
  payload: RetryChatVoiceTranscriptionInput,
  success: RetryChatVoiceTranscriptionResult,
  error: Schema.Union([EnvironmentAuthorizationError, VoiceTranscriptionRpcError]),
});

export const WS_VOICE_TRANSCRIPTION_RPCS = [WsRetryChatVoiceTranscriptionRpc] as const;

export const VOICE_TRANSCRIPTION_GUARDED_RPC_SCOPES = {
  [VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage]: AuthOrchestrationOperateScope,
} as const;

export const VOICE_TRANSCRIPTION_RPC_AGGREGATES = {
  [VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage]: "voiceTranscription",
} as const;

export const SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS = 2_000;
export const SERVER_MODEL_DICTATION_MAX_METADATA_BYTES = 320_000;
export const SERVER_MODEL_DICTATION_MAX_AUDIO_BYTES = 20 * 1024 * 1024;

export const ServerModelDictationContext = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  messageId: Schema.optionalKey(MessageId),
  treeParentNodeId: Schema.optionalKey(TrimmedNonEmptyString),
  quotedText: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(SERVER_MODEL_DICTATION_MAX_QUOTED_TEXT_CHARS)),
  ),
});
export type ServerModelDictationContext = typeof ServerModelDictationContext.Type;

export const ServerModelDictationMetadata = Schema.Struct({
  options: SpeechTranscriptionOptions,
  context: Schema.optionalKey(ServerModelDictationContext),
});
export type ServerModelDictationMetadata = typeof ServerModelDictationMetadata.Type;

export class ServerModelDictationError extends Schema.TaggedError<ServerModelDictationError>()(
  "ServerModelDictationError",
  {
    message: Schema.String,
  },
  { httpApiStatus: 422 },
) {}
