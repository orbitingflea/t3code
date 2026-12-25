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
import type * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../../connection/registry.ts";
import { request } from "../../rpc/client.ts";
import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { persistQuery, type QueryPersistence } from "../../state/queryPersistence.ts";
import { createEnvironmentQueryAtomFamily } from "../../state/runtime.ts";

const HISTORY_STALE_TIME_MS = 60_000;
const BUDGETS_STALE_TIME_MS = 5 * 60_000;
const IDLE_TTL_MS = 30 * 60_000;
const REFRESH_INTERVAL_MS = 5 * 60_000;
const PERSIST_MAX_AGE_SECONDS = 30 * 60;
const HISTORY_LIMIT = 2_000;

export interface QuotaForecastHistoryQueryKey {
  readonly lookbackSeconds: number;
  readonly stepSeconds: number;
}

export interface QuotaForecastBudgets {
  /** The connected environments; a disconnected one still contributes the budgets it last sent. */
  readonly envIds: ReadonlyArray<EnvironmentId>;
  readonly budgets: ReadonlyArray<QuotaForecastBudgetSnapshot>;
  readonly loading: boolean;
}

function persistRecent<A extends { readonly now: number }, I>(
  schema: Schema.Codec<A, I>,
  isComplete: (value: A) => boolean,
): QueryPersistence<A> {
  const base = persistQuery(schema);
  return {
    load: Effect.fn("quotaForecastPersistence.load")(function* (environmentId, key) {
      const stored = yield* base.load(environmentId, key);
      const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
      return Option.filter(
        stored,
        (value) => Math.abs(nowSeconds - value.now) <= PERSIST_MAX_AGE_SECONDS,
      );
    }),
    save: (environmentId, key, value) =>
      isComplete(value) ? base.save(environmentId, key, value) : Effect.void,
  };
}

export function createQuotaForecastQueries<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>,
) {
  const forcedBudgetRefreshEnvs = new Set<EnvironmentId>();

  const historyAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:quota-forecast:history",
    persistence: persistRecent(
      GetQuotaForecastHistoryResult,
      (value) =>
        value.sources.every((source) => source.error === undefined) &&
        value.sources.some((source) => source.points.length > 0),
    ),
    staleTimeMs: HISTORY_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastHistory.execute")(function* (
      input: QuotaForecastHistoryQueryKey,
    ) {
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      return yield* request(QUOTA_FORECAST_WS_METHODS.getHistory, {
        since: nowSeconds - input.lookbackSeconds,
        until: nowSeconds + 60,
        stepSeconds: input.stepSeconds,
        limit: HISTORY_LIMIT,
      });
    }),
  });

  const environmentBudgetsAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:quota-forecast:budgets",
    persistence: persistRecent(GetQuotaForecastBudgetsResult, (value) =>
      value.budgets.every((budget) => budget.error === undefined),
    ),
    staleTimeMs: BUDGETS_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastBudgets.execute")(function* (environmentId: EnvironmentId) {
      const force = forcedBudgetRefreshEnvs.delete(environmentId);
      return yield* request(QUOTA_FORECAST_WS_METHODS.getBudgets, force ? { force: true } : {});
    }),
  });

  const budgetsAtom = Atom.make((get): QuotaForecastBudgets => {
    const envIds: EnvironmentId[] = [];
    const disconnected: EnvironmentId[] = [];
    for (const [environmentId, presentation] of get(presentationsAtom)) {
      if (presentation.serverConfig === null) continue;
      (presentation.connection.phase === "connected" ? envIds : disconnected).push(environmentId);
    }
    const budgets = new Map<string, QuotaForecastBudgetSnapshot>();
    let loading = false;
    for (const environmentId of [...envIds, ...disconnected]) {
      const result = get(environmentBudgetsAtom({ environmentId, input: environmentId }));
      const data = AsyncResult.getOrElse(result, () => null);
      if (data === null) {
        loading ||= envIds.includes(environmentId) && result.waiting && result._tag !== "Failure";
        continue;
      }
      for (const budget of data.budgets) {
        if (!budgets.has(budget.id)) budgets.set(budget.id, budget);
      }
    }
    return { envIds, budgets: [...budgets.values()], loading };
  }).pipe(Atom.withLabel("quota-forecast:all-budgets"));

  const refreshBudgets = (registry: AtomRegistry.AtomRegistry) => {
    for (const environmentId of registry.get(budgetsAtom).envIds) {
      forcedBudgetRefreshEnvs.add(environmentId);
      registry.refresh(environmentBudgetsAtom({ environmentId, input: environmentId }));
    }
  };

  return { historyAtom, environmentBudgetsAtom, budgetsAtom, refreshBudgets };
}
