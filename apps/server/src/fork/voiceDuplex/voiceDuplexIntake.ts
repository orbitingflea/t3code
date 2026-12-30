import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { type VoiceDuplexMessage, VoiceDuplexService } from "./VoiceDuplexService.ts";

/** Sends a message with what its thread's agent must know about the fast voice agent. */
export const withVoiceDuplex = Effect.fn("voiceDuplex.withVoiceDuplex")(function* <A, E, R>(
  message: VoiceDuplexMessage | undefined,
  send: (prepared: {
    readonly context?: OrchestrationMessageContext | undefined;
  }) => Effect.Effect<A, E, R>,
) {
  const service = yield* Effect.serviceOption(VoiceDuplexService);
  if (message === undefined || Option.isNone(service)) return yield* send({});
  const { context, accepted } = yield* service.value.prepare(message);
  const result = yield* send(context === undefined ? {} : { context });
  yield* accepted;
  return result;
});
