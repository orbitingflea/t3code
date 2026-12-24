import * as Schema from "effect/Schema";
import {
  SIDEBAR_NAVIGATION_ENTRIES,
  useNavigationEntriesWithDefaults,
} from "../fork/sidebarLinks/navigationEntries";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(SIDEBAR_NAVIGATION_ENTRIES));
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  const [saved, setSaved] = useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
  return useNavigationEntriesWithDefaults(saved, setSaved);
}
