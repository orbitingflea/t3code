import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Effect from "effect/Effect";

import { type VoiceDuplexMessage, VoiceDuplexService } from "./VoiceDuplexService.ts";

/** Sends a message with what its thread's agent must know about the fast voice agent. */
export const withVoiceDuplex = Effect.fn("voiceDuplex.withVoiceDuplex")(function* <A, E, R>(
  message: VoiceDuplexMessage | undefined,
  send: (prepared: {
    readonly context?: OrchestrationMessageContext | undefined;
  }) => Effect.Effect<A, E, R>,
) {
  const duplex = yield* VoiceDuplexService;
  if (message === undefined) return yield* send({});
  const { context, accepted } = yield* duplex.prepare(message);
  const result = yield* send(context === undefined ? {} : { context });
  yield* accepted;
  return result;
});
