import {
  AVAILABLE_CONNECTION_STATE,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { AuthSettingsWriteScope, AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  getClientTelemetryTier,
  relayTracingConsent,
  setClientTelemetryTier,
  setServerRelayTelemetry,
} from "../cloud/publicConfig";
import { filterAvailableSettingsSearchItems } from "../components/settings/settingsSearch";
import { environmentCatalog } from "../connection/catalog";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  persistClientSettingsPatch,
} from "../hooks/useSettings";
import { startTelemetry } from "../lib/telemetryFleet";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";

const decodeAuthSessionState = Schema.decodeUnknownSync(AuthSessionState);

afterEach(() => {
  vi.restoreAllMocks();
  __resetClientSettingsPersistenceForTests();
});

describe("fork hidden clutter settings", () => {
  it("hides upstream telemetry, mobile-app promo, and agent feedback from settings search", () => {
    const ids = new Set(
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: true,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: true,
        isWslSettingsRowVisible: true,
        hasThreadAutoSettlement: true,
        hasPrimaryEnvironment: true,
        managedTunnelActive: true,
        hasPeerLinkHost: true,
        hasFastWorktreeCheckoutEnvironment: true,
        hasReflinkWorktreesEnvironment: true,
        hasDeleteOldToolCallsEnvironment: true,
        hasAgentFeedbackEnvironment: false,
        hasTextGeneratorsEnvironment: true,
        hasSecretProvidersEnvironment: true,
        hasControlDefaults: true,
      }).map((item) => item.id),
    );

    expect(ids.has("telemetry")).toBe(false);
    expect(ids.has("mobile-app")).toBe(false);
    expect(ids.has("agent-feedback")).toBe(false);
  });

  it("locks web client telemetry and relay tracing off even when local settings saved full", () => {
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      telemetryTier: "full",
      telemetryTierUpdatedAt: "2026-12-01T00:00:00.000Z",
    });
    setServerRelayTelemetry(null);
    setClientTelemetryTier("full");

    const registry = AtomRegistry.make({
      scheduleTask: (f) => {
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) f();
        });
        return () => {
          cancelled = true;
        };
      },
      initialValues: [[environmentPresentations.presentationsAtom, new Map()]],
    });
    const stop = startTelemetry(registry);
    try {
      expect(getClientTelemetryTier()).toBe("off");
      expect(relayTracingConsent.current()).toBeNull();
    } finally {
      stop();
      registry.dispose();
    }
  });

  it("propagates saved telemetry opt-outs through startTelemetry to reconnecting writable remote servers", async () => {
    const remoteId = EnvironmentId.make("remote-host");
    const optOutAt = "2026-12-01T00:00:00.000Z";
    const setTierSpy = vi
      .spyOn(serverEnvironment.setTelemetryTier, "run")
      .mockImplementation((_registry, payload) =>
        Effect.succeed({
          effectiveTier: payload.input.tier,
          configuredTier: payload.input.tier,
        }),
      );

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      telemetryTier: "off",
      telemetryTierUpdatedAt: optOutAt,
    });

    const registry = AtomRegistry.make({
      scheduleTask: (f) => {
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) f();
        });
        return () => {
          cancelled = true;
        };
      },
      initialValues: [
        [
          environmentPresentations.presentationsAtom,
          new Map<EnvironmentId, EnvironmentPresentation>([
            [
              remoteId,
              {
                entry: { target: { label: "Remote Host" } },
                connection: { phase: "connected" },
                serverConfig: {
                  environment: { capabilities: { telemetryTiers: true } },
                  observability: {
                    telemetry: { effectiveTier: "full", configuredTier: "full" },
                  },
                  settings: {
                    telemetryTier: "full",
                    telemetryTierUpdatedAt: "2026-11-01T00:00:00.000Z",
                  },
                },
              } as unknown as EnvironmentPresentation,
            ],
          ]),
        ],
        [
          environmentCatalog.stateAtom(remoteId),
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            phase: "connected",
            generation: 1,
          }),
        ],
        [
          environmentSession.sessionStateAtom(remoteId),
          AsyncResult.success(
            decodeAuthSessionState({
              authenticated: true,
              auth: {
                policy: "loopback-browser",
                bootstrapMethods: ["one-time-token"],
                sessionMethods: ["bearer-access-token"],
                sessionCookieName: "t3_session",
              },
              scopes: [AuthSettingsWriteScope],
              permissions: [AuthSettingsWriteScope],
            }),
          ),
        ],
      ],
    });

    setServerRelayTelemetry(null);
    setClientTelemetryTier("full");

    const releaseHosted = startTelemetry(registry);
    const releaseApp = startTelemetry(registry);
    try {
      await vi.waitFor(() => {
        expect(setTierSpy).toHaveBeenCalledTimes(1);
        expect(setTierSpy).toHaveBeenCalledWith(registry, {
          environmentId: remoteId,
          input: {
            tier: "off",
            updatedAt: optOutAt,
            source: "fleet_sync",
          },
        });
      });
      releaseHosted();
      await Promise.resolve();
      const newerOptOutAt = "2026-12-02T00:00:00.000Z";
      await persistClientSettingsPatch(
        {
          telemetryTier: "off",
          telemetryTierUpdatedAt: newerOptOutAt,
        },
        () => Promise.resolve(),
      );
      await vi.waitFor(() => {
        expect(setTierSpy).toHaveBeenCalledTimes(2);
        expect(setTierSpy).toHaveBeenLastCalledWith(registry, {
          environmentId: remoteId,
          input: {
            tier: "off",
            updatedAt: newerOptOutAt,
            source: "fleet_sync",
          },
        });
      });
      releaseApp();
      await Promise.resolve();
      await persistClientSettingsPatch(
        {
          telemetryTier: "off",
          telemetryTierUpdatedAt: "2026-12-03T00:00:00.000Z",
        },
        () => Promise.resolve(),
      );
      await Promise.resolve();
      expect(setTierSpy).toHaveBeenCalledTimes(2);
      expect(getClientTelemetryTier()).toBe("off");
      expect(relayTracingConsent.current()).toBeNull();
    } finally {
      releaseHosted();
      releaseApp();
      registry.dispose();
    }
  });
});
