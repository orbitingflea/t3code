import * as Effect from "effect/Effect";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";

import type { AntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import { antigravitySteersWithPrompt } from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  countAntigravityUserInputs,
  probeAntigravityForegroundIdleDisk,
  readAntigravityB1Outcome,
  readAntigravityCompactionCheckpoint,
  readAntigravityConversationSummary,
  readAntigravityReleasedOutcome,
} from "./diskProbe.ts";

export function makeAntigravityForegroundIdleEarlyRelease(input: {
  readonly resolveLiveState: (
    runtime?: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<AntigravityRuntimeState>;
}): NonNullable<AcpAdapterFlavor["foregroundIdleEarlyRelease"]> {
  return {
    supported: antigravitySteersWithPrompt,
    countUserInputs: (sessionId, runtime) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => countAntigravityUserInputs(state, sessionId))),
    probeDiskSandwich: ({ runtime, ...request }) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => probeAntigravityForegroundIdleDisk({ ...request, state }))),
    readOutcome: ({ runtime, ...request }) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => readAntigravityReleasedOutcome({ ...request, state }))),
    readB1Outcome: ({ runtime, ...request }) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => readAntigravityB1Outcome({ ...request, state }))),
    readConversationSummary: (sessionId, runtime) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => readAntigravityConversationSummary(state, sessionId))),
    readCompactionCheckpoint: ({ runtime, ...request }) =>
      input
        .resolveLiveState(runtime)
        .pipe(
          Effect.flatMap((state) => readAntigravityCompactionCheckpoint({ ...request, state })),
        ),
  };
}
