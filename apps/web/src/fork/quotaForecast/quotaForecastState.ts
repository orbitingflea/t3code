import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";

const queries = createQuotaForecastQueries(
  connectionAtomRuntime,
  environmentPresentations.presentationsWithProvidersAtom,
);

export const quotaForecastHistoryAtom = queries.historyAtom;
export const quotaForecastBudgetsAtom = queries.environmentBudgetsAtom;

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

export function useRefreshQuotaForecastHistory() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const triggerRefresh = useAtomSet(queries.refreshHistoryAtom);
  return (environmentId: EnvironmentId | null) => triggerRefresh({ presentations, environmentId });
}

export function useQuotaGlobalResets(environmentId: EnvironmentId | null, enabled: boolean) {
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const active = enabled && environmentId !== null && canReadDiagnostics;
  const triggerRefresh = useAtomSet(queries.refreshGlobalResetsAtom);
  const query = useEnvironmentQuery(active ? queries.globalResetsAtom(environmentId) : null);
  return {
    predictions: active ? (query.data?.predictions ?? []) : [],
    refreshGlobalResets: () => {
      if (active) triggerRefresh(environmentId);
    },
  };
}
