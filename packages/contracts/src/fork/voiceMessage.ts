import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import { CommandId, IsoDateTime, MessageId, NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { ChatAttachmentId } from "../chatAttachment.ts";

export const VOICE_TRANSCRIPTION_PENDING_MARKER = "[Voice message: transcription pending]" as const;
export const VOICE_TRANSCRIPTION_FAILED_MARKER = "[Voice message: transcription failed]" as const;

export const VoiceTranscriptStatus = Schema.Literals(["pending", "completed", "failed"]);
export type VoiceTranscriptStatus = typeof VoiceTranscriptStatus.Type;

export const VoiceTranscriptEntry = Schema.Struct({
  attachmentId: ChatAttachmentId,
  fileName: Schema.String,
  status: VoiceTranscriptStatus,
  /** Unicode code-point [start, end) span in message `text` owned by this recording. */
  start: NonNegativeInt,
  end: NonNegativeInt,
  error: Schema.optionalKey(Schema.String),
  updatedAt: IsoDateTime,
});
export type VoiceTranscriptEntry = typeof VoiceTranscriptEntry.Type;

export const VoiceTranscriptFields = {
  voiceTranscripts: Schema.optional(Schema.Array(VoiceTranscriptEntry)),
} as const;

export const VoiceTranscriptUpdateCommand = Schema.Struct({
  type: Schema.Literal("voice.transcript.update"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: ChatAttachmentId,
  status: VoiceTranscriptStatus,
  text: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type VoiceTranscriptUpdateCommand = typeof VoiceTranscriptUpdateCommand.Type;

export class VoiceMessageError extends Schema.TaggedError<VoiceMessageError>()(
  "VoiceMessageError",
  {
    code: Schema.Literals(["not_found", "invalid_request", "unavailable", "internal"]),
    message: Schema.String,
  },
) {}

export const VOICE_MESSAGE_WS_METHODS = {
  retryTranscription: "fork.voiceMessage.retryTranscription",
} as const;

export const VoiceMessageRetryTranscriptionInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: ChatAttachmentId,
});
export type VoiceMessageRetryTranscriptionInput = typeof VoiceMessageRetryTranscriptionInput.Type;

export const VoiceMessageRetryTranscriptionResult = Schema.Struct({
  ok: Schema.Literal(true),
});
export type VoiceMessageRetryTranscriptionResult = typeof VoiceMessageRetryTranscriptionResult.Type;

const WsVoiceMessageRetryTranscriptionRpc = Rpc.make(VOICE_MESSAGE_WS_METHODS.retryTranscription, {
  payload: VoiceMessageRetryTranscriptionInput,
  success: VoiceMessageRetryTranscriptionResult,
  error: Schema.Union([EnvironmentAuthorizationError, VoiceMessageError]),
});

export const WS_VOICE_MESSAGE_RPCS = [WsVoiceMessageRetryTranscriptionRpc] as const;

export const VOICE_MESSAGE_GUARDED_RPC_SCOPES = {
  [VOICE_MESSAGE_WS_METHODS.retryTranscription]: AuthOrchestrationOperateScope,
} as const;

export const VOICE_MESSAGE_RPC_AGGREGATES = {
  [VOICE_MESSAGE_WS_METHODS.retryTranscription]: "voiceMessage",
} as const;
