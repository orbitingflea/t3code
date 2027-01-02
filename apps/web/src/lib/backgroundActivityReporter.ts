import { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";

<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
import { focusedThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { isPageInView, subscribeInteraction, subscribePageInView } from "./documentActivity";
=======
import { browserDeviceType } from "../connection/clientMetadata";
import { useThreadPopoutStore } from "../threadPopoutStore";
import { isPageInView, subscribePageInView } from "./documentActivity";
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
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

<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
=======
function resolveClientKind(): ClientActivityReportInput["clientKind"] {
  if (window.desktopBridge) return "desktop-renderer";
  const device = browserDeviceType(navigator);
  // The web app on a phone or tablet is not someone at a computer.
  return device === "mobile" || device === "tablet" ? "mobile" : "web";
}

>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
function wasRecentlyInteracted(lastInteractionAtMs: number, observedAtMs: number): boolean {
  return (
    lastInteractionAtMs <= observedAtMs &&
    observedAtMs - lastInteractionAtMs <= RECENT_INTERACTION_WINDOW_MS
  );
}

let lastInteractionAtMs = 0;

<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: () => (window.desktopBridge ? "desktop-renderer" : "web"),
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
=======
function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.scopes,
  ]);
}

function scopeForSubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): BackgroundScope | null {
  if (observation.method === WS_METHODS.subscribeResourceTelemetry) {
    return { type: "diagnostics" };
  }
  if (observation.method !== WS_METHODS.subscribeVcsStatus) {
    return null;
  }
  const input = observation.input as { readonly cwd?: unknown; readonly includeRemote?: unknown };
  if (input.includeRemote === false) return null;
  return typeof input.cwd === "string" ? { type: "vcs-status", cwd: input.cwd } : null;
}

function retainBackgroundScope(environmentId: EnvironmentId, scope: BackgroundScope): () => void {
  const key = stableScopeKey(environmentId, scope);
  const existing = retainedScopes.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    retainedScopes.set(key, { environmentId, scope, refCount: 1 });
    notifyRetainedScopesChanged();
  }

  return () => {
    const current = retainedScopes.get(key);
    if (!current) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      retainedScopes.delete(key);
      notifyRetainedScopesChanged();
    }
  };
}

export function observeBackgroundActivitySubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): Effect.Effect<Effect.Effect<void>> {
  const scope = scopeForSubscription(observation);
  if (scope === null) {
    return Effect.succeed(Effect.void);
  }
  return Effect.sync(() => {
    const release = retainBackgroundScope(observation.environmentId as EnvironmentId, scope);
    return Effect.sync(release);
  });
}

export function retainedBackgroundScopes(
  environmentId: EnvironmentId,
): ReadonlyArray<BackgroundScope> {
  return Array.from(retainedScopes.values(), (entry) =>
    entry.environmentId === environmentId ? entry.scope : null,
  ).filter((scope): scope is BackgroundScope => scope !== null);
}

