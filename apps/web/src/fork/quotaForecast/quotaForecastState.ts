import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryEntry,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { environmentPresentations } from "../../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { environmentSessionStatesAtom, sessionHasScope } from "../../state/session";

const queries = createQuotaForecastQueries(
  connectionAtomRuntime,
  environmentPresentations.presentationsWithProvidersAtom,
);

export const quotaForecastHistoryAtom = queries.historyAtom;
export const quotaForecastBudgetsAtom = queries.environmentBudgetsAtom;
export const quotaGlobalResetsAtom = queries.globalResetsAtom;

export function useQuotaForecastHistories(
  environmentIds: ReadonlyArray<EnvironmentId>,
  input: QuotaForecastHistoryQueryKey,
  fallbackEnvironmentIds: ReadonlyArray<EnvironmentId> = [],
  driver?: string,
  coverageEnvironmentIds?: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<QuotaForecastHistoryEntry> {
  const messages = useMessages();
  const entries = useAtomValue(
    queries.historyResultsAtom(
      environmentIds,
      input,
      fallbackEnvironmentIds,
      driver,
      coverageEnvironmentIds,
    ),
  );
  return entries.map(({ environmentId, result }) => ({
    environmentId,
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, messages) : null,
  }));
}

export function useQuotaForecastBudgets(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const candidateIds =
    selectedEnvironmentIds === null ? [...presentations.keys()] : [...selectedEnvironmentIds];
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIdsKey(candidateIds)));
  const authorizedEnvIds = new Set<EnvironmentId>();
  for (let index = 0; index < candidateIds.length; index += 1) {
    const state = sessionStates[index];
    if (state && sessionHasScope(state, AuthDiagnosticsReadScope)) {
      authorizedEnvIds.add(candidateIds[index]!);
    }
  }
  const triggerRefresh = useAtomSet(queries.refreshBudgetsAtom);
  return {
    budgets: useAtomValue(queries.budgetsAtomFor(authorizedEnvIds)),
    refreshBudgets: () => triggerRefresh(authorizedEnvIds),
  };
}

export function useRefreshQuotaForecastHistory(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
) {
  const triggerRefresh = useAtomSet(queries.refreshHistoryAtom);
  return (environmentId: EnvironmentId | null) => triggerRefresh({ presentations, environmentId });
}

export function useQuotaGlobalResets(
  environmentIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(enabled ? environmentIdsKey(environmentIds) : ""),
  );
  let authorizedEnvId: EnvironmentId | null = null;
  if (enabled) {
    for (let index = 0; index < environmentIds.length; index += 1) {
      const state = sessionStates[index];
      if (state && sessionHasScope(state, AuthDiagnosticsReadScope)) {
        authorizedEnvId = environmentIds[index]!;
        break;
      }
    }
  }
  const triggerRefresh = useAtomSet(queries.refreshGlobalResetsAtom);
  const query = useEnvironmentQuery(
    authorizedEnvId === null ? null : queries.globalResetsAtom(authorizedEnvId),
  );
  return {
    predictions: authorizedEnvId === null ? [] : (query.data?.predictions ?? []),
    refreshGlobalResets: () => {
      if (authorizedEnvId !== null) triggerRefresh(authorizedEnvId);
    },
  };
}

interface UsageLimitProviderFocusState {
  readonly scrollTarget: QuotaForecastProvider | null;
  readonly expandTarget: QuotaForecastProvider | null;
  readonly expandOwnerVisitId: number | null;
  readonly highlightTarget: QuotaForecastProvider | null;
}

let focusState: UsageLimitProviderFocusState = {
  scrollTarget: null,
  expandTarget: null,
  expandOwnerVisitId: null,
  highlightTarget: null,
};
let nextFocusVisitId = 1;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
const focusListeners = new Set<() => void>();

function notifyFocusListeners() {
  for (const listener of focusListeners) listener();
}

export function allocateUsageLimitFocusVisitId(): number {
  const id = nextFocusVisitId;
  nextFocusVisitId += 1;
  return id;
}

export function requestUsageLimitProviderFocus(
  providerId: QuotaForecastProvider,
  options?: { readonly expand?: boolean },
) {
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  focusState = {
    scrollTarget: providerId,
    expandTarget: options?.expand ? providerId : null,
    expandOwnerVisitId: null,
    highlightTarget: null,
  };
  notifyFocusListeners();
}

export function consumeUsageLimitProviderScroll(
  providerId: QuotaForecastProvider,
  visitId: number,
) {
  if (focusState.scrollTarget !== providerId) return;
  if (highlightTimer !== null) clearTimeout(highlightTimer);
  focusState = {
    scrollTarget: null,
    expandTarget: focusState.expandTarget === providerId ? providerId : null,
    expandOwnerVisitId: focusState.expandTarget === providerId ? visitId : null,
    highlightTarget: providerId,
  };
  notifyFocusListeners();
  highlightTimer = setTimeout(() => {
    highlightTimer = null;
    if (focusState.highlightTarget !== null) {
      focusState = { ...focusState, highlightTarget: null };
      notifyFocusListeners();
    }
  }, 1600);
}

export function useUsageLimitProviderFocus() {
  return useSyncExternalStore(
    (listener) => {
      focusListeners.add(listener);
      return () => {
        focusListeners.delete(listener);
      };
    },
    () => focusState,
  );
}
