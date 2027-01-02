import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";

import { browserDeviceType } from "../connection/clientMetadata";
import { focusedThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { isPageInView, subscribeInteraction, subscribePageInView } from "./documentActivity";
import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
const RECENT_INTERACTION_WINDOW_MS = BackgroundActivity.LEASE_TTL_MS;

function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const next = randomUUID();
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return "ephemeral-browser-client";
  }
}

function resolveClientKind(): "desktop-renderer" | "mobile" | "web" {
  if (window.desktopBridge) return "desktop-renderer";
  const device = browserDeviceType(navigator);
  // The web app on a phone or tablet is not someone at a computer.
  return device === "mobile" || device === "tablet" ? "mobile" : "web";
}

function wasRecentlyInteracted(lastInteractionAtMs: number, observedAtMs: number): boolean {
  return (
    lastInteractionAtMs <= observedAtMs &&
    observedAtMs - lastInteractionAtMs <= RECENT_INTERACTION_WINDOW_MS
  );
}

let lastInteractionAtMs = 0;

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: resolveClientKind,
  clientId: Effect.sync(getClientId),
  activity: {
    isAvailable: () => typeof window !== "undefined" && typeof document !== "undefined",
    renewWhenHidden: true,
    immediateWhenHidden: false,
    read: (observedAtMs) => {
      const visible = isPageInView(window);
      return {
        visible,
        focused: document.hasFocus() || focusedThreadPopout() !== undefined,
        recentlyInteracted: wasRecentlyInteracted(lastInteractionAtMs, observedAtMs),
        appState: visible ? "active" : "background",
      };
    },
    subscribe: (events, clock) => {
      lastInteractionAtMs = clock.currentTimeMillisUnsafe();
      let lastVisible = isPageInView(window);
      const report = () => events.report();
      const handleOnline = () => events.resetAndReport();
      const handleVisibilityChange = () => {
        const visible = isPageInView(window);
        if (visible !== lastVisible) {
          lastVisible = visible;
          events.onVisibilityChange(visible);
        } else {
          events.report();
        }
      };
      const recordInteraction = () => {
        const observedAtMs = clock.currentTimeMillisUnsafe();
        const wasRecent = wasRecentlyInteracted(lastInteractionAtMs, observedAtMs);
        lastInteractionAtMs = observedAtMs;
        if (!wasRecent) events.report();
      };
      const stopWatchingView = subscribePageInView(handleVisibilityChange, window);
      const popoutCleanups = new Map<Window, () => void>();
      const syncPopoutListeners = () => {
        const live = new Set(
          useThreadPopoutStore.getState().popouts.map((popout) => popout.window),
        );
        for (const [popoutWindow, cleanup] of popoutCleanups) {
          if (live.has(popoutWindow)) continue;
          cleanup();
          popoutCleanups.delete(popoutWindow);
        }
        for (const popoutWindow of live) {
          if (popoutCleanups.has(popoutWindow)) continue;
          popoutWindow.addEventListener("focus", report);
          popoutWindow.addEventListener("blur", report);
          popoutCleanups.set(popoutWindow, () => {
            popoutWindow.removeEventListener("focus", report);
            popoutWindow.removeEventListener("blur", report);
          });
        }
      };
      syncPopoutListeners();
      const stopWatchingPopouts = useThreadPopoutStore.subscribe(syncPopoutListeners);
      window.addEventListener("focus", report);
      window.addEventListener("blur", report);
      window.addEventListener("online", handleOnline);
      const stopWatchingInteraction = subscribeInteraction(recordInteraction);
      return () => {
        stopWatchingView();
        stopWatchingPopouts();
        for (const cleanup of popoutCleanups.values()) cleanup();
        popoutCleanups.clear();
        window.removeEventListener("focus", report);
        window.removeEventListener("blur", report);
        window.removeEventListener("online", handleOnline);
        stopWatchingInteraction();
      };
    },
  },
});

export const observeBackgroundActivitySubscription = activity.observeSubscription;
export const retainedBackgroundScopes = activity.retainedScopes;
export const layerObserver = activity.layerObserver;
export const layer = activity.layerReporter;
