import { QuotaForecastProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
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

export function readQuotaForecastPreferences(): QuotaForecastPreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, QuotaForecastPreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Forecast preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveQuotaForecastPreferences(preferences: QuotaForecastPreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, QuotaForecastPreferencesSchema);
  } catch (error) {
    console.error("Could not save Forecast preferences.", error);
  }
}
