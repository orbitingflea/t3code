import { describe, expect, it } from "vite-plus/test";

import {
  getClientTelemetryTier,
  relayTracingConsent,
  setClientTelemetryTier,
  setServerRelayTelemetry,
} from "../cloud/publicConfig";
import { filterAvailableSettingsSearchItems } from "../components/settings/settingsSearch";
import { startTelemetry } from "../lib/telemetryFleet";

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

  it("locks web client telemetry and relay tracing off even without a primary server", () => {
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
});
