import * as Schema from "effect/Schema";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { useLocalStorage } from "~/hooks/useLocalStorage";

import { useControlDefaults, useHasControlDefaults } from "../controlDefaults";
import { TERMINAL_DRAWER_BUTTON_COPY as COPY } from "../forkCopy";

/** This device's choice to show the top-right terminal drawer button. */
export const TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY = "t3code:fork:terminal-drawer-button-shown";
export const TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT = false;

const useTerminalDrawerButtonShown = () =>
  useLocalStorage(
    TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY,
    TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT,
    Schema.Boolean,
  );

/**
 * Returns whether the top-right terminal drawer button should render. Always true when defaults are
 * "off"; otherwise, and while they are "unknown", follows this device's saved switch.
 */
export function useShowTerminalDrawerButton(): boolean {
  const defaults = useControlDefaults();
  const [turnedOn] = useTerminalDrawerButtonShown();
  return defaults === "off" || turnedOn;
}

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
