import { savePreferences } from "./preferences.ts";

export function markWrappedOpened() {
  void savePreferences({ openedWrapped2026: true });
}
