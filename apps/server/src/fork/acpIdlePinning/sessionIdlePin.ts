import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const probeSessionIdlePinState = (
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
): Effect.Effect<ProviderAdapter.ProviderAdapterV2IdlePinState> =>
  runtime.idlePinState === undefined
    ? Effect.succeed({ active: false })
    : runtime.idlePinState.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("ProviderSessionManagerV2 idlePinState probe failed", {
              providerSessionId: runtime.providerSessionId,
              cause,
            }).pipe(Effect.as({ active: false })),
        ),
      );

export function resolveIdlePinSinceMs(input: {
  readonly entryPinnedSinceMs: number | null;
  readonly idlePin: ProviderAdapter.ProviderAdapterV2IdlePinState;
  readonly now: number;
}): number {
  const basePinnedSinceMs = input.entryPinnedSinceMs ?? input.now;
  return input.idlePin.active &&
    input.idlePin.lastActivityAtMs !== undefined &&
    input.idlePin.lastActivityAtMs > basePinnedSinceMs
    ? Math.min(input.now, input.idlePin.lastActivityAtMs)
    : basePinnedSinceMs;
}
