import { useAtomValue } from "@effect/atom-react";
import {
  createQuotaForecastQueries,
  type QuotaForecastBudgets,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  connectedServerEnvironments,
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  QuotaForecastPreferences,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaGlobalResetsResult,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { selectPresentations } from "../../features/usage/UsageLimits.tsx";
import { t3Platform } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/server.ts";

const PREFERENCES_FILE = "quota-forecast.json";
const PreferencesJson = Schema.fromJsonString(QuotaForecastPreferences);
const decodePreferences = Schema.decodeUnknownOption(PreferencesJson);
const encodePreferences = Schema.encodeSync(PreferencesJson);

function readPreferences(): QuotaForecastPreferences {
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(PREFERENCES_FILE);
  } catch {
    raw = undefined;
  }
  return Option.getOrElse(decodePreferences(raw), () => DEFAULT_QUOTA_FORECAST_PREFERENCES);
}

export const quotaForecastPreferencesAtom = Atom.writable(
  readPreferences,
  (ctx, next: QuotaForecastPreferences) => ctx.setSelf(next),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:quota-forecast:preferences"));

let writes: Promise<void> = Promise.resolve();

export function saveQuotaForecastPreferences(patch: Partial<QuotaForecastPreferences>): void {
  const next = { ...appAtomRegistry.get(quotaForecastPreferencesAtom), ...patch };
  appAtomRegistry.set(quotaForecastPreferencesAtom, next);
  writes = writes
    .then(() => t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(next)))
    .catch(() => undefined);
}

const queries = createQuotaForecastQueries(
  connectionAtomRuntime,
  environmentPresentations.presentationsWithProvidersAtom,
);

const NO_GLOBAL_RESETS_ATOM = Atom.make(AsyncResult.initial<GetQuotaGlobalResetsResult, never>());
const EMPTY_BUDGETS_ATOM = Atom.make<QuotaForecastBudgets>({
  envIds: [],
  budgets: [],
  loading: false,
});
const EMPTY_ENV_IDS: ReadonlySet<EnvironmentId> = new Set();
const EMPTY_ENV_IDS_ATOM = Atom.make(EMPTY_ENV_IDS);

const authorizedDiagnosticsEnvAtom = Atom.family((envKey: string) =>
  Atom.make((get): EnvironmentId | null => {
    if (envKey === "") return null;
    for (const id of envKey.split("\0") as EnvironmentId[]) {
      if (sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthDiagnosticsReadScope)) {
        return id;
      }
    }
    return null;
  }).pipe(Atom.withLabel(`nitro:quota-forecast:authorized-env:${envKey}`)),
);

const authorizedBudgetEnvIdsAtom = Atom.family((selectionKey: string | null) => {
  const selected =
    selectionKey === null
      ? null
      : new Set(JSON.parse(selectionKey) as ReadonlyArray<EnvironmentId>);
  return Atom.make((get): ReadonlySet<EnvironmentId> => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const allowed = new Set<EnvironmentId>();
    for (const id of selected ?? presentations.keys()) {
      if (sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthDiagnosticsReadScope)) {
        allowed.add(id);
      }
    }
    return allowed;
  }).pipe(Atom.withLabel(`nitro:quota-forecast:authorized-budget-envs:${selectionKey ?? "all"}`));
});

export function useQuotaForecastHistories(
  environmentIds: ReadonlyArray<EnvironmentId>,
  input: QuotaForecastHistoryQueryKey,
  fallbackEnvironmentIds: ReadonlyArray<EnvironmentId> = [],
  driver?: string,
) {
  return useAtomValue(queries.historiesAtom(environmentIds, input, fallbackEnvironmentIds, driver));
}

export function useQuotaForecastBudgets(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  enabled: boolean,
): QuotaForecastBudgets {
  const selectionKey =
    selectedEnvironmentIds === null ? null : JSON.stringify([...selectedEnvironmentIds].sort());
  const authorizedEnvIds = useAtomValue(
    enabled ? authorizedBudgetEnvIdsAtom(selectionKey) : EMPTY_ENV_IDS_ATOM,
  );
  return useAtomValue(
    enabled && authorizedEnvIds.size > 0
      ? queries.budgetsAtomFor(authorizedEnvIds)
      : EMPTY_BUDGETS_ATOM,
  );
}

export function useQuotaGlobalResets(
  environmentIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
): ReadonlyArray<QuotaGlobalResetPrediction> {
  const envKey = enabled ? environmentIds.join("\0") : "";
  const authorizedEnvId = useAtomValue(authorizedDiagnosticsEnvAtom(envKey));
  const result = useAtomValue(
    authorizedEnvId === null ? NO_GLOBAL_RESETS_ATOM : queries.globalResetsAtom(authorizedEnvId),
  );
  if (authorizedEnvId === null) return [];
  return AsyncResult.getOrElse(result, () => null)?.predictions ?? [];
}

export function refreshQuotaForecast(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
): void {
  const presentations = appAtomRegistry.get(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const selected = selectPresentations(presentations, selectedEnvironmentIds);
  const authorizedBudgetEnvIds = new Set<EnvironmentId>();
  for (const [environmentId, presentation] of selected) {
    const hasPool =
      (presentation.serverConfig?.usageLimitSources?.some((s) => s.kind === "pool") ?? false) ||
      Object.values(presentation.serverConfig?.settings?.usageLimitSources ?? {}).some(
        (s) => s.enabled && s.kind === "pool",
      );
    if (hasPool && presentation.connection.phase === "connected") {
      appAtomRegistry.set(queries.refreshHistoryAtom, { presentations, environmentId });
    }
    if (readEnvironmentScope(environmentId, AuthDiagnosticsReadScope)) {
      authorizedBudgetEnvIds.add(environmentId);
    }
  }
  if (authorizedBudgetEnvIds.size > 0) {
    appAtomRegistry.set(queries.refreshBudgetsAtom, authorizedBudgetEnvIds);
  }
  const hasGlobalResetProvider = collectLimitAccounts(selected).some(
    (account) => account.driver === "claudeAgent" || account.driver === "codex",
  );
  if (
    hasGlobalResetProvider &&
    appAtomRegistry.get(quotaForecastPreferencesAtom).globalResetsEnabled
  ) {
    const authorizedEnvId = connectedServerEnvironments(selected).find((id) =>
      readEnvironmentScope(id, AuthDiagnosticsReadScope),
    );
    if (authorizedEnvId !== undefined) {
      appAtomRegistry.set(queries.refreshGlobalResetsAtom, authorizedEnvId);
    }
  }
}
