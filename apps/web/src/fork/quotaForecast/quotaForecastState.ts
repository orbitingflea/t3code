import { request } from "@t3tools/client-runtime/rpc";
import {
  persistQuery,
  type QueryPersistence,
} from "@t3tools/client-runtime/state/query-persistence";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  GetQuotaForecastHistoryResult,
  QUOTA_FORECAST_WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";

const QUOTA_FORECAST_HISTORY_STALE_TIME_MS = 60_000;
const QUOTA_FORECAST_HISTORY_IDLE_TTL_MS = 30 * 60_000;
const QUOTA_FORECAST_HISTORY_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_FORECAST_HISTORY_PERSIST_MAX_AGE_SECONDS = 30 * 60;
const QUOTA_FORECAST_HISTORY_LIMIT = 2_000;

interface QuotaForecastHistoryQueryKey {
  readonly lookbackSeconds: number;
  readonly stepSeconds: number;
}

const baseQuotaForecastHistoryPersistence = persistQuery(GetQuotaForecastHistoryResult);

const quotaForecastHistoryPersistence: QueryPersistence<GetQuotaForecastHistoryResult> = {
  load: Effect.fn("quotaForecastHistoryPersistence.load")(function* (environmentId, key) {
    const stored = yield* baseQuotaForecastHistoryPersistence.load(environmentId, key);
    if (Option.isNone(stored)) return Option.none();
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
    const ageSeconds = nowSeconds - stored.value.now;
    if (
      !Number.isFinite(ageSeconds) ||
      Math.abs(ageSeconds) > QUOTA_FORECAST_HISTORY_PERSIST_MAX_AGE_SECONDS
    ) {
      return Option.none();
    }
    return stored;
  }),
  save: (environmentId, key, value) =>
    value.sources.some((source) => source.error !== undefined) ||
    !value.sources.some((source) => source.points.length > 0)
      ? Effect.void
      : baseQuotaForecastHistoryPersistence.save(environmentId, key, value),
};

export const quotaForecastHistoryAtom = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:quota-forecast:history",
  persistence: quotaForecastHistoryPersistence,
  staleTimeMs: QUOTA_FORECAST_HISTORY_STALE_TIME_MS,
  idleTtlMs: QUOTA_FORECAST_HISTORY_IDLE_TTL_MS,
  refreshIntervalMs: QUOTA_FORECAST_HISTORY_REFRESH_INTERVAL_MS,
  execute: Effect.fn("quotaForecastHistory.execute")(function* (
    input: QuotaForecastHistoryQueryKey,
  ) {
    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return yield* request(QUOTA_FORECAST_WS_METHODS.getHistory, {
      since: nowSeconds - input.lookbackSeconds,
      until: nowSeconds + 60,
      stepSeconds: input.stepSeconds,
      limit: QUOTA_FORECAST_HISTORY_LIMIT,
    });
  }),
});

export interface QuotaForecastHistoryQueryState {
  readonly data: GetQuotaForecastHistoryResult | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refetch: () => void;
}

export function useQuotaForecastHistory(
  environmentId: EnvironmentId | null,
  input: QuotaForecastHistoryQueryKey,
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
