import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import type { PreviewNavStatus } from "@t3tools/contracts/preview";
import * as Function from "effect/Function";

import * as ServerBrowserPage from "../preview/ServerBrowserPage.ts";

const NAVIGATION_TIMEOUT_NET_ERROR = {
  code: -7,
  description: "ERR_TIMED_OUT",
} as const;

interface TimeoutTab {
  readonly cdp: { send(method: "Page.stopLoading"): Promise<unknown> };
  readonly control: { trackUntilHandoff(work: Promise<unknown>): void };
  readonly page: {
    goto(
      url: string,
      options: { readonly waitUntil: "commit"; readonly timeout: number },
    ): Promise<unknown>;
  };
  readonly closing: boolean;
  readonly crash: unknown;
  readonly dialog: { readonly type: string } | null;
  loading: boolean;
  loadError: PreviewAutomationLoadError | undefined;
  pendingInitialRequestUrl: string | null;
  readonly navigationGeneration: number;
  stoppedGeneration: number | null;
}

interface NavigationAttempt {
  readonly attemptId: number;
  readonly url: string;
  readonly startGeneration: number;
}

interface TimedOutEntry {
  readonly loadError: PreviewAutomationLoadError;
  readonly retryUrl: string;
}

interface TimeoutTrackerCallbacks<Tab extends TimeoutTab> {
  readonly clearAbortedNavigation: (tab: Tab) => void;
  readonly report: (tab: Tab, navStatus: PreviewNavStatus) => void;
  readonly settleOnAuth: (tab: Tab, start: () => Promise<unknown>) => Promise<void>;
  readonly navigationOptions: { readonly waitUntil: "commit"; readonly timeout: number };
}

const latestAttempt = new WeakMap<TimeoutTab, number>();
const timedOut = new WeakMap<TimeoutTab, TimedOutEntry>();

const isNavigationTimeoutError = (cause: unknown): boolean =>
  (cause instanceof Error && cause.name === "TimeoutError") ||
  (typeof cause === "object" &&
    cause !== null &&
    "tag" in cause &&
    cause.tag === "PreviewAutomationTimeoutError");

/** Starts tracking a navigation attempt on `tab` so stale timeouts cannot overwrite newer work. */
export const begin = (tab: TimeoutTab, url: string): NavigationAttempt => {
  const attemptId = (latestAttempt.get(tab) ?? 0) + 1;
  latestAttempt.set(tab, attemptId);
  return {
    attemptId,
    url,
    startGeneration: tab.navigationGeneration,
  };
};

/** Returns `tab.loadError` when it was produced by a navigation timeout and has not been cleared. */
export const timedOutLoadError = (tab: TimeoutTab): PreviewAutomationLoadError | undefined => {
  const entry = timedOut.get(tab);
  return entry !== undefined && tab.loadError === entry.loadError ? entry.loadError : undefined;
};

const retryUrl = (tab: TimeoutTab): string | undefined => {
  const entry = timedOut.get(tab);
  return entry !== undefined && tab.loadError === entry.loadError ? entry.retryUrl : undefined;
};

export const make = <Tab extends TimeoutTab>(callbacks: TimeoutTrackerCallbacks<Tab>) => {
  /**
   * Transitions a tab to `LoadFailed (ERR_TIMED_OUT)` when a user-driven navigation times out
   * before Chromium commits or emits `requestfailed`, and aborts Chromium's dangling load.
   */
  const handleFailure = (
    tab: Tab,
    attempt: NavigationAttempt,
    navigation: Promise<unknown>,
  ): Promise<void> =>
    navigation.then(Function.constVoid, (cause: unknown) => {
      if (
        !isNavigationTimeoutError(cause) ||
        latestAttempt.get(tab) !== attempt.attemptId ||
        tab.closing ||
        tab.crash !== undefined ||
        tab.dialog?.type === "auth" ||
        tab.loadError !== undefined ||
        tab.stoppedGeneration === tab.navigationGeneration ||
        (tab.navigationGeneration > attempt.startGeneration && !tab.loading)
      ) {
        return;
      }
      callbacks.clearAbortedNavigation(tab);
      tab.loading = false;
      tab.pendingInitialRequestUrl = null;
      // Suppress the ERR_ABORTED emitted when Page.stopLoading cancels Chromium's in-flight request.
      tab.stoppedGeneration = tab.navigationGeneration;
      const safeUrl = ServerBrowserPage.withoutDataPayload(attempt.url).slice(0, 2048);
      const loadError: PreviewAutomationLoadError = {
        url: safeUrl,
        ...NAVIGATION_TIMEOUT_NET_ERROR,
      };
      tab.loadError = loadError;
      timedOut.set(tab, { loadError, retryUrl: attempt.url });
      callbacks.report(tab, {
        _tag: "LoadFailed",
        url: safeUrl,
        title: "",
        ...NAVIGATION_TIMEOUT_NET_ERROR,
      });
      void tab.cdp.send("Page.stopLoading").catch(Function.constVoid);
    });

  const track = (tab: Tab, url: string, start: () => Promise<unknown>): Promise<void> =>
    handleFailure(tab, begin(tab, url), start());

  const retryReload = (tab: Tab): boolean => {
    const url = retryUrl(tab);
    if (url === undefined) return false;
    tab.control.trackUntilHandoff(
      track(tab, url, () =>
        callbacks.settleOnAuth(tab, () => tab.page.goto(url, callbacks.navigationOptions)),
      ),
    );
    return true;
  };

  return {
    handleFailure,
    track,
    retryReload,
  };
};
