import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

import { useControlDefaults } from "../controlDefaults";

/** This device's choice to show the top-right terminal drawer button. */
const TERMINAL_DRAWER_BUTTON_SHOWN_STORAGE_KEY = "t3code:fork:terminal-drawer-button-shown";
export const TERMINAL_DRAWER_BUTTON_SHOWN_DEFAULT = false;

export const useTerminalDrawerButtonShown = () =>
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
