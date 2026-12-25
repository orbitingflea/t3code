import { SYSTEM_MONITOR_LABEL } from "@t3tools/client-runtime/fork/copy";
import { msg, type Msg } from "gt-i18n";

export const NAVIGATION_TAB_ORDER = [
  "threads",
  "usage",
  "system",
  "pullRequests",
  "issues",
] as const;
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number];

const HIDDEN_BY_DEFAULT: readonly NavigationTab[] = ["pullRequests"];

/** The saved tab settings. Both empty means never changed; any change saves both in full. */
export interface SavedNavigationTabs {
  readonly navigationTabOrder: readonly unknown[];
  readonly hiddenNavigationTabs: readonly unknown[];
}

interface NavigationTabs {
  readonly navigationTabOrder: readonly NavigationTab[];
  readonly hiddenNavigationTabs: readonly NavigationTab[];
}

/** Maximum customizable tabs shown in the bottom bar beside Settings (total 4 tabs + compose). */
export const DEFAULT_NAVIGATION_TAB_CAPACITY = 3;

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
  system: SYSTEM_MONITOR_LABEL,
};

export const NAVIGATION_TAB_SETTINGS_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
  system: SYSTEM_MONITOR_LABEL,
};

export function isNavigationTab(value: unknown): value is NavigationTab {
  return NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

/**
 * The complete tab settings: defaults when nothing was saved, and tabs missing from an older saved
 * order at its end.
 */
export function resolveNavigationTabs(saved: SavedNavigationTabs): NavigationTabs {
  const order = saved.navigationTabOrder.filter(isNavigationTab);
  if (order.length === 0 && saved.hiddenNavigationTabs.length === 0) {
    return { navigationTabOrder: NAVIGATION_TAB_ORDER, hiddenNavigationTabs: HIDDEN_BY_DEFAULT };
  }
  return {
    navigationTabOrder: [...new Set([...order, ...NAVIGATION_TAB_ORDER])],
    hiddenNavigationTabs: [...new Set(saved.hiddenNavigationTabs.filter(isNavigationTab))],
  };
}

export function isDefaultNavigationTabs(saved: SavedNavigationTabs): boolean {
  const { navigationTabOrder, hiddenNavigationTabs } = resolveNavigationTabs(saved);
  return (
    navigationTabOrder.every((tab, index) => tab === NAVIGATION_TAB_ORDER[index]) &&
    hiddenNavigationTabs.length === HIDDEN_BY_DEFAULT.length &&
    HIDDEN_BY_DEFAULT.every((tab) => hiddenNavigationTabs.includes(tab))
  );
}

export function moveNavigationTab(
  saved: SavedNavigationTabs,
  tab: NavigationTab,
  position: number,
): NavigationTabs {
  const { navigationTabOrder, hiddenNavigationTabs } = resolveNavigationTabs(saved);
  const order = navigationTabOrder.filter((candidate) => candidate !== tab);
  order.splice(Math.max(0, Math.min(order.length, position)), 0, tab);
  return { navigationTabOrder: order, hiddenNavigationTabs };
}

export function toggleNavigationTabVisibility(
  saved: SavedNavigationTabs,
  tab: NavigationTab,
): NavigationTabs {
  const { navigationTabOrder, hiddenNavigationTabs: hidden } = resolveNavigationTabs(saved);
  return {
    navigationTabOrder,
    hiddenNavigationTabs: hidden.includes(tab)
      ? hidden.filter((candidate) => candidate !== tab)
      : [...hidden, tab],
  };
}

export function enabledNavigationTabs(saved: SavedNavigationTabs): readonly NavigationTab[] {
  const { navigationTabOrder, hiddenNavigationTabs } = resolveNavigationTabs(saved);
  return navigationTabOrder.filter((tab) => !hiddenNavigationTabs.includes(tab));
}

export function visibleNavigationTabs(
  saved: SavedNavigationTabs,
  capacity = DEFAULT_NAVIGATION_TAB_CAPACITY,
): readonly NavigationTab[] {
  return enabledNavigationTabs(saved).slice(0, capacity);
}

export function overflowNavigationTabs(
  saved: SavedNavigationTabs,
  capacity = DEFAULT_NAVIGATION_TAB_CAPACITY,
): readonly NavigationTab[] {
  return enabledNavigationTabs(saved).slice(capacity);
}
