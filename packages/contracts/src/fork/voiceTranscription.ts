import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const VOICE_TRANSCRIPTION_PENDING_MARKER = "[Voice message: transcription pending]" as const;
export const VOICE_TRANSCRIPTION_FAILED_MARKER = "[Voice message: transcription failed]" as const;
export const VOICE_TRANSCRIPTION_FAILED_ERROR_CODE = "t3_voice_transcription_failed" as const;

export const VoiceMessageTranscriptStatus = Schema.Literals(["pending", "completed", "failed"]);
export type VoiceMessageTranscriptStatus = typeof VoiceMessageTranscriptStatus.Type;

export const VoiceMessageTranscriptEntry = Schema.Struct({
  status: VoiceMessageTranscriptStatus,
  transcript: Schema.optional(TrimmedNonEmptyString),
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
