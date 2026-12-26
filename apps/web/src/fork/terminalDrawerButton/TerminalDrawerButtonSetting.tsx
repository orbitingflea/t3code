import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";

import { useHasControlDefaults } from "../controlDefaults";
import { TERMINAL_DRAWER_BUTTON_COPY as COPY } from "../forkCopy";
import {
  TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT,
  useTerminalDrawerButtonShown,
} from "./terminalDrawerButton";

/** Settings > General > Top bar switch. Renders only where the button is hidden by default. */
export function TerminalDrawerButtonSetting() {
  const setting = useSearchableSetting();
  const hiddenByDefault = useHasControlDefaults();
  const [turnedOn, setTurnedOn] = useTerminalDrawerButtonShown();
  if (!hiddenByDefault) return null;
  return (
    <SettingsSection id="top-bar" title={COPY.section}>
      <SettingsRow
        {...setting("top-bar-terminal-drawer-button")}
        description={COPY.description}
        resetAction={
          turnedOn !== TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT ? (
            <SettingResetButton
              ariaLabel={COPY.reset}
              onClick={() => setTurnedOn(TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT)}
            />
          ) : null
        }
        control={
          <Switch
            checked={turnedOn}
            onCheckedChange={(checked) => setTurnedOn(Boolean(checked))}
            aria-label={COPY.switchLabel}
          />
        }
      />
    </SettingsSection>
  );
}
