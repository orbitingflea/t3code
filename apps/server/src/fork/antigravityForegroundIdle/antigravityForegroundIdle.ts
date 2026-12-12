import * as Effect from "effect/Effect";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";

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
}): NonNullable<AcpAdapterV2Flavor["foregroundIdleEarlyRelease"]> {
  return {
    supported: antigravitySteersWithPrompt,
    countUserInputs: (sessionId, runtime) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => countAntigravityUserInputs(state, sessionId))),
    probeDiskSandwich: ({
      sessionId,
      turnKind,
      compaction,
      expectedUserInputs,
      slotIdleIdx,
      preSupersededIdx,
      runtime,
    }) =>
      input.resolveLiveState(runtime).pipe(
        Effect.flatMap((state) =>
          probeAntigravityForegroundIdleDisk({
            state,
            sessionId,
            turnKind,
            compaction,
            expectedUserInputs,
            slotIdleIdx,
            preSupersededIdx,
          }),
        ),
      ),
    readOutcome: ({ sessionId, idleIdx, stopReason, retired, runtime }) =>
      input.resolveLiveState(runtime).pipe(
        Effect.flatMap((state) =>
          readAntigravityReleasedOutcome({
            state,
            sessionId,
            idleIdx,
            stopReason,
            retired,
          }),
        ),
      ),
    readB1Outcome: ({ sessionId, preSupersededIdx, runtime }) =>
      input.resolveLiveState(runtime).pipe(
        Effect.flatMap((state) =>
          readAntigravityB1Outcome({
            state,
            sessionId,
            preSupersededIdx,
          }),
        ),
      ),
    readConversationSummary: (sessionId, runtime) =>
      input
        .resolveLiveState(runtime)
        .pipe(Effect.flatMap((state) => readAntigravityConversationSummary(state, sessionId))),
    readCompactionCheckpoint: ({ sessionId, expectedUserInputs, preSupersededIdx, runtime }) =>
      input.resolveLiveState(runtime).pipe(
        Effect.flatMap((state) =>
          readAntigravityCompactionCheckpoint({
            state,
            sessionId,
            expectedUserInputs,
            preSupersededIdx,
          }),
        ),
      ),
  };
}
