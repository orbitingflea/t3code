import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { appAtomRegistry } from "./atom-registry";
import { saveMobilePreferences } from "./preferences";

export function markWrappedOpened() {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, { openedWrapped2026: true });
}
