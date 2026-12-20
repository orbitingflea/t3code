import { QuotaForecastProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { HORIZON_OPTIONS, SEVEN_DAY_HORIZON } from "./quotaForecastMath";

const STORAGE_KEY = "t3code:quota-forecast-preferences:v1";

const QuotaForecastPreferencesSchema = Schema.Struct({
  provider: Schema.NullOr(QuotaForecastProvider),
  horizon: Schema.Literals(HORIZON_OPTIONS.map((option) => option.label)),
  family: Schema.NullOr(Schema.String),
});

export type QuotaForecastPreferences = typeof QuotaForecastPreferencesSchema.Type;

const DEFAULT_PREFERENCES: QuotaForecastPreferences = {
  provider: null,
  horizon: SEVEN_DAY_HORIZON.label,
  family: null,
};

export function useQuotaForecastPreferences(): QuotaForecastPreferences {
  return useLocalStorage(STORAGE_KEY, DEFAULT_PREFERENCES, QuotaForecastPreferencesSchema)[0];
}

export function updateQuotaForecastPreferences(patch: Partial<QuotaForecastPreferences>): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (current) => ({ ...current, ...patch }),
    DEFAULT_PREFERENCES,
    QuotaForecastPreferencesSchema,
    { keepRejected: true },
  );
}
