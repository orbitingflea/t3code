import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** The runtime was not ready for a turn, but the session is intact. */
export class AcpTurnStartRefusalError extends Schema.TaggedError<AcpTurnStartRefusalError>()(
  "AcpTurnStartRefusalError",
  {
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isAcpTurnStartRefusalError = Schema.is(AcpTurnStartRefusalError);

export const refuseTurnStartAfter = (
  abandonWakes: Effect.Effect<void>,
  restartRuntime: Effect.Effect<void> = Effect.void,
) =>
  Effect.catch((error: ProviderAdapter.ProviderAdapterProtocolError) =>
    abandonWakes.pipe(
      Effect.andThen(
        Predicate.isTagged(error.cause, "T3BashUnavailableError") ? restartRuntime : Effect.void,
      ),
      Effect.andThen(
        Effect.fail(new AcpTurnStartRefusalError({ detail: error.detail, cause: error })),
      ),
    ),
  );
