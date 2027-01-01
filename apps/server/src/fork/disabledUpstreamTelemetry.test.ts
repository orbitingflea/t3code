import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

import * as RelayTracing from "../cloud/relayTracing.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import {
  DISABLED_TELEMETRY_STATUS,
  disabledAnalyticsLayer,
  withForkDisabledUpstreamSettings,
} from "./disabledUpstreamTelemetry.ts";

describe("disabledUpstreamTelemetry", () => {
  it("disables relay tracing even when environment variables request telemetry", () => {
    expect(
      RelayTracing.allowedFor(
        { T3CODE_TELEMETRY_ENABLED: "true", T3CODE_TELEMETRY_TIER: "full" },
        undefined,
        "full",
      ),
    ).toBe(false);
    expect(RelayTracing.allowedFor({}, undefined, "minimal")).toBe(false);
  });

  it.effect("locks analytics off and drops events without network traffic", () =>
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      expect(yield* analytics.status).toEqual(DISABLED_TELEMETRY_STATUS);
      expect(yield* Stream.runCollect(analytics.statusChanges)).toEqual([
        DISABLED_TELEMETRY_STATUS,
      ]);
      expect(yield* analytics.record("app.started", { foo: "bar" })).toBe(false);
      expect(
        yield* analytics.recordError({
          runtime: "server",
          source: "test",
          errorTag: "Error",
        }),
      ).toBe(false);
      const exit = yield* Effect.exit(analytics.setTier({ tier: "full" }));
      expect(Exit.isFailure(exit)).toBe(true);
      const error = yield* Effect.flip(analytics.setTier({ tier: "full" }));
      expect(error._tag).toBe("TelemetryLockedError");
      if (error._tag === "TelemetryLockedError") {
        expect(error.effectiveTier).toBe("off");
      }
    }).pipe(Effect.provide(disabledAnalyticsLayer)),
  );

  it.effect("forces agentFeedback and telemetryTier off across reads and updates", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const initial = yield* settings.getSettings;
      expect(initial.agentFeedback.mode).toBe("off");
      expect(initial.telemetryTier).toBe("off");

      const updated = yield* settings.updateSettings({
        agentFeedback: { mode: "auto" },
        telemetryTier: "full",
      });
      expect(updated.agentFeedback.mode).toBe("off");
      expect(updated.telemetryTier).toBe("off");

      const snapshotMode = yield* settings.withSettingsSnapshot((snapshot) =>
        Effect.succeed({
          agentFeedback: snapshot.agentFeedback.mode,
          telemetryTier: snapshot.telemetryTier,
        }),
      );
      expect(snapshotMode).toEqual({
        agentFeedback: "off",
        telemetryTier: "off",
      });
    }).pipe(
      Effect.provide(
        withForkDisabledUpstreamSettings(
          ServerSettings.ServerSettingsService.layerTest({
            agentFeedback: { mode: "auto" },
            telemetryTier: "full",
          }),
        ),
      ),
    ),
  );
});
