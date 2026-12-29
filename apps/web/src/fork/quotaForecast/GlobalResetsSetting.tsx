import { DEFAULT_QUOTA_FORECAST_PREFERENCES } from "@t3tools/client-runtime/fork/quota-forecast-view";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";

export function GlobalResetsSetting() {
  const setting = useSearchableSetting();
  const enabled = useQuotaForecastPreferences().globalResetsEnabled;

  return (
    <SettingsRow
      {...setting("quota-forecast-global-resets")}
      description="Show upcoming Claude and Codex resets on usage charts using public reset trackers. No account or usage data is sent. Restoring device defaults won't change this setting."
      resetAction={
        enabled !== DEFAULT_QUOTA_FORECAST_PREFERENCES.globalResetsEnabled ? (
          <SettingResetButton
            ariaLabel="Reset official reset predictions to default"
            onClick={() =>
              updateQuotaForecastPreferences({
                globalResetsEnabled: DEFAULT_QUOTA_FORECAST_PREFERENCES.globalResetsEnabled,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) =>
            updateQuotaForecastPreferences({ globalResetsEnabled: Boolean(checked) })
          }
          aria-label="Official reset predictions"
        />
      }
    />
  );
}
