import { storePageUrl } from "@t3tools/client-runtime/app-store";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "react-native";

import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

export const storePlatform = Platform.OS === "ios" ? "ios" : "android";

/** The newer store release this device can install, or null. */
export const storeUpdateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:store-update"),
);

export function installStoreUpdateChecks(): () => void {
  return () => {};
}

export function openStorePage(): void {
  void tryOpenExternalUrl(storePageUrl(storePlatform));
}
