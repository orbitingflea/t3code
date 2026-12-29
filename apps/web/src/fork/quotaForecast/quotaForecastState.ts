import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import { AuthDiagnosticsReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSessionStatesAtom } from "../../state/session";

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
      const session = state ? AsyncResult.getOrElse(state, () => null) : null;
      if (session !== null && sessionGrantsScope(session, AuthDiagnosticsReadScope)) {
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
