import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

export const requireAcpSessionClose = <
  Started extends { readonly initializeResult: EffectAcpSchema.InitializeResponse },
>(
  started: Started,
) =>
  started.initializeResult.agentCapabilities?.sessionCapabilities?.close != null
    ? Effect.succeed(started)
    : Effect.fail(
        new EffectAcpErrors.AcpRequestError({
          code: -32601,
          method: "session/close",
          errorMessage: "ACP agent does not advertise session/close support",
        }),
      );
