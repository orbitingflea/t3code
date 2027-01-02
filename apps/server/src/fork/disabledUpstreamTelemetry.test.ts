import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NetService from "@t3tools/shared/Net";
import * as CliError from "effect/cli/CliError";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../binCli.ts";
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

  it.effect("reports saved configuredTier while keeping effectiveTier locked off", () =>
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const expected = {
        effectiveTier: "off",
        configuredTier: "full",
        lockedBy: "environment",
      };
      expect(yield* analytics.status).toEqual(expected);
      expect(yield* Stream.runCollect(Stream.take(analytics.statusChanges, 1))).toEqual([expected]);
    }).pipe(
      Effect.provide(
        disabledAnalyticsLayer.pipe(
          Layer.provide(
            withForkDisabledUpstreamSettings(
              ServerSettings.ServerSettingsService.layerTest({
                agentFeedback: { mode: "auto" },
                telemetryTier: "full",
              }),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "forces agentFeedback off across reads, updates, and provider updates while preserving saved telemetryTier",
    () =>
      Effect.gen(function* () {
        const rawSettings = yield* ServerSettings.ServerSettingsService;
        const wrappedLayer = withForkDisabledUpstreamSettings(
          Layer.succeed(ServerSettings.ServerSettingsService, rawSettings),
        );

        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const initial = yield* settings.getSettings;
          expect(initial.agentFeedback.mode).toBe("off");
          expect(initial.telemetryTier).toBe("full");

          const updated = yield* settings.updateSettings({
            agentFeedback: { mode: "auto" },
          });
          expect(updated.agentFeedback.mode).toBe("off");

          const afterProviderUpdate = yield* settings.updateProviderInstance(
            {
              operation: "upsert",
              instanceId: ProviderInstanceId.make("codex"),
              instance: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex Test",
                enabled: true,
              },
            },
            {
              agentFeedback: { mode: "auto" },
            },
          );
          expect(afterProviderUpdate.agentFeedback.mode).toBe("off");

          const snapshotMode = yield* settings.withSettingsSnapshot((snapshot) =>
            Effect.succeed({
              agentFeedback: snapshot.agentFeedback.mode,
              telemetryTier: snapshot.telemetryTier,
            }),
          );
          expect(snapshotMode).toEqual({
            agentFeedback: "off",
            telemetryTier: "full",
          });
        }).pipe(Effect.provide(wrappedLayer));

        const persisted = yield* rawSettings.getSettings;
        expect(persisted.agentFeedback.mode).toBe("off");
        expect(persisted.telemetryTier).toBe("full");
      }).pipe(
        Effect.provide(
          ServerSettings.ServerSettingsService.layerTest({
            agentFeedback: { mode: "auto" },
            telemetryTier: "full",
          }),
        ),
      ),
  );

  it.effect("does not register the removed feedback CLI subcommand", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(runCliWith(["feedback", "list"], { version: "0.0.0" }));
      expect(CliError.isCliError(error)).toBe(true);
      if (!CliError.isCliError(error)) return;
      expect(error._tag).toBe("ShowHelp");
      if (error._tag === "ShowHelp") {
        expect(error.commandPath).toEqual(["t3"]);
        expect(error.errors.map((entry) => entry._tag)).toEqual(["UnexpectedArgument"]);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
  );
});
