import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { request } from "@t3tools/client-runtime/rpc";
import {
  persistQuery,
  type QueryPersistence,
} from "@t3tools/client-runtime/state/query-persistence";
import { createEnvironmentQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
  QUOTA_FORECAST_WS_METHODS,
  type QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";

const QUOTA_FORECAST_HISTORY_STALE_TIME_MS = 60_000;
const QUOTA_FORECAST_HISTORY_IDLE_TTL_MS = 30 * 60_000;
const QUOTA_FORECAST_HISTORY_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_FORECAST_HISTORY_PERSIST_MAX_AGE_SECONDS = 30 * 60;
const QUOTA_FORECAST_HISTORY_LIMIT = 2_000;
const QUOTA_FORECAST_BUDGETS_STALE_TIME_MS = 5 * 60_000;
const QUOTA_FORECAST_BUDGETS_IDLE_TTL_MS = 30 * 60_000;
const QUOTA_FORECAST_BUDGETS_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_FORECAST_BUDGETS_PERSIST_MAX_AGE_SECONDS = 30 * 60;

const forcedBudgetRefreshEnvs = new Set<EnvironmentId>();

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

const baseQuotaForecastBudgetsPersistence = persistQuery(GetQuotaForecastBudgetsResult);

const quotaForecastBudgetsPersistence: QueryPersistence<GetQuotaForecastBudgetsResult> = {
  load: Effect.fn("quotaForecastBudgetsPersistence.load")(function* (environmentId, key) {
    const stored = yield* baseQuotaForecastBudgetsPersistence.load(environmentId, key);
    if (Option.isNone(stored)) return Option.none();
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
    const ageSeconds = nowSeconds - stored.value.now;
    if (
      !Number.isFinite(ageSeconds) ||
      Math.abs(ageSeconds) > QUOTA_FORECAST_BUDGETS_PERSIST_MAX_AGE_SECONDS
    ) {
      return Option.none();
    }
    return stored;
  }),
  save: (environmentId, key, value) =>
    value.budgets.some((budget) => budget.error !== undefined)
      ? Effect.void
      : baseQuotaForecastBudgetsPersistence.save(environmentId, key, value),
};

export const quotaForecastBudgetsAtom = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:quota-forecast:budgets",
  persistence: quotaForecastBudgetsPersistence,
  staleTimeMs: QUOTA_FORECAST_BUDGETS_STALE_TIME_MS,
  idleTtlMs: QUOTA_FORECAST_BUDGETS_IDLE_TTL_MS,
  refreshIntervalMs: QUOTA_FORECAST_BUDGETS_REFRESH_INTERVAL_MS,
  execute: Effect.fn("quotaForecastBudgets.execute")(function* (environmentId: EnvironmentId) {
    const force = forcedBudgetRefreshEnvs.delete(environmentId);
    return yield* request(QUOTA_FORECAST_WS_METHODS.getBudgets, force ? { force: true } : {});
  }),
});

const allQuotaForecastBudgetsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
  const connectedEnvIds: EnvironmentId[] = [];
  for (const [envId, presentation] of presentations) {
    if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
      connectedEnvIds.push(envId);
    }
  }

  let loading = false;
  const seen = new Set<string>();
  const budgets: QuotaForecastBudgetSnapshot[] = [];
  for (const envId of connectedEnvIds) {
    const result = get(quotaForecastBudgetsAtom({ environmentId: envId, input: envId }));
    const data = AsyncResult.getOrElse(result, () => null);
    if (data !== null) {
      for (const budget of data.budgets) {
        if (seen.has(budget.id)) continue;
        seen.add(budget.id);
        budgets.push(budget);
      }
    } else if (result.waiting && result._tag !== "Failure") {
      loading = true;
    }
  }
  return { envIds: connectedEnvIds, budgets, loading };
}).pipe(Atom.withLabel("web-quota-forecast:all-budgets"));

export interface QuotaForecastBudgetsQueryState {
  readonly budgets: ReadonlyArray<QuotaForecastBudgetSnapshot>;
  readonly loading: boolean;
  readonly refetch: () => void;
}

export function useQuotaForecastBudgets(): QuotaForecastBudgetsQueryState {
  const registry = useContext(RegistryContext);
  const snapshot = useAtomValue(allQuotaForecastBudgetsAtom);
  return {
    budgets: snapshot.budgets,
    loading: snapshot.loading,
    refetch: () => {
      for (const environmentId of snapshot.envIds) {
        forcedBudgetRefreshEnvs.add(environmentId);
        registry.refresh(quotaForecastBudgetsAtom({ environmentId, input: environmentId }));
      }
    },
  };
}
