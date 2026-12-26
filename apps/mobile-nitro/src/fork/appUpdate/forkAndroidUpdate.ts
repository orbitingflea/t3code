import {
  type AndroidSelfUpdateController,
  type AndroidSelfUpdateState,
  createAndroidSelfUpdateController,
  parseAndroidNativeDownloadResult,
  parseAndroidNativeInstallResult,
  parseAndroidNativeUpdateInfo,
} from "@t3tools/client-runtime/fork/android-app-update";
import { hasUnsavedVoiceInput } from "@t3tools/client-runtime/voice-input";
import { Platform } from "nitro-ui-core";

import { globalVoiceSession } from "../../features/voice/voiceSession.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { platformFetch } from "../../platform/globals.ts";
import { t3Platform } from "../../platform/native.ts";
import { hasUnsavedComposerContent } from "../../state/composerAttachments.ts";
import { saveComposerDrafts } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { launchingChatsAtom } from "../../state/threadOutbox.ts";

let controller: AndroidSelfUpdateController | undefined;

export function getForkAndroidUpdateController(): AndroidSelfUpdateController {
  if (controller !== undefined) return controller;
  controller = createAndroidSelfUpdateController({
    fetchFn: platformFetch,
    getUpdateInfo: () =>
      Platform.OS === "android"
        ? parseAndroidNativeUpdateInfo(t3Platform().getAndroidForkUpdateInfo())
        : null,
    openUnknownAppSourcesSettings: () =>
      Platform.OS === "android" ? t3Platform().openAndroidUnknownAppSourcesSettings() : false,
    downloadApk: async ({ url, sha256, versionCode }, onProgress) => {
      if (Platform.OS !== "android") {
        return { ok: false, error: "Android updater is unavailable." };
      }
      return parseAndroidNativeDownloadResult(
        await t3Platform().downloadAndroidForkApk(url, sha256, versionCode, onProgress),
      );
    },
    installApk: async ({ cachedPath, sha256, allowUserPrompt }) => {
      if (Platform.OS !== "android") {
        return { status: "error", message: "Android updater is unavailable." };
      }
      return parseAndroidNativeInstallResult(
        await t3Platform().installAndroidForkApk(cachedPath, sha256, allowUserPrompt),
      );
    },
    flushPendingWrites: saveComposerDrafts,
    isSafeToInstallInBackground: () =>
      !hasUnsavedVoiceInput(globalVoiceSession.getSnapshot().state) &&
      !hasUnsavedComposerContent() &&
      appAtomRegistry.get(launchingChatsAtom).length === 0 &&
      currentAppState() === "background",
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
  return onAppStateChange((nextState) => {
    if (nextState === "active" || nextState === "background" || nextState === "inactive") {
      instance.handleAppStateChange(nextState);
    }
  });
}
