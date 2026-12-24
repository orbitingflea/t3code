import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

import { useControlDefaults } from "../controlDefaults";
import { SYSTEM_MONITOR_LABEL } from "../forkCopy";

/** Upstream's optional sidebar links plus the fork's System monitor. */
export const SIDEBAR_NAVIGATION_ENTRIES = [...OPTIONAL_NAVIGATION_ENTRIES, "system"] as const;
type SidebarNavigationEntry = (typeof SIDEBAR_NAVIGATION_ENTRIES)[number];

export const SIDEBAR_NAVIGATION_ENTRY_LABELS = {
  ...NAVIGATION_ENTRY_LABELS,
  system: SYSTEM_MONITOR_LABEL,
};

type Entries = ReadonlyArray<SidebarNavigationEntry>;

const NONE: Entries = [];
const HIDDEN_BY_DEFAULT: Entries = ["pullRequests", "issues"];

/** True once this device has chosen its own links, so the default-hidden ones follow that choice. */
export const DEFAULTS_REPLACED_STORAGE_KEY = "t3code:fork:sidebar-pull-requests-and-issues-shown";

/** Applies the fork's default-hidden links to the entries this device saved as hidden. */
export function useNavigationEntriesWithDefaults(
  saved: Entries,
  setSaved: (entries: Entries) => void,
) {
  const [defaultsReplaced, setDefaultsReplaced] = useLocalStorage(
    DEFAULTS_REPLACED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const defaults = useControlDefaults() === "off" ? NONE : HIDDEN_BY_DEFAULT;
  const hidden = defaultsReplaced ? saved : [...new Set([...defaults, ...saved])];

  const setHidden = (update: (current: Entries) => Entries) => {
    setSaved(update(hidden));
    if (defaults.length > 0) setDefaultsReplaced(true);
  };
  const reset = () => {
    setSaved(NONE);
    setDefaultsReplaced(false);
  };
  const changed =
    hidden.length !== defaults.length || defaults.some((entry) => !hidden.includes(entry));

  return [hidden, setHidden, { changed, reset, showsAll: defaults.length === 0 }] as const;
}
