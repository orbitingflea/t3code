import { describe, expect, it } from "@effect/vitest";

import {
  type AndroidNativeDownloadResult,
  type AndroidNativeUpdateInfo,
  type AndroidSelfUpdateAdapter,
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

function makeController(overrides: Partial<AndroidSelfUpdateAdapter>) {
  return createAndroidSelfUpdateController({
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
    installApk: async () => ({ status: "success" }),
    ...overrides,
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
    const prompted = Promise.withResolvers<void>();
    controller.subscribe(({ phase }) => {
      if (phase === "pending-user-action") prompted.resolve();
    });
    controller.handleAppStateChange("active");
    await prompted.promise;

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

  it("shows a manual check that joins a background check, including its failure", async () => {
    const feed = Promise.withResolvers<string>();
    const controller = makeController({ fetchManifest: () => feed.promise });

    void controller.checkForUpdates("background");
    expect(controller.getState().phase).toBe("idle");
    const manual = controller.checkForUpdates("manual");
    expect(controller.getState().phase).toBe("checking");

    feed.reject(new Error("offline"));
    expect(await manual).toMatchObject({ phase: "error", message: "offline" });
  });

  it("shows progress for an install requested during a background download", async () => {
    const download = Promise.withResolvers<AndroidNativeDownloadResult>();
    const started = Promise.withResolvers<(fraction: number) => void>();
    const controller = makeController({
      downloadApk: (_options, onProgress) => {
        started.resolve(onProgress);
        return download.promise;
      },
    });

    void controller.checkForUpdates("background");
    const onProgress = await started.promise;
    onProgress(0.2);
    expect(controller.getState().phase).toBe("available");

    const install = controller.installUpdate();
    expect(describeAndroidSelfUpdate(controller.getState()).disabled).toBe(true);
    onProgress(0.5);
    expect(controller.getState()).toMatchObject({ phase: "downloading", progress: 0.5 });

    const phases: Array<string> = [];
    controller.subscribe(({ phase }) => phases.push(phase));
    download.resolve({ ok: true, cachedPath: "/cache/update-12.apk" });
    expect((await install).phase).toBe("installed");
    expect(phases).not.toContain("available");
  });

  it("installs the newest release when requested during a background recheck", async () => {
    const recheck = Promise.withResolvers<string>();
    let fetches = 0;
    const controller = makeController({
      fetchManifest: async () => (++fetches === 1 ? makeManifest(12) : recheck.promise),
    });
    await controller.checkForUpdates("manual");

    void controller.checkForUpdates("background");
    const install = controller.installUpdate();
    const phases = [controller.getState().phase];
    controller.subscribe(({ phase }) => phases.push(phase));
    recheck.resolve(makeManifest(13));

    expect(await install).toMatchObject({ phase: "installed", update: { versionCode: 13 } });
    expect(phases).not.toContain("available");
  });

  it("offers a retry when the native download or install rejects", async () => {
    let downloads = 0;
    let installs = 0;
    const controller = makeController({
      downloadApk: async () => {
        if (++downloads === 1) throw new Error("download rejected");
        return { ok: true, cachedPath: "/cache/update-12.apk" };
      },
      installApk: async () => {
        if (++installs === 1) throw new Error("install rejected");
        return { status: "success" };
      },
    });

    for (const message of ["download rejected", "install rejected"]) {
      const failed = await controller.installUpdate();
      expect(failed).toMatchObject({ phase: "error", message });
      expect(describeAndroidSelfUpdate(failed)).toMatchObject({
        action: "install",
        disabled: false,
      });
    }
    expect((await controller.installUpdate()).phase).toBe("installed");
  });

  it("downloads again after a silent install rejects the cached package", async () => {
    const silentInstall = Promise.withResolvers<{ status: "error" }>();
    let downloads = 0;
    const controller = makeController({
      downloadApk: async () => ({ ok: true, cachedPath: `/cache/${++downloads}.apk` }),
      installApk: async ({ allowUserPrompt }) =>
        allowUserPrompt ? { status: "success" } : silentInstall.promise,
    });
    await controller.checkForUpdates("background");

    controller.handleAppStateChange("background");
    const settled = controller.checkForUpdates("background");
    silentInstall.resolve({ status: "error" });
    expect(await settled).toMatchObject({ phase: "available", cachedPath: null });

    expect((await controller.installUpdate()).phase).toBe("installed");
    expect(downloads).toBe(2);
  });

  it("skips silent background install while background restart is unsafe and installs on a later safe background", async () => {
    let safe = false;
    const events: Array<string> = [];
    const controller = makeController({
      isSafeToInstallInBackground: () => safe,
      flushPendingWrites: async () => {
        events.push("flush");
      },
      installApk: async () => {
        events.push("install");
        return { status: "success" };
      },
    });
    await controller.checkForUpdates("background");

    controller.handleAppStateChange("background");
    await controller.checkForUpdates("background");
    expect(events).toEqual([]);
    expect(controller.getState().phase).toBe("available");

    safe = true;
    controller.handleAppStateChange("active");
    controller.handleAppStateChange("background");
    await controller.checkForUpdates("background");
    expect(events).toEqual(["flush", "install"]);
    expect(controller.getState().phase).toBe("installed");
  });

  it("aborts silent background install when flushing fails or app state changes during flush", async () => {
    let flushAttempt = 0;
    const secondFlush = Promise.withResolvers<void>();
    const installs: Array<boolean> = [];
    const controller = makeController({
      isSafeToInstallInBackground: () => true,
      flushPendingWrites: () => {
        flushAttempt += 1;
        if (flushAttempt === 1) return Promise.reject(new Error("disk full"));
        if (flushAttempt === 2) return secondFlush.promise;
        return Promise.resolve();
      },
      installApk: async ({ allowUserPrompt }) => {
        installs.push(allowUserPrompt);
        return { status: "success" };
      },
    });
    await controller.checkForUpdates("background");

    controller.handleAppStateChange("background");
    await controller.checkForUpdates("background");
    expect(installs).toEqual([]);

    controller.handleAppStateChange("active");
    controller.handleAppStateChange("background");
    controller.handleAppStateChange("active");
    controller.handleAppStateChange("background");
    secondFlush.resolve();
    await controller.checkForUpdates("background");
    expect(installs).toEqual([]);

    controller.handleAppStateChange("active");
    controller.handleAppStateChange("background");
    await controller.checkForUpdates("background");
    expect(installs).toEqual([false]);
    expect(controller.getState().phase).toBe("installed");
  });

  it("flushes pending writes before manual install and proceeds even if flush rejects", async () => {
    const events: Array<string> = [];
    const controller = makeController({
      flushPendingWrites: async () => {
        events.push("flush");
        throw new Error("flush failed");
      },
      installApk: async () => {
        events.push("install");
        return { status: "success" };
      },
    });
    await controller.checkForUpdates("manual");

    expect((await controller.installUpdate()).phase).toBe("installed");
    expect(events).toEqual(["flush", "install"]);
  });
});
