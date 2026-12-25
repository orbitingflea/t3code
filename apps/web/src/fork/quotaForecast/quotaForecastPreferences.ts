import {
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  QuotaForecastPreferences,
} from "@t3tools/client-runtime/fork/quota-forecast-view";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:quota-forecast-preferences:v1";

export function useQuotaForecastPreferences(): QuotaForecastPreferences {
  return useLocalStorage(
    STORAGE_KEY,
    DEFAULT_QUOTA_FORECAST_PREFERENCES,
    QuotaForecastPreferences,
  )[0];
}

export function updateQuotaForecastPreferences(patch: Partial<QuotaForecastPreferences>): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (current) => ({ ...current, ...patch }),
    DEFAULT_QUOTA_FORECAST_PREFERENCES,
    QuotaForecastPreferences,
    { keepRejected: true },
  );
}
