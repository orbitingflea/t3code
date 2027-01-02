import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const VOICE_SPEAK_TOOL_NAME = "voice_speak" as const;
export const VOICE_SPEAK_MAX_TEXT_LENGTH = 4_000;

export const SpokenCallUtteranceId = TrimmedNonEmptyString.pipe(
  Schema.brand("SpokenCallUtteranceId"),
);
export type SpokenCallUtteranceId = typeof SpokenCallUtteranceId.Type;

export const SpokenCallClientId = TrimmedNonEmptyString.pipe(Schema.brand("SpokenCallClientId"));
export type SpokenCallClientId = typeof SpokenCallClientId.Type;

export const SpokenCallInterruptReason = Schema.Literals([
  "barge_in",
  "manual_stop",
  "hang_up",
  "superseded",
]);
export type SpokenCallInterruptReason = typeof SpokenCallInterruptReason.Type;

export const SpokenCallPlaybackOutcome = Schema.Literals(["completed", "interrupted", "error"]);
export type SpokenCallPlaybackOutcome = typeof SpokenCallPlaybackOutcome.Type;

export const SpokenCallMessageStatus = Schema.Literals(["speaking", "completed", "interrupted"]);
export type SpokenCallMessageStatus = typeof SpokenCallMessageStatus.Type;

export const SpokenCallMessageResult = Schema.Struct({
  status: SpokenCallMessageStatus,
  text: Schema.String,
  heardCount: NonNegativeInt,
  totalSentences: NonNegativeInt,
  cutoffCharIndex: NonNegativeInt,
  interruptReason: Schema.optional(SpokenCallInterruptReason),
});
export type SpokenCallMessageResult = typeof SpokenCallMessageResult.Type;

export const SPOKEN_CALL_WS_METHODS = {
  subscribe: "fork.spokenCall.subscribe",
  reportClientState: "fork.spokenCall.reportClientState",
  reportPlayback: "fork.spokenCall.reportPlayback",
} as const;

export const SpokenCallBlockedReason = Schema.Literals([
  "no_active_call",
  "already_speaking",
  "unread_user_message",
  "unread_agent_speech",
  "stale_generation",
  "user_speaking",
]);
export type SpokenCallBlockedReason = typeof SpokenCallBlockedReason.Type;

export class SpokenCallError extends Schema.TaggedError<SpokenCallError>()("SpokenCallError", {
  message: Schema.String,
  code: Schema.optional(
    Schema.Literals([
      "unavailable",
      "no_active_call",
      "already_speaking",
      "unread_user_message",
      "unread_agent_speech",
      "stale_generation",
      "user_speaking",
      "empty_text",
      "playback_error",
    ]),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const SpokenCallSubscribeInput = Schema.Struct({
  threadId: ThreadId,
  clientId: SpokenCallClientId,
});
export type SpokenCallSubscribeInput = typeof SpokenCallSubscribeInput.Type;

export const SpokenCallStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
  }),
  Schema.Struct({
    type: Schema.Literal("play"),
    utteranceId: SpokenCallUtteranceId,
    text: Schema.String,
    sentences: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("cancel"),
    utteranceId: SpokenCallUtteranceId,
  }),
]);
export type SpokenCallStreamEvent = typeof SpokenCallStreamEvent.Type;

export const SpokenCallReportClientStateInput = Schema.Struct({
  threadId: ThreadId,
  clientId: SpokenCallClientId,
  userSpeaking: Schema.Boolean,
});
export type SpokenCallReportClientStateInput = typeof SpokenCallReportClientStateInput.Type;

export const SpokenCallReportPlaybackInput = Schema.Struct({
  threadId: ThreadId,
  clientId: SpokenCallClientId,
  utteranceId: SpokenCallUtteranceId,
  outcome: SpokenCallPlaybackOutcome,
  spokenSentenceCount: NonNegativeInt,
  interruptReason: Schema.optional(SpokenCallInterruptReason),
  error: Schema.optional(Schema.String),
});
export type SpokenCallReportPlaybackInput = typeof SpokenCallReportPlaybackInput.Type;

export const SpokenCallAck = Schema.Struct({
  ok: Schema.Literal(true),
});
export type SpokenCallAck = typeof SpokenCallAck.Type;

const WsSpokenCallSubscribeRpc = Rpc.make(SPOKEN_CALL_WS_METHODS.subscribe, {
  payload: SpokenCallSubscribeInput,
  success: SpokenCallStreamEvent,
  error: Schema.Union([EnvironmentAuthorizationError, SpokenCallError]),
  stream: true,
});

const WsSpokenCallReportClientStateRpc = Rpc.make(SPOKEN_CALL_WS_METHODS.reportClientState, {
  payload: SpokenCallReportClientStateInput,
  success: SpokenCallAck,
  error: Schema.Union([EnvironmentAuthorizationError, SpokenCallError]),
});

const WsSpokenCallReportPlaybackRpc = Rpc.make(SPOKEN_CALL_WS_METHODS.reportPlayback, {
  payload: SpokenCallReportPlaybackInput,
  success: SpokenCallAck,
  error: Schema.Union([EnvironmentAuthorizationError, SpokenCallError]),
});

export const WS_SPOKEN_CALL_RPCS = [
  WsSpokenCallSubscribeRpc,
  WsSpokenCallReportClientStateRpc,
  WsSpokenCallReportPlaybackRpc,
] as const;

export const SPOKEN_CALL_GUARDED_RPC_SCOPES = {
  [SPOKEN_CALL_WS_METHODS.reportClientState]: AuthOrchestrationOperateScope,
  [SPOKEN_CALL_WS_METHODS.reportPlayback]: AuthOrchestrationOperateScope,
} as const;

export const SPOKEN_CALL_RPC_AGGREGATES = {
  [SPOKEN_CALL_WS_METHODS.subscribe]: "spokenCall",
  [SPOKEN_CALL_WS_METHODS.reportClientState]: "spokenCall",
  [SPOKEN_CALL_WS_METHODS.reportPlayback]: "spokenCall",
} as const;