export const layerObserver = Layer.succeed(
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcSubscriptionObserver.of({
    observe: observeBackgroundActivitySubscription,
  }),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const clock = yield* Clock.Clock;
    const layerScope = yield* Effect.scope;
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
    const inFlightByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const latestAttemptByEnvironment = new Map<EnvironmentId, ReportAttempt>();
    const reassertEpochByEnvironment = new Map<EnvironmentId, number>();
    const lastObservedGenerationByEnvironment = new Map<EnvironmentId, number>();
    const lookupInFlightByEnvironment = new Map<EnvironmentId, PendingStateLookup>();
    const pendingRetryByEnvironment = new Map<EnvironmentId, PendingRetry>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
    let nextAttemptSeq = 0;
    let disposed = false;
    let stopWatchingView = () => {};
    let stopWatchingPopouts = () => {};

    const cancelPendingLookup = (environmentId: EnvironmentId) => {
      const pending = lookupInFlightByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      lookupInFlightByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelPendingRetry = (environmentId: EnvironmentId) => {
      const pending = pendingRetryByEnvironment.get(environmentId);
      if (pending === undefined) return;
      pending.cancelled = true;
      pendingRetryByEnvironment.delete(environmentId);
      pending.fiber?.interruptUnsafe();
    };

    const cancelAllPendingRetries = () => {
      for (const environmentId of pendingRetryByEnvironment.keys()) {
        cancelPendingRetry(environmentId);
      }
    };

    const resetEnvironmentTracking = (environmentId: EnvironmentId) => {
      cancelPendingLookup(environmentId);
      cancelPendingRetry(environmentId);
      lastSentByEnvironment.delete(environmentId);
      inFlightByEnvironment.delete(environmentId);
      latestAttemptByEnvironment.delete(environmentId);
      reassertEpochByEnvironment.delete(environmentId);
      lastObservedGenerationByEnvironment.delete(environmentId);
    };

    const pruneDisabledEnvironments = (enabledIds: ReadonlySet<EnvironmentId>) => {
      const trackedIds = new Set<EnvironmentId>([
        ...lastSentByEnvironment.keys(),
        ...inFlightByEnvironment.keys(),
        ...latestAttemptByEnvironment.keys(),
        ...reassertEpochByEnvironment.keys(),
        ...lastObservedGenerationByEnvironment.keys(),
        ...lookupInFlightByEnvironment.keys(),
        ...pendingRetryByEnvironment.keys(),
      ]);
      for (const environmentId of trackedIds) {
        if (!enabledIds.has(environmentId)) {
          resetEnvironmentTracking(environmentId);
        }
      }
    };

    const readConnectionState = (environmentId: EnvironmentId) =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.timeout(`${STATE_LOOKUP_TIMEOUT_MS} millis`),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;
    const handleOnline = () => {
      for (const environmentId of lookupInFlightByEnvironment.keys()) {
        cancelPendingLookup(environmentId);
      }
      cancelAllPendingRetries();
      lastSentByEnvironment.clear();
      inFlightByEnvironment.clear();
      requestReport();
    };
    const handleVisibilityChange = () => {
      if (!isPageInView(window)) {
        cancelAllPendingRetries();
      }
      requestReport();
    };
    let lastInteractionAtMs = clock.currentTimeMillisUnsafe();
    const recordInteraction = () => {
      const observedAtMs = clock.currentTimeMillisUnsafe();
      const wasRecent = wasRecentlyInteracted(lastInteractionAtMs, observedAtMs);
      lastInteractionAtMs = observedAtMs;
      if (!wasRecent) {
        requestReport();
      }
    };
    const listenForInput = (view: Window) => {
      view.addEventListener("pointermove", recordInteraction);
      view.addEventListener("keydown", recordInteraction);
      view.addEventListener("wheel", recordInteraction, { passive: true });
      view.addEventListener("touchstart", recordInteraction, { passive: true });
    };

    const syncStateWatchers = Effect.fn("BackgroundActivityReporter.syncStateWatchers")(function* (
      entries: ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>,
    ) {
      const enabledIds = new Set(
        [...entries.entries()]
          .filter(([, entry]) => entry.enabled)
          .map(([environmentId]) => environmentId),
      );
      pruneDisabledEnvironments(enabledIds);
      for (const [environmentId, fiber] of stateWatchers) {
        if (!enabledIds.has(environmentId)) {
          stateWatchers.delete(environmentId);
          resetEnvironmentTracking(environmentId);
          yield* Fiber.interrupt(fiber);
        }
      }
      if (typeof registry.stateChanges !== "function") return;
      for (const environmentId of enabledIds) {
        if (stateWatchers.has(environmentId)) continue;
        const fiber = yield* registry.stateChanges(environmentId).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (state.phase === "connected") {
                const previousGeneration =
                  lastObservedGenerationByEnvironment.get(environmentId) ??
                  lastSentByEnvironment.get(environmentId)?.generation ??
                  latestAttemptByEnvironment.get(environmentId)?.generation;
                lastObservedGenerationByEnvironment.set(environmentId, state.generation);
                if (previousGeneration !== undefined && previousGeneration !== state.generation) {
                  cancelPendingLookup(environmentId);
                }
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
                  cancelPendingRetry(environmentId);
                  lastSentByEnvironment.delete(environmentId);
                  requestReport();
                }
              } else {
                resetEnvironmentTracking(environmentId);
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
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

<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
export const observeBackgroundActivitySubscription = activity.observeSubscription;
export const retainedBackgroundScopes = activity.retainedScopes;
export const layerObserver = activity.layerObserver;
export const layer = activity.layerReporter;
=======
    const report = Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      const enabledEntries = [...entries.entries()].filter(([, entry]) => entry.enabled);
      const enabledIds = new Set(enabledEntries.map(([environmentId]) => environmentId));
      pruneDisabledEnvironments(enabledIds);
      if (enabledEntries.length === 0) return;
      for (const [environmentId, entry] of enabledEntries) {
        yield* forkEnvironmentReport(environmentId, entry);
      }
    }).pipe(Effect.withSpan("web.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        retainedScopeListeners.add(requestReport);
        stopWatchingView = subscribePageInView(handleVisibilityChange, window);
        window.addEventListener("focus", requestReport);
        window.addEventListener("blur", requestReport);
        window.addEventListener("online", handleOnline);
        listenForInput(window);
        // A thread pop-out is its own window, and its listeners end with it.
        stopWatchingPopouts = useThreadPopoutStore.subscribe(({ popouts }, previous) => {
          for (const popout of popouts) {
            if (!previous.popouts.includes(popout)) listenForInput(popout.window);
          }
        });
      }),
      () =>
        Effect.sync(() => {
          disposed = true;
          cancelAllPendingRetries();
          for (const environmentId of lookupInFlightByEnvironment.keys()) {
            cancelPendingLookup(environmentId);
          }
          retainedScopeListeners.delete(requestReport);
          stopWatchingView();
          stopWatchingPopouts();
          window.removeEventListener("focus", requestReport);
          window.removeEventListener("blur", requestReport);
          window.removeEventListener("online", handleOnline);
          window.removeEventListener("pointermove", recordInteraction);
          window.removeEventListener("keydown", recordInteraction);
          window.removeEventListener("wheel", recordInteraction);
          window.removeEventListener("touchstart", recordInteraction);
        }),
    );

    yield* syncStateWatchers(yield* SubscriptionRef.get(registry.entries));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        syncStateWatchers(entries).pipe(Effect.andThen(Effect.sync(requestReport))),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(requestReport).pipe(
      Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)),
      Effect.forkScoped,
    );
  }),
);
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
