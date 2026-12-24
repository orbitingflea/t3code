// Whether the fork hides some upstream controls by default: right panel "+" menu items, the sidebar's
// Pull requests and Issues buttons, and the top bar's terminal drawer button. On in the desktop app
// and on a board host. Only a board host has machine-level menu choices and the Whiteboard tab.
import { type BoardHostRole, isBoardHost, useBoardHostRole } from "./whiteboard/role";

const DESKTOP_DEFAULTS: BoardHostRole = { menu: {} };

/** "off" keeps upstream's controls; "unknown" lasts until the primary server config arrives. */
export function useControlDefaults(): BoardHostRole {
  const role = useBoardHostRole();
  return window.desktopBridge ? DESKTOP_DEFAULTS : role;
}

export const useHasControlDefaults = (): boolean => isBoardHost(useControlDefaults());
