import {
  type AndroidSelfUpdateController,
  type AndroidSelfUpdateState,
  createAndroidSelfUpdateController,
  parseAndroidNativeDownloadResult,
  parseAndroidNativeInstallResult,
  parseAndroidNativeUpdateInfo,
} from "@t3tools/client-runtime/fork/android-app-update";
import { Platform } from "nitro-ui-core";

import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { platformFetch } from "../../platform/globals.ts";
import { t3Platform } from "../../platform/native.ts";
import {
  draftAttachmentKeysAtom,
  isAttachmentPickerActive,
} from "../../state/composerAttachments.ts";
import { flushComposerDrafts, readComposerDraft } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { launchingChatsAtom } from "../../state/threadOutbox.ts";

let controller: AndroidSelfUpdateController | undefined;

function hasUnsavedDraftAttachments(): boolean {
  return appAtomRegistry.get(draftAttachmentKeysAtom).some((key) => {
    const { newChat, newChatPicks } = readComposerDraft(key);
    return !(newChat && newChatPicks);
  });
}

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
    flushPendingWrites: () => flushComposerDrafts(),
    isSafeToInstallInBackground: () =>
      !isAttachmentPickerActive() &&
      !hasUnsavedDraftAttachments() &&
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
