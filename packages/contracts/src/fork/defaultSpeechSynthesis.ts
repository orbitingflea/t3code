import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ForwardCompatibleNullable } from "../baseSchemas.ts";
import { SpeechSynthesisProvider } from "../readAloud.ts";

/**
 * Host-configured default speech synthesis engine for clients whose local read-aloud setting is
 * still untouched. `null` keeps the built-in default (no cloud vendor hardcoded in code).
 */
export const ServerDefaultSpeechSynthesis = Schema.Struct({
  provider: Schema.Union([SpeechSynthesisProvider, Schema.Literal("system")]),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  voice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});
export type ServerDefaultSpeechSynthesis = typeof ServerDefaultSpeechSynthesis.Type;

export const DefaultSpeechSynthesisSettings = {
  defaultSpeechSynthesis: ForwardCompatibleNullable(ServerDefaultSpeechSynthesis).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
};

export const DefaultSpeechSynthesisSettingsPatch = {
  defaultSpeechSynthesis: Schema.optionalKey(Schema.NullOr(ServerDefaultSpeechSynthesis)),
};
