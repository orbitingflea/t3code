import { SpokenCallError } from "@t3tools/contracts/fork/spokenCall";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { LogicalRunnerError } from "../logicalSession/logicalRunners.ts";
import { VoiceDuplexService } from "./VoiceDuplexService.ts";

const noCall = Effect.fail(
  new SpokenCallError({ code: "unavailable", message: "No voice conversation is active." }),
);

const noRunners = Effect.fail(
  new LogicalRunnerError({ message: "This chat has no runners.", refused: true }),
);

/** Sends every message to the thread's own agent alone, outside any voice conversation. */
export const layerSingleAgent = Layer.succeed(
  VoiceDuplexService,
  VoiceDuplexService.of({
    prepare: ({ context }) => Effect.succeed({ context, accepted: Effect.void }),
    speak: () => noCall,
    releaseDraft: () => noCall,
    shareNotes: () => noCall,
    sendToUser: () => Effect.succeed("Shown to the user. Don't repeat it."),
    runners: {
      create: () => noRunners,
      update: () => noRunners,
      remove: () => noRunners,
      post: () => noRunners,
      board: () => Effect.succeed({ runners: [], posts: [] }),
    },
  }),
);
