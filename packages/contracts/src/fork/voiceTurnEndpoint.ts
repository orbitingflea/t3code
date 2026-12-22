import * as Schema from "effect/Schema";

export const VOICE_TURN_ENDPOINT_HTTP_PATH = "/api/fork/voice/turn-endpoint" as const;
export const VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH =
  "/api/fork/voice/turn-endpoint/prepare" as const;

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
