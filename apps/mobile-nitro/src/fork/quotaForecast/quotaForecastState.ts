import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  createQuotaForecastQueries,
  type QuotaForecastHistoryQueryKey,
} from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  connectedServerEnvironment,
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  poolEnvironment,
  QuotaForecastPreferences,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
} from "@t3tools/contracts/fork/quotaForecast";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";

const PREFERENCES_FILE = "quota-forecast.json";
const PreferencesJson = Schema.fromJsonString(QuotaForecastPreferences);
const decodePreferences = Schema.decodeUnknownOption(PreferencesJson);
const encodePreferences = Schema.encodeSync(PreferencesJson);

export const DEFAULT_SEVEN_DAY_HISTORY_INPUT: QuotaForecastHistoryQueryKey = {
  lookbackSeconds: 2 * 24 * 3_600,
  stepSeconds: 1_800,
};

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

export const NO_HISTORY_ATOM = Atom.make(
  AsyncResult.initial<GetQuotaForecastHistoryResult, never>(),
);
export const NO_GLOBAL_RESETS_ATOM = Atom.make(
  AsyncResult.initial<GetQuotaGlobalResetsResult, never>(),
);

export function historyAtomFor(
  presentations: Atom.Type<typeof environmentPresentations.presentationsWithProvidersAtom>,
  environmentId: EnvironmentId | null,
  input: QuotaForecastHistoryQueryKey,
) {
  return environmentId === null
    ? NO_HISTORY_ATOM
    : queries.historyAtom(presentations, environmentId, input);
}

export function budgetsAtomFor(selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null) {
  return queries.budgetsAtomFor(selectedEnvironmentIds);
}

export function globalResetsAtomFor(environmentId: EnvironmentId | null, enabled: boolean) {
  return enabled && environmentId !== null
    ? queries.globalResetsAtom(environmentId)
    : NO_GLOBAL_RESETS_ATOM;
}

export function extractHistoryState(
  result: AsyncResult.AsyncResult<GetQuotaForecastHistoryResult, unknown>,
) {
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error:
      result._tag === "Failure"
        ? (errorDisplayMessage(Cause.squash(result.cause)) ?? "The environment request failed.")
        : null,
  };
}

export function refreshQuotaForecast(
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
): void {
  const allPresentations = appAtomRegistry.get(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const selected =
    selectedEnvironmentIds === null
      ? allPresentations
      : new Map([...allPresentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const poolEnvId = poolEnvironment(selected);
  if (poolEnvId !== null) {
    appAtomRegistry.refresh(
      queries.historyAtom(selected, poolEnvId, DEFAULT_SEVEN_DAY_HISTORY_INPUT),
    );
  }
  appAtomRegistry.set(queries.refreshBudgetsAtom, selectedEnvironmentIds);
  const preferences = appAtomRegistry.get(quotaForecastPreferencesAtom);
  if (preferences.globalResetsEnabled) {
    const resetsEnvId = connectedServerEnvironment(selected);
    queries.refreshGlobalResets(appAtomRegistry, resetsEnvId);
  }
}
