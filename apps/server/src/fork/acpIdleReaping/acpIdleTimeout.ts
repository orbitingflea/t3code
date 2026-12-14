import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const sleepDynamicIdleTimeout = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  overrideMs: number | undefined,
  resumableMs: number,
  nonResumableMs: number,
) {
  const resolveTimeout = () => {
    const override = overrideMs ?? runtime.idleTimeoutMs;
    const canResume =
      runtime.canResumeAfterRestart ??
      runtime.providerSession.capabilities.turns.supportsNativeResume === true;
    return Math.max(1, override ?? (canResume ? resumableMs : nonResumableMs));
  };
  let sleptMs = resolveTimeout();
  yield* Effect.sleep(Duration.millis(sleptMs));
  // Re-read in case canResumeAfterRestart flipped after arming.
  while (true) {
    const latestMs = resolveTimeout();
    if (latestMs <= sleptMs) return;
    yield* Effect.sleep(Duration.millis(latestMs - sleptMs));
    sleptMs = latestMs;
  }
});
