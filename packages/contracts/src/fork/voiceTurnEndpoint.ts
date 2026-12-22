import * as Schema from "effect/Schema";

export const VOICE_TURN_ENDPOINT_SAMPLE_RATE = 16_000 as const;
export const VOICE_TURN_ENDPOINT_WINDOW_SECONDS = 8 as const;
export const VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD = 0.5 as const;

export const VoiceTurnEndpointResult = Schema.Struct({
  complete: Schema.Boolean,
  probability: Schema.Number,
  threshold: Schema.Number,
  inferenceMs: Schema.Number,
});
export type VoiceTurnEndpointResult = typeof VoiceTurnEndpointResult.Type;
