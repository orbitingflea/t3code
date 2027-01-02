import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultNavigationTabs,
  moveNavigationTab,
  NAVIGATION_TAB_ORDER,
  overflowNavigationTabs,
  resolveNavigationTabs,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigationTabs.ts";
import { shouldShowComposeFab } from "./splitView.logic.ts";

const NEVER_CHANGED = { navigationTabOrder: [], hiddenNavigationTabs: [] };

describe("navigationTabs", () => {
  it("defaults to Chats, Usage, System in the bar, Issues in Settings, and PRs hidden", () => {
    expect(isDefaultNavigationTabs(NEVER_CHANGED)).toBe(true);
    expect(visibleNavigationTabs(NEVER_CHANGED)).toEqual(["threads", "usage", "system"]);
    expect(overflowNavigationTabs(NEVER_CHANGED)).toEqual(["issues"]);
  });

  it("completes partial or unknown saved orders without duplicates", () => {
    const saved = {
      navigationTabOrder: ["issues", "unknown", "threads", "issues"],
      hiddenNavigationTabs: [],
    };
    expect(resolveNavigationTabs(saved)).toEqual({
      navigationTabOrder: ["issues", "threads", "usage", "system", "pullRequests"],
      hiddenNavigationTabs: [],
    });
  });

  it("keeps PRs shown after the user turns them on, and hides them again on request", () => {
    const shown = toggleNavigationTabVisibility(NEVER_CHANGED, "pullRequests");
    expect(isDefaultNavigationTabs(shown)).toBe(false);
    expect(overflowNavigationTabs(shown)).toEqual(["pullRequests", "issues"]);
    expect(visibleNavigationTabs(moveNavigationTab(shown, "pullRequests", 1))).toEqual([
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(isDefaultNavigationTabs(toggleNavigationTabVisibility(shown, "pullRequests"))).toBe(
      true,
    );
  });

  it("moving a tab leaves the default-hidden PRs hidden", () => {
    const moved = moveNavigationTab(NEVER_CHANGED, "issues", 0);
    expect(resolveNavigationTabs(moved).hiddenNavigationTabs).toEqual(["pullRequests"]);
    expect(visibleNavigationTabs(moved)).toEqual(["issues", "threads", "usage"]);
    expect(moved.navigationTabOrder).toHaveLength(NAVIGATION_TAB_ORDER.length);
  });

  it("hiding a tab promotes the next one into the bar", () => {
    const hidden = toggleNavigationTabVisibility(NEVER_CHANGED, "usage");
    expect(visibleNavigationTabs(hidden)).toEqual(["threads", "system", "issues"]);
    expect(overflowNavigationTabs(hidden)).toEqual([]);
  });

  it("hides the floating compose button on Usage screens and keeps it on other tabs", () => {
    expect(
      shouldShowComposeFab({
        activeTab: "UsageTab",
        activeRouteName: "Usage",
        tabBarHidden: false,
      }),
    ).toBe(false);
    expect(
      shouldShowComposeFab({
        activeTab: "SettingsTab",
        activeRouteName: "OverflowUsage",
        tabBarHidden: false,
      }),
    ).toBe(false);
    expect(
      shouldShowComposeFab({ activeTab: "Chats", activeRouteName: "Home", tabBarHidden: false }),
    ).toBe(true);
    expect(
      shouldShowComposeFab({ activeTab: "Chats", activeRouteName: "Wrapped", tabBarHidden: false }),
    ).toBe(true);
    expect(
      shouldShowComposeFab({
        activeTab: "UsageTab",
        activeRouteName: "Wrapped",
        tabBarHidden: false,
      }),
    ).toBe(false);
    expect(
      shouldShowComposeFab({ activeTab: "Chats", activeRouteName: "Thread", tabBarHidden: true }),
    ).toBe(false);
  });
});
