import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

const queries = createQuotaForecastQueries(
  connectionAtomRuntime,
  environmentPresentations.presentationsWithProvidersAtom,
);

export const quotaForecastHistoryAtom = queries.historyAtom;
export const quotaForecastBudgetsAtom = queries.environmentBudgetsAtom;
export const quotaGlobalResetsAtom = queries.globalResetsAtom;

const pendingFocusProviderAtom = Atom.make<QuotaForecastProvider | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("quota-forecast:pending-focus-provider"),
);

export function requestUsageLimitProviderFocus(provider: QuotaForecastProvider): void {
  appAtomRegistry.set(pendingFocusProviderAtom, provider);
}

export function clearUsageLimitProviderFocus(): void {
  appAtomRegistry.set(pendingFocusProviderAtom, null);
}

export function usePendingUsageLimitProviderFocus(): QuotaForecastProvider | null {
  return useAtomValue(pendingFocusProviderAtom);
}

export function useQuotaForecastHistory(
  environmentId: EnvironmentId | null,
  input: QuotaForecastHistoryQueryKey,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  return useEnvironmentQuery(
    environmentId === null ? null : quotaForecastHistoryAtom(presentations, environmentId, input),
  );
}

export function useQuotaForecastBudgets(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
) {
  const triggerRefresh = useAtomSet(queries.refreshBudgetsAtom);
  return {
    budgets: useAtomValue(queries.budgetsAtomFor(selectedEnvironmentIds)),
    refreshBudgets: () => triggerRefresh(selectedEnvironmentIds),
  };
}

export function useQuotaGlobalResets(environmentId: EnvironmentId | null, enabled: boolean) {
  const triggerRefresh = useAtomSet(queries.refreshGlobalResetsAtom);
  const query = useEnvironmentQuery(
    enabled && environmentId !== null ? quotaGlobalResetsAtom(environmentId) : null,
  );
  return {
    predictions: enabled ? (query.data?.predictions ?? []) : [],
    refreshGlobalResets: () => {
      if (enabled && environmentId !== null) triggerRefresh(environmentId);
    },
  };
}
