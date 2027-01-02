import { TelemetryLockedError, type ServerTelemetryStatus } from "@t3tools/contracts/server";
import type {
  ServerSettings as ServerSettingsValue,
  ServerSettingsPatch,
  TelemetryTier,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";

export const DISABLED_TELEMETRY_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
};

const disabledTelemetryStatus = (configuredTier: TelemetryTier = "off"): ServerTelemetryStatus => ({
  effectiveTier: "off",
  configuredTier,
  lockedBy: "environment",
});

const disabledTelemetryLockedError = () =>
  new TelemetryLockedError({
    lockedBy: "environment",
    effectiveTier: "off",
  });

export const disabledAnalyticsLayer: Layer.Layer<AnalyticsService.AnalyticsService> = Layer.effect(
  AnalyticsService.AnalyticsService,
  Effect.gen(function* () {
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const status = Option.match(settings, {
      onNone: () => Effect.succeed(DISABLED_TELEMETRY_STATUS),
      onSome: (service) =>
        service.getSettings.pipe(
          Effect.map((saved) => disabledTelemetryStatus(saved.telemetryTier)),
          Effect.orElseSucceed(() => DISABLED_TELEMETRY_STATUS),
        ),
    });
    const statusChanges = Option.match(settings, {
      onNone: () => Stream.make(DISABLED_TELEMETRY_STATUS),
      onSome: (service) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const changes = yield* service.subscribeChanges;
            const initial = yield* status;
            return Stream.concat(
              Stream.make(initial),
              Stream.map(changes, (saved) => disabledTelemetryStatus(saved.telemetryTier)),
            ).pipe(Stream.changesWith((a, b) => a.configuredTier === b.configuredTier));
          }),
        ),
    });
    return AnalyticsService.AnalyticsService.of({
      status,
      statusChanges,
      record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
      recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
      setTier: Effect.fn("AnalyticsService.setTier")(() =>
        Effect.fail(disabledTelemetryLockedError()),
      ),
      flush: Effect.void,
      recordOwners: Effect.fn("AnalyticsService.recordOwners")(() => Effect.void),
      watchOwners: Effect.fn("AnalyticsService.watchOwners")(() => Effect.void),
    });
  }),
);

function sanitizeForkServerSettings(settings: ServerSettingsValue): ServerSettingsValue {
  if (settings.agentFeedback.mode === "off") {
    return settings;
  }
  return {
    ...settings,
    agentFeedback: { mode: "off" },
  };
}

function sanitizeForkSettingsPatch(patch: ServerSettingsPatch): ServerSettingsPatch {
  if (patch.agentFeedback === undefined) {
    return patch;
  }
  return {
    ...patch,
    agentFeedback: { mode: "off" },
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
          sanitizeForkSettingsPatch(patch),
          guard ? (current) => guard(sanitizeForkServerSettings(current)) : undefined,
        ),
        sanitizeForkServerSettings,
      ),
    updateProviderInstance: (mutation, patch) =>
      Effect.map(
        service.updateProviderInstance(
          mutation,
          patch === undefined ? undefined : sanitizeForkSettingsPatch(patch),
        ),
        sanitizeForkServerSettings,
      ),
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
