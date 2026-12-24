import { describe, expect, it } from "vite-plus/test";

import {
  filterAvailableSettingsSearchItems,
  searchSettings,
} from "../components/settings/settingsSearch";

describe("control defaults settings search", () => {
  it("finds the settings only where the fork hides controls by default", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };
    const ids = (query: string, hasControlDefaults?: boolean) =>
      searchSettings(
        query,
        filterAvailableSettingsSearchItems({
          ...availability,
          ...(hasControlDefaults === undefined ? {} : { hasControlDefaults }),
        }),
      ).map((item) => item.id);
    expect(ids("sidebar issues")).not.toContain("sidebar-pull-requests-issues");
    expect(ids("linked items")).not.toContain("right-panel-menu");
    expect(ids("sidebar issues", false)).not.toContain("sidebar-pull-requests-issues");
    expect(ids("sidebar issues", true)).toContain("sidebar-pull-requests-issues");
    expect(ids("linked items", false)).not.toContain("right-panel-menu");
    expect(ids("linked items", true)).toContain("right-panel-menu");
    expect(ids("terminal drawer")).not.toContain("top-bar-terminal-drawer-button");
    expect(ids("terminal drawer", false)).not.toContain("top-bar-terminal-drawer-button");
    expect(ids("terminal drawer", true)).toContain("top-bar-terminal-drawer-button");
  });

  it("hides right-panel-menu when all gated settings controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });
    expect(available.map((item) => item.id)).not.toContain("right-panel-menu");
  });
});
