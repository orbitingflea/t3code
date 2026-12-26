import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createQuotaForecastQueries } from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  QuotaForecastPreferences,
  selectQuotaForecast,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { GetQuotaForecastHistoryResult } from "@t3tools/contracts/fork/quotaForecast";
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

function readPreferences(): QuotaForecastPreferences {
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(PREFERENCES_FILE);
  } catch {
    raw = undefined;
  }
  return Option.getOrElse(decodePreferences(raw), () => DEFAULT_QUOTA_FORECAST_PREFERENCES);
}

const preferencesAtom = Atom.writable(readPreferences, (ctx, next: QuotaForecastPreferences) =>
  ctx.setSelf(next),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:quota-forecast:preferences"));

let writes: Promise<void> = Promise.resolve();

export function saveQuotaForecastPreferences(patch: Partial<QuotaForecastPreferences>): void {
  const next = { ...appAtomRegistry.get(preferencesAtom), ...patch };
  appAtomRegistry.set(preferencesAtom, next);
  writes = writes
    .then(() => t3Platform().writeCacheFile(PREFERENCES_FILE, encodePreferences(next)))
    .catch(() => undefined);
}

const queries = createQuotaForecastQueries(
  connectionAtomRuntime,
  environmentPresentations.presentationsWithProvidersAtom,
);

const NO_HISTORY_ATOM = Atom.make(AsyncResult.initial<GetQuotaForecastHistoryResult, never>());

const selectionAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
  const preferences = get(preferencesAtom);
  const selection = selectQuotaForecast(presentations, preferences, get(queries.budgetsAtom));
  const { environmentId, historyInput } = selection;
  return {
    presentations,
    preferences,
    selection,
    historyAtom:
      environmentId === null
        ? null
        : queries.historyAtom(presentations, environmentId, historyInput),
  };
}).pipe(Atom.withLabel("nitro:quota-forecast:selection"));

/** The saved choices, what they select, and that selection's recorded history. */
export const quotaForecastAtom = Atom.make((get) => {
  const { historyAtom, ...selected } = get(selectionAtom);
  const result = get(historyAtom ?? NO_HISTORY_ATOM);
  return {
    ...selected,
    history: AsyncResult.getOrElse(result, () => null),
    historyError:
      result._tag === "Failure"
        ? (errorDisplayMessage(Cause.squash(result.cause)) ?? "The environment request failed.")
        : null,
  };
}).pipe(Atom.withLabel("nitro:quota-forecast"));

export function refreshQuotaForecast(): void {
  const { historyAtom } = appAtomRegistry.get(selectionAtom);
  if (historyAtom !== null) appAtomRegistry.refresh(historyAtom);
  queries.refreshBudgets(appAtomRegistry);
}
