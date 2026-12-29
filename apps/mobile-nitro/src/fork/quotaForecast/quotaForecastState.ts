import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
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

const NO_HISTORY_ATOM = Atom.make(AsyncResult.initial<GetQuotaForecastHistoryResult, never>());
const NO_GLOBAL_RESETS_ATOM = Atom.make(AsyncResult.initial<GetQuotaGlobalResetsResult, never>());
const EMPTY_BUDGETS_ATOM = Atom.make<QuotaForecastBudgets>({
  envIds: [],
  budgets: [],
  loading: false,
});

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

export function useQuotaForecastHistory(
  environmentId: EnvironmentId | null,
  input: QuotaForecastHistoryQueryKey,
): {
  readonly data: GetQuotaForecastHistoryResult | null;
  readonly error: string | null;
} {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const result = useAtomValue(
    environmentId === null
      ? NO_HISTORY_ATOM
      : queries.historyAtom(presentations, environmentId, input),
  );
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error:
      result._tag === "Failure"
        ? (errorDisplayMessage(Cause.squash(result.cause)) ?? "The environment request failed.")
        : null,
  };
}

export function useQuotaForecastBudgets(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  enabled: boolean,
): QuotaForecastBudgets {
  return useAtomValue(
    enabled ? queries.budgetsAtomFor(selectedEnvironmentIds) : EMPTY_BUDGETS_ATOM,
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
  for (const [environmentId, presentation] of selected) {
    const hasPool =
      (presentation.serverConfig?.usageLimitSources?.some((s) => s.kind === "pool") ?? false) ||
      Object.values(presentation.serverConfig?.settings?.usageLimitSources ?? {}).some(
        (s) => s.enabled && s.kind === "pool",
      );
    if (hasPool && presentation.connection.phase === "connected") {
      appAtomRegistry.set(queries.refreshHistoryAtom, { presentations, environmentId });
    }
  }
  appAtomRegistry.set(queries.refreshBudgetsAtom, selectedEnvironmentIds);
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
