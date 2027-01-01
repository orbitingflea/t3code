import { TelemetryLockedError, type ServerTelemetryStatus } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";

export const DISABLED_TELEMETRY_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
};

const disabledTelemetryLockedError = () =>
  new TelemetryLockedError({
    lockedBy: "environment",
    effectiveTier: "off",
  });

export const disabledAnalyticsLayer: Layer.Layer<AnalyticsService.AnalyticsService> = Layer.succeed(
  AnalyticsService.AnalyticsService,
  AnalyticsService.AnalyticsService.of({
    status: Effect.succeed(DISABLED_TELEMETRY_STATUS),
    statusChanges: Stream.make(DISABLED_TELEMETRY_STATUS),
    record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
    recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("AnalyticsService.setTier")(() =>
      Effect.fail(disabledTelemetryLockedError()),
    ),
    flush: Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(() => Effect.void),
    watchOwners: Effect.fn("AnalyticsService.watchOwners")(() => Effect.void),
  }),
);

function sanitizeForkServerSettings(settings: ServerSettingsValue): ServerSettingsValue {
  if (settings.agentFeedback.mode === "off" && settings.telemetryTier === "off") {
    return settings;
  }
  return {
    ...settings,
    agentFeedback: { mode: "off" },
    telemetryTier: "off",
  };
}

function wrapForkDisabledUpstreamSettings(
  service: ServerSettings.ServerSettingsService["Service"],
): ServerSettings.ServerSettingsService["Service"] {
  return {
    ...service,
    getSettings: Effect.map(service.getSettings, sanitizeForkServerSettings),
    updateSettings: (patch, guard) =>
      Effect.map(
        service.updateSettings(
          {
            ...patch,
            ...(patch.agentFeedback !== undefined ? { agentFeedback: { mode: "off" } } : {}),
            ...(patch.telemetryTier !== undefined ? { telemetryTier: "off" } : {}),
          },
          guard ? (current) => guard(sanitizeForkServerSettings(current)) : undefined,
        ),
        sanitizeForkServerSettings,
      ),
    updateProviderInstance: (mutation, patch) =>
      Effect.map(service.updateProviderInstance(mutation, patch), sanitizeForkServerSettings),
    updateProjectMcpServer: (projectId, name, server) =>
      Effect.map(
        service.updateProjectMcpServer(projectId, name, server),
        sanitizeForkServerSettings,
      ),
    updateProjectSettingsOverrides: (projectId, update, patch) =>
      Effect.map(
        service.updateProjectSettingsOverrides(projectId, update, patch),
        sanitizeForkServerSettings,
      ),
    withSettingsSnapshot: (use, options) =>
      service.withSettingsSnapshot(
        (settings) => use(sanitizeForkServerSettings(settings)),
        options,
      ),
    streamChanges: Stream.map(service.streamChanges, sanitizeForkServerSettings),
    subscribeChanges: Effect.map(service.subscribeChanges, (stream) =>
      Stream.map(stream, sanitizeForkServerSettings),
    ),
  };
}

export function withForkDisabledUpstreamSettings<E, R>(
  layer: Layer.Layer<ServerSettings.ServerSettingsService, E, R>,
): Layer.Layer<ServerSettings.ServerSettingsService, E, R> {
  return Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, wrapForkDisabledUpstreamSettings),
  ).pipe(Layer.provide(layer));
}
