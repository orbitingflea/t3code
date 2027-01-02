import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSetTelemetryTierInput } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  getClientTelemetryTier,
  relayTracingConsent,
  setClientTelemetryTier,
  setServerRelayTelemetry,
} from "../cloud/publicConfig";
import { filterAvailableSettingsSearchItems } from "../components/settings/settingsSearch";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../hooks/useSettings";
import { startTelemetry } from "../lib/telemetryFleet";
import { createTelemetryFleet, type TelemetryHost } from "../lib/telemetryFleet.logic";

afterEach(() => {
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

    const stop = startTelemetry();
    try {
      expect(getClientTelemetryTier()).toBe("off");
      expect(relayTracingConsent.current()).toBeNull();
    } finally {
      stop();
    }
  });

  it("propagates saved telemetry opt-outs to reconnecting writable remote hosts while keeping local client telemetry off", async () => {
    const registry = AtomRegistry.make();
    const remoteId = EnvironmentId.make("remote-host");
    const optOutAt = "2026-12-01T00:00:00.000Z";
    const hostsAtom = Atom.make<ReadonlyArray<TelemetryHost>>([]);
    const writes: Array<{
      readonly environmentId: EnvironmentId;
      readonly input: ServerSetTelemetryTierInput;
    }> = [];

    const fleet = createTelemetryFleet({
      registry,
      hostsAtom,
      writeHost: async (environmentId, input) => {
        writes.push({ environmentId, input });
        return input.tier;
      },
      readLocal: () => ({ tier: "off", updatedAt: optOutAt }),
      subscribeLocal: () => () => {},
      saveLocal: async () => true,
      applyLocalEffects: () => {
        setServerRelayTelemetry(false);
        setClientTelemetryTier("off");
      },
    });

    setServerRelayTelemetry(null);
    setClientTelemetryTier("full");

    const stop = fleet.start();
    try {
      registry.set(hostsAtom, [
        {
          environmentId: remoteId,
          label: "Remote Host",
          state: "editable",
          choice: { tier: "full", updatedAt: "2026-11-01T00:00:00.000Z" },
          status: { effectiveTier: "full", configuredTier: "full" },
        },
      ]);

      expect(writes).toEqual([
        {
          environmentId: remoteId,
          input: {
            tier: "off",
            updatedAt: optOutAt,
            source: "fleet_sync",
          },
        },
      ]);
      expect(getClientTelemetryTier()).toBe("off");
      expect(relayTracingConsent.current()).toBeNull();
    } finally {
      stop();
    }
  });
});
