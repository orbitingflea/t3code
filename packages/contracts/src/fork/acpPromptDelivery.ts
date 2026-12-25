import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const OrchestrationV2AcpPromptDelivery = Schema.Struct({
  historyEpoch: TrimmedNonEmptyString,
  stepCursor: NonNegativeInt,
  historyDigest: TrimmedNonEmptyString,
  instructionsDigest: Schema.optional(TrimmedNonEmptyString),
  runtimeInstructionsDigest: Schema.optional(TrimmedNonEmptyString),
  appContext: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type OrchestrationV2AcpPromptDelivery = typeof OrchestrationV2AcpPromptDelivery.Type;
