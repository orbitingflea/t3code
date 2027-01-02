import { registerScreenUse, screenUseChanged } from "@t3tools/client-runtime/rpc";

import { isUserIdle, watchInteraction } from "../hooks/useLiveRefresh";
import { useThreadPopoutStore, workingThreadPopout } from "../threadPopoutStore";
import { isWindowInView, subscribeWindowInView } from "./documentActivity";

/** Tracks the viewed environment and visibility across the main window and working pop-out. */
export function startScreenUse(options: {
  readonly readMainViewedEnvironmentId: () => string | undefined;
  readonly subscribeMainViewedEnvironment: (listener: () => void) => () => void;
}): () => void {
  const readViewedEnvironmentId = () => {
    const popout = workingThreadPopout();
    if (popout !== undefined) return popout.threadRef.environmentId;
    return options.readMainViewedEnvironmentId();
  };
  const isAppInView = () => {
    const popout = workingThreadPopout();
    return isWindowInView(window) || (popout !== undefined && isWindowInView(popout.window));
  };
  let lastViewedEnvironmentId = readViewedEnvironmentId();
  let wasAppInView = isAppInView();
  let watchedPopoutWindow: Window | null = null;
  let stopWatchingPopoutWindow: (() => void) | null = null;
  const notifyScreenUse = () => {
    const viewedEnvironmentId = readViewedEnvironmentId();
    const inView = isAppInView();
    if (viewedEnvironmentId === lastViewedEnvironmentId && inView === wasAppInView) return;
    lastViewedEnvironmentId = viewedEnvironmentId;
    wasAppInView = inView;
    screenUseChanged();
  };
  const syncPopoutVisibility = () => {
    const nextWindow = workingThreadPopout()?.window ?? null;
    if (nextWindow === watchedPopoutWindow) return;
    stopWatchingPopoutWindow?.();
    watchedPopoutWindow = nextWindow;
    stopWatchingPopoutWindow =
      nextWindow === null ? null : subscribeWindowInView(notifyScreenUse, nextWindow);
  };
  registerScreenUse({
    viewedEnvironmentId: readViewedEnvironmentId,
    isUserAway: () => isUserIdle() || !isAppInView(),
  });
  syncPopoutVisibility();
  const stopMainViewed = options.subscribeMainViewedEnvironment(notifyScreenUse);
  const stopPopouts = useThreadPopoutStore.subscribe(() => {
    syncPopoutVisibility();
    notifyScreenUse();
  });
  const stopMainWindow = subscribeWindowInView(notifyScreenUse, window);
  const stopInteraction = watchInteraction(screenUseChanged);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    stopMainViewed();
    stopPopouts();
    stopWatchingPopoutWindow?.();
    stopWatchingPopoutWindow = null;
    watchedPopoutWindow = null;
    stopMainWindow();
    stopInteraction();
    registerScreenUse({ viewedEnvironmentId: () => undefined });
    screenUseChanged();
  };
}
