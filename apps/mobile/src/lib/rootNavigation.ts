import {
  createNavigationContainerRef,
  type NavigationAction,
  type NavigationContainerRef,
} from "@react-navigation/native";
import { registerScreenUse, screenUseChanged } from "@t3tools/client-runtime/rpc";

import {
  newTaskFlowKey,
  newTaskFlowStateAtom,
  readNewTaskFlowState,
} from "../features/threads/new-task-flow-state";
import { appAtomRegistry } from "../state/atom-registry";
import { isAppForeground, subscribeAppState } from "./appState";
import { getComposerDraftSnapshot, newTaskComposerDraftsAtom } from "../state/use-composer-drafts";

/**
 * The app's single navigation container. Work that outlives a screen (a draft
 * route's branch checkout, notification taps, quick actions, Connect
 * onboarding) navigates through it instead of mounting hooks in the navigator.
 */
export const rootNavigationRef = createNavigationContainerRef<ReactNavigation.RootParamList>();

function firstParam(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.length > 0 ? first : undefined;
}

type ViewedRoute = {
  readonly key: string;
  readonly params?: {
    readonly environmentId?: unknown;
    readonly draft?: { readonly environmentId?: unknown; readonly draftId?: unknown };
  };
};

function readRouteEnvironmentId(route: ViewedRoute | undefined): string | undefined {
  const params = route?.params;
  const direct = firstParam(params?.environmentId);
  if (direct !== undefined) return direct;
  if (route === undefined || params?.draft === undefined) return undefined;
  const flowKey = newTaskFlowKey(route);
  const flow = flowKey === undefined ? undefined : readNewTaskFlowState(flowKey);
  if (flow?.environmentId != null) return flow.environmentId;
  const draftId = flow?.draftKey ?? firstParam(params.draft.draftId);
  const stamped = draftId === undefined ? undefined : getComposerDraftSnapshot(draftId).project;
  return stamped?.environmentId ?? firstParam(params.draft.environmentId);
}

let watchedFlowKey: string | undefined;
let stopWatchingDraft: (() => void) | undefined;
let lastViewedEnvironmentId: string | undefined;

function syncDraftEnvironmentWatch(route: ViewedRoute | undefined): void {
  const nextFlowKey = route?.params?.draft === undefined ? undefined : newTaskFlowKey(route);
  if (nextFlowKey === watchedFlowKey) return;
  stopWatchingDraft?.();
  stopWatchingDraft = undefined;
  watchedFlowKey = nextFlowKey;
  if (nextFlowKey === undefined) return;
  const notifyIfChanged = () => {
    const next = readRouteEnvironmentId(
      rootNavigationRef.getCurrentRoute() as ViewedRoute | undefined,
    );
    if (next === lastViewedEnvironmentId) return;
    lastViewedEnvironmentId = next;
    screenUseChanged();
  };
  const unsubscribeFlow = appAtomRegistry.subscribe(
    newTaskFlowStateAtom(nextFlowKey),
    notifyIfChanged,
  );
  const unsubscribeDrafts = appAtomRegistry.subscribe(newTaskComposerDraftsAtom, notifyIfChanged);
  stopWatchingDraft = () => {
    unsubscribeFlow();
    unsubscribeDrafts();
  };
}

registerScreenUse({
  viewedEnvironmentId: () => {
    const route = rootNavigationRef.getCurrentRoute() as ViewedRoute | undefined;
    syncDraftEnvironmentWatch(route);
    const environmentId = readRouteEnvironmentId(route);
    lastViewedEnvironmentId = environmentId;
    return environmentId;
  },
  isUserAway: () => !isAppForeground(),
});
subscribeAppState(screenUseChanged);

/**
 * Ref callback for the container. Android activity replacement mounts the new
 * root before the old one unmounts, so the old container must not clear the
 * ref the new one already owns.
 */
export function attachRootNavigation(
  navigation: NavigationContainerRef<ReactNavigation.RootParamList> | null,
): () => void {
  rootNavigationRef.current = navigation;
  return () => {
    if (rootNavigationRef.current === navigation) rootNavigationRef.current = null;
  };
}

const pendingUntilReady: Array<() => void> = [];

/** Runs `navigate` now if the container is ready, otherwise once it becomes ready. */
export function whenRootNavigationReady(navigate: () => void): void {
  if (rootNavigationRef.isReady()) {
    navigate();
    return;
  }
  pendingUntilReady.push(navigate);
}

/** Wired to the container's `onReady`. */
export function flushRootNavigationQueue(): void {
  for (const navigate of pendingUntilReady.splice(0)) {
    try {
      navigate();
    } catch (error) {
      console.error("[navigation] queued navigation failed", error);
    }
  }
}

/**
 * `useLinkTo` for app services that live outside the navigator: the same
 * leading-'/' guard, then the href's action dispatched at the root once ready.
 */
export function linkToRootPath(href: string, toAction: (href: string) => NavigationAction): void {
  if (!href.startsWith("/")) throw new Error(`The href must start with '/' (${href}).`);
  whenRootNavigationReady(() => {
    rootNavigationRef.dispatch({
      target: rootNavigationRef.getRootState()?.key,
      ...toAction(href),
    });
  });
}
