import * as Schema from "effect/Schema";

import { writeLocalStorageValue } from "../hooks/useLocalStorage";

const OPENED_KEY = "t3code:wrapped-2026-opened";

export function markWrappedOpened() {
  writeLocalStorageValue(OPENED_KEY, true, false, Schema.Boolean);
}
