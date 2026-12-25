import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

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
  return useEnvironmentQuery(
    environmentId === null ? null : quotaForecastHistoryAtom({ environmentId, input }),
  );
}

export function useQuotaForecastBudgets() {
  const registry = useContext(RegistryContext);
  return {
    budgets: useAtomValue(queries.budgetsAtom),
    refreshBudgets: () => queries.refreshBudgets(registry),
  };
}
