import { describe, expect, it } from "@effect/vitest";

import {
  type AndroidNativeUpdateInfo,
  createAndroidSelfUpdateController,
  describeAndroidSelfUpdate,
  isAllowedAndroidUpdateDownloadUrl,
  parseAndroidNativeDownloadResult,
  parseAndroidNativeInstallResult,
  parseAndroidNativeUpdateInfo,
  resolveAndroidUpdateFeedUrl,
} from "./androidAppUpdate.ts";

const VALID_SHA = "a".repeat(64);
const TEST_PACKAGE = "com.t3tools.t3code.preview";

function makeManifest(versionCode = 12, downloadUrl?: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-12-24T00:00:00Z",
    apps: {
      [TEST_PACKAGE]: {
        versionName: "0.1.17",
        versionCode,
        releaseTag: "v0.1.17-nightly.20261224.12",
        assetName: "t3code-fork-mobile.apk",
        downloadUrl:
          downloadUrl ??
          "https://github.com/acme/t3code/releases/download/v0.1.17-nightly.20261224.12/t3code-fork-mobile.apk",
        sha256: VALID_SHA,
        sizeBytes: 1024,
      },
    },
  });
}

describe("androidAppUpdate", () => {
  it("resolves feed URLs and enforces download URL allowlists", () => {
    const feedUrl = resolveAndroidUpdateFeedUrl({ repository: "acme/t3code" });
    expect(feedUrl).toBe(
      "https://github.com/acme/t3code/releases/download/update-feed/android.json",
    );
    expect(resolveAndroidUpdateFeedUrl({ repository: "../bad" })).toBeNull();
    expect(
      resolveAndroidUpdateFeedUrl({ feedUrlOverride: "http://127.0.0.1:8787/android.json" }),
    ).toBe("http://127.0.0.1:8787/android.json");
    expect(
      resolveAndroidUpdateFeedUrl({ feedUrlOverride: "http://example.com/android.json" }),
    ).toBeNull();

    expect(
      isAllowedAndroidUpdateDownloadUrl(
        "https://release-assets.githubusercontent.com/assets/app.apk",
        feedUrl!,
      ),
    ).toBe(true);
    expect(isAllowedAndroidUpdateDownloadUrl("https://evil.example/app.apk", feedUrl!)).toBe(false);
    expect(
      isAllowedAndroidUpdateDownloadUrl(
        "http://127.0.0.1:8787/app.apk",
        "http://127.0.0.1:8787/android.json",
      ),
    ).toBe(true);
  });

  it("parses native bridge payloads safely", () => {
    expect(
      parseAndroidNativeUpdateInfo(
        JSON.stringify({
          packageName: TEST_PACKAGE,
          versionName: "0.1.16",
          versionCode: 10,
          repository: "acme/t3code",
          canRequestPackageInstalls: true,
          isSelfInstaller: false,
        }),
      ),
    ).toMatchObject({ packageName: TEST_PACKAGE, versionCode: 10 });
    expect(parseAndroidNativeDownloadResult('{"ok":true,"cachedPath":"/cache/u.apk"}')).toEqual({
      ok: true,
      cachedPath: "/cache/u.apk",
    });
    expect(parseAndroidNativeInstallResult('{"status":"pending-user-action"}')).toEqual({
      status: "pending-user-action",
    });
    expect(parseAndroidNativeInstallResult("bad-json").status).toBe("error");
  });

  it("opens unknown-sources settings and auto-resumes install on foreground return", async () => {
    let info: AndroidNativeUpdateInfo = {
      packageName: TEST_PACKAGE,
      versionName: "0.1.16",
      versionCode: 10,
      repository: "acme/t3code",
      canRequestPackageInstalls: false,
      isSelfInstaller: false,
    };
    let settingsOpened = 0;
    const installCalls: Array<boolean> = [];

    const controller = createAndroidSelfUpdateController({
      getUpdateInfo: () => info,
      openUnknownAppSourcesSettings: () => {
        settingsOpened += 1;
        return true;
      },
      fetchManifest: async () => makeManifest(12),
      downloadApk: async (_opts, onProgress) => {
        onProgress(0.5);
        return { ok: true, cachedPath: "/cache/update-12.apk" };
      },
      installApk: async ({ allowUserPrompt }) => {
        installCalls.push(allowUserPrompt);
        return { status: "pending-user-action" };
      },
    });

    const first = await controller.installUpdate();
    expect(first.phase).toBe("permission-required");
    expect(settingsOpened).toBe(1);
    expect(describeAndroidSelfUpdate(first).title).toBe("Allow app installs");

    info = { ...info, canRequestPackageInstalls: true };
    controller.handleAppStateChange("active");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(installCalls).toEqual([true]);
    expect(controller.getState().phase).toBe("pending-user-action");
  });

  it("prefetches and installs silently on background when app is installer of record", async () => {
    const installCalls: Array<{ readonly allowUserPrompt: boolean }> = [];
    const controller = createAndroidSelfUpdateController({
      getUpdateInfo: () => ({
        packageName: TEST_PACKAGE,
        versionName: "0.1.16",
        versionCode: 10,
        repository: "acme/t3code",
        canRequestPackageInstalls: true,
        isSelfInstaller: true,
      }),
      openUnknownAppSourcesSettings: () => true,
      fetchManifest: async () => makeManifest(12),
      downloadApk: async () => ({ ok: true, cachedPath: "/cache/update-12.apk" }),
      installApk: async ({ allowUserPrompt }) => {
        installCalls.push({ allowUserPrompt });
        return { status: "success" };
      },
    });

    const checked = await controller.checkForUpdates("background");
    expect(checked.phase).toBe("available");
    expect(checked.cachedPath).toBe("/cache/update-12.apk");

    controller.handleAppStateChange("background");
    await Promise.resolve();
    await Promise.resolve();

    expect(installCalls).toEqual([{ allowUserPrompt: false }]);
    expect(controller.getState().phase).toBe("installed");
  });

  it("chains manual install behind an in-flight background prefetch and clears stale cache on install error", async () => {
    let finishPrefetch!: (result: { readonly ok: true; readonly cachedPath: string }) => void;
    let downloads = 0;
    let installs = 0;
    const controller = createAndroidSelfUpdateController({
      getUpdateInfo: () => ({
        packageName: TEST_PACKAGE,
        versionName: "0.1.16",
        versionCode: 10,
        repository: "acme/t3code",
        canRequestPackageInstalls: true,
        isSelfInstaller: false,
      }),
      openUnknownAppSourcesSettings: () => true,
      fetchManifest: async () => makeManifest(12),
      downloadApk: () => {
        downloads += 1;
        if (downloads === 1) {
          return new Promise((resolve) => {
            finishPrefetch = resolve;
          });
        }
        return Promise.resolve({ ok: true, cachedPath: "/cache/update-12-fresh.apk" });
      },
      installApk: async () => {
        installs += 1;
        return installs === 1
          ? { status: "error", message: "Cached update package is missing." }
          : { status: "success" };
      },
    });

    const bgCheck = controller.checkForUpdates("background");
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().phase).toBe("available");

    const firstInstall = controller.installUpdate();
    finishPrefetch({ ok: true, cachedPath: "/cache/update-12.apk" });
    await bgCheck;
    const failed = await firstInstall;
    expect(failed.phase).toBe("error");
    expect(failed.cachedPath).toBeNull();
    expect(installs).toBe(1);

    const retried = await controller.installUpdate();
    expect(retried.phase).toBe("installed");
    expect(downloads).toBe(2);
    expect(installs).toBe(2);
  });

  it("reports an error on manual check when a newer release uses a blocked download URL", async () => {
    const controller = createAndroidSelfUpdateController({
      getUpdateInfo: () => ({
        packageName: TEST_PACKAGE,
        versionName: "0.1.16",
        versionCode: 10,
        repository: "acme/t3code",
        canRequestPackageInstalls: true,
        isSelfInstaller: false,
      }),
      openUnknownAppSourcesSettings: () => true,
      fetchManifest: async () => makeManifest(12, "https://evil.example/t3code.apk"),
      downloadApk: async () => ({ ok: true, cachedPath: "/cache/update-12.apk" }),
      installApk: async () => ({ status: "success" }),
    });

    const result = await controller.checkForUpdates("manual");
    expect(result.phase).toBe("error");
    expect(result.message).toContain("not allowed");
  });
});
