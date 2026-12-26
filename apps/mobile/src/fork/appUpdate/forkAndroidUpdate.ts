import {
  type AndroidSelfUpdateController,
  type AndroidSelfUpdateState,
  createAndroidSelfUpdateController,
  parseAndroidNativeDownloadResult,
  parseAndroidNativeInstallResult,
  parseAndroidNativeUpdateInfo,
} from "@t3tools/client-runtime/fork/android-app-update";
import { hasUnsavedVoiceInput } from "@t3tools/client-runtime/voice-input";
import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { AppState, Platform } from "react-native";

import { voiceInputAtom } from "../../features/voice-input/VoiceInputProvider";
import { isForegroundHandoffActive } from "../../lib/foreground-handoff";
import { appAtomRegistry } from "../../state/atom-registry";
import { flushThreadOutbox } from "../../state/thread-outbox";
import { flushComposerDrafts } from "../../state/use-composer-drafts";

interface T3ForkUpdaterNativeModule {
  readonly getUpdateInfo: (repository: string, feedUrlOverride: string | null) => string;
  readonly openUnknownAppSourcesSettings: () => boolean;
  readonly downloadApk: (url: string, sha256: string, versionCode: number) => Promise<string>;
  readonly installApk: (
    cachedPath: string,
    sha256: string,
    allowUserPrompt: boolean,
  ) => Promise<string>;
  readonly addListener?: (
    eventName: "onDownloadProgress",
    listener: (event: { readonly fraction?: number }) => void,
  ) => { readonly remove: () => void };
}

function getNativeUpdater(): T3ForkUpdaterNativeModule | null {
  return Platform.OS === "android"
    ? requireOptionalNativeModule<T3ForkUpdaterNativeModule>("T3ForkUpdater")
    : null;
}

function readExtraString(key: "forkUpdateRepository" | "forkUpdateFeedUrl"): string {
  const value = (Constants.expoConfig?.extra as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? value.trim() : "";
}

let controller: AndroidSelfUpdateController | undefined;

export function getForkAndroidUpdateController(): AndroidSelfUpdateController {
  if (controller !== undefined) return controller;
  controller = createAndroidSelfUpdateController({
    getUpdateInfo: () => {
      const native = getNativeUpdater();
      if (!native) return null;
      const repository = readExtraString("forkUpdateRepository");
      const feedUrlOverride = readExtraString("forkUpdateFeedUrl") || null;
      if (!repository && !feedUrlOverride) return null;
      return parseAndroidNativeUpdateInfo(native.getUpdateInfo(repository, feedUrlOverride));
    },
    openUnknownAppSourcesSettings: () =>
      getNativeUpdater()?.openUnknownAppSourcesSettings() ?? false,
    downloadApk: async ({ url, sha256, versionCode }, onProgress) => {
      const native = getNativeUpdater();
      if (!native) return { ok: false, error: "Android updater is unavailable." };
      const subscription = native.addListener?.("onDownloadProgress", (event) => {
        if (typeof event.fraction === "number") onProgress(event.fraction);
      });
      try {
        return parseAndroidNativeDownloadResult(await native.downloadApk(url, sha256, versionCode));
      } finally {
        subscription?.remove();
      }
    },
    installApk: async ({ cachedPath, sha256, allowUserPrompt }) => {
      const native = getNativeUpdater();
      if (!native) return { status: "error", message: "Android updater is unavailable." };
      return parseAndroidNativeInstallResult(
        await native.installApk(cachedPath, sha256, allowUserPrompt),
      );
    },
    flushPendingWrites: async () => {
      const results = await Promise.allSettled([flushComposerDrafts(), flushThreadOutbox()]);
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) throw failed.reason;
    },
    isSafeToInstallInBackground: () =>
      !hasUnsavedVoiceInput(appAtomRegistry.get(voiceInputAtom).session.getSnapshot().state) &&
      !isForegroundHandoffActive() &&
      AppState.currentState === "background",
  });
  return controller;
}

export function getForkAndroidUpdateState(): AndroidSelfUpdateState {
  return getForkAndroidUpdateController().getState();
}

export function installForkAndroidUpdateChecks(): () => void {
  if (Platform.OS !== "android") return () => undefined;
  const instance = getForkAndroidUpdateController();
  if (instance.getState().phase === "disabled") return () => undefined;
  void instance.checkForUpdates("background");
  const subscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active" || nextState === "background" || nextState === "inactive") {
      instance.handleAppStateChange(nextState);
    }
  });
  return () => subscription.remove();
}
