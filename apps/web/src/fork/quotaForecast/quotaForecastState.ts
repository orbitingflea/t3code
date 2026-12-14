import { request } from "@t3tools/client-runtime/rpc";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type GetQuotaForecastHistoryInput,
  type GetQuotaForecastHistoryResult,
  QUOTA_FORECAST_WS_METHODS,
} from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";

const quotaForecastHistoryAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:quota-forecast:history",
  tag: QUOTA_FORECAST_WS_METHODS.getHistory,
  staleTimeMs: 30_000,
  idleTtlMs: 60_000,
  execute: (input: GetQuotaForecastHistoryInput) =>
    request(QUOTA_FORECAST_WS_METHODS.getHistory, input),
});

export interface QuotaForecastHistoryQueryState {
  readonly data: GetQuotaForecastHistoryResult | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refetch: () => void;
}

export function useQuotaForecastHistory(
  environmentId: EnvironmentId | null,
  input: GetQuotaForecastHistoryInput,
): QuotaForecastHistoryQueryState {
  const query = useEnvironmentQuery(
    environmentId === null ? null : quotaForecastHistoryAtom({ environmentId, input }),
  );
  return {
    data: query.data,
    loading: query.isPending && query.data === null,
    error: query.error,
    refetch: query.refresh,
  };
}
