import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const GITHUB_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const ALLOWED_GITHUB_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const FOREGROUND_RECHECK_INTERVAL_MS = 15 * 60 * 1000;

const AndroidAppReleaseEntrySchema = Schema.Struct({
  versionName: Schema.NonEmptyString,
  versionCode: Schema.Int.check(Schema.isGreaterThan(0)),
  releaseTag: Schema.NonEmptyString,
  assetName: Schema.NonEmptyString,
  downloadUrl: Schema.NonEmptyString,
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX_PATTERN)),
  sizeBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});
type AndroidAppReleaseEntry = typeof AndroidAppReleaseEntrySchema.Type;

const AndroidUpdateFeedManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  updatedAt: Schema.NonEmptyString,
  commitSha: Schema.optionalKey(Schema.NonEmptyString),
  apps: Schema.Record(Schema.String, AndroidAppReleaseEntrySchema),
});

const decodeFeedManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(AndroidUpdateFeedManifestSchema),
);

const NativeUpdateInfo = Schema.Struct({
  packageName: Schema.NonEmptyString,
  versionName: Schema.String,
  versionCode: Schema.Number.check(
    Schema.makeFilter((code) => Number.isInteger(code) && code >= 0),
  ),
  repository: Schema.String,
  canRequestPackageInstalls: Schema.Boolean,
  isSelfInstaller: Schema.Boolean,
});
const decodeUpdateInfo = Schema.decodeUnknownOption(NativeUpdateInfo);
type AndroidNativeUpdateInfo = typeof NativeUpdateInfo.Type & { readonly feedUrlOverride?: string };

type AndroidNativeDownloadResult =
  | { readonly ok: true; readonly cachedPath: string }
  | { readonly ok: false; readonly error: string };

const InstallStatus = Schema.Literals([
  "success",
  "pending-user-action",
  "permission-required",
  "aborted",
  "error",
]);
const isInstallStatus = Schema.is(InstallStatus);

interface AndroidNativeInstallResult {
  readonly status: typeof InstallStatus.Type;
  readonly message?: string;
}

type AndroidSelfUpdatePhase =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installing"
  | "permission-required"
  | "pending-user-action"
  | "installed"
  | "error";

export interface AndroidSelfUpdateState {
  readonly phase: AndroidSelfUpdatePhase;
  readonly update: AndroidAppReleaseEntry | null;
  readonly cachedPath: string | null;
  readonly progress: number | null;
  readonly message: string | null;
}

interface AndroidSelfUpdateAdapter {
  readonly getUpdateInfo: () => AndroidNativeUpdateInfo | null;
  readonly openUnknownAppSourcesSettings: () => boolean;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly downloadApk: (
    options: { readonly url: string; readonly sha256: string; readonly versionCode: number },
    onProgress: (fraction: number) => void,
  ) => Promise<AndroidNativeDownloadResult>;
  readonly installApk: (options: {
    readonly cachedPath: string;
    readonly sha256: string;
    readonly allowUserPrompt: boolean;
  }) => Promise<AndroidNativeInstallResult>;
  readonly flushPendingWrites?: () => Promise<void>;
  readonly isSafeToInstallInBackground?: () => boolean;
}

export interface AndroidSelfUpdateController {
  readonly getState: () => AndroidSelfUpdateState;
  readonly subscribe: (listener: (state: AndroidSelfUpdateState) => void) => () => void;
  readonly checkForUpdates: (mode: "background" | "manual") => Promise<AndroidSelfUpdateState>;
  readonly installUpdate: () => Promise<AndroidSelfUpdateState>;
  readonly handleAppStateChange: (nextState: "active" | "background" | "inactive") => void;
}

interface AndroidSelfUpdatePresentation {
  readonly visible: boolean;
  readonly title: string;
  readonly detail: string | undefined;
  readonly footer: string | undefined;
  readonly action: "check" | "install" | "none";
  readonly disabled: boolean;
}

const decodeNativeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function resolveAndroidUpdateFeedUrl(options: AndroidNativeUpdateInfo): string | null {
  const override = options.feedUrlOverride?.trim() ?? "";
  if (override.length > 0 && URL.canParse(override)) {
    const parsed = new URL(override);
    if (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
    ) {
      return parsed.toString();
    }
    return null;
  }
  const slug = options.repository.trim();
  if (
    !GITHUB_SLUG_PATTERN.test(slug) ||
    slug.split("/").some((part) => part === "." || part === "..")
  ) {
    return null;
  }
  return `https://github.com/${slug}/releases/download/update-feed/android.json`;
}

function isAllowedAndroidUpdateDownloadUrl(downloadUrl: string, feedUrl: string): boolean {
  if (!URL.canParse(downloadUrl)) return false;
  const target = new URL(downloadUrl);
  const feed = new URL(feedUrl);
  if (feed.protocol === "http:" && LOOPBACK_HOSTS.has(feed.hostname)) {
    return target.origin === feed.origin;
  }
  return (
    target.protocol === "https:" &&
    (target.origin === feed.origin || ALLOWED_GITHUB_HOSTS.has(target.hostname))
  );
}

export function parseAndroidNativeUpdateInfo(rawJson: string): AndroidNativeUpdateInfo | null {
  const obj = Option.getOrNull(decodeNativeResult(rawJson));
  const info = Option.getOrNull(decodeUpdateInfo(obj));
  return info && typeof obj?.feedUrlOverride === "string" && obj.feedUrlOverride
    ? { ...info, feedUrlOverride: obj.feedUrlOverride }
    : info;
}

export function parseAndroidNativeDownloadResult(rawJson: string): AndroidNativeDownloadResult {
  const obj = Option.getOrNull(decodeNativeResult(rawJson));
  if (obj?.ok === true && typeof obj.cachedPath === "string" && obj.cachedPath.length > 0) {
    return { ok: true, cachedPath: obj.cachedPath };
  }
  return {
    ok: false,
    error: typeof obj?.error === "string" && obj.error ? obj.error : "Could not download update.",
  };
}

export function parseAndroidNativeInstallResult(rawJson: string): AndroidNativeInstallResult {
  const obj = Option.getOrNull(decodeNativeResult(rawJson));
  if (obj && isInstallStatus(obj.status)) {
    return {
      status: obj.status,
      ...(typeof obj.message === "string" && obj.message ? { message: obj.message } : {}),
    };
  }
  return { status: "error", message: "Could not read update install result." };
}

const fetchManifest = Effect.fn("ForkAndroidUpdate.fetchManifest")(function* (url: string) {
  const response = yield* HttpClient.get(url, {
    acceptJson: true,
    urlParams: { t: yield* Clock.currentTimeMillis },
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(`Update check failed (HTTP ${response.status}).`);
  }
  return yield* response.text;
});

export function describeAndroidSelfUpdate(
  state: AndroidSelfUpdateState,
): AndroidSelfUpdatePresentation {
  const version = state.update
    ? `${state.update.versionName} (${state.update.versionCode})`
    : undefined;
  const row = (
    title: string,
    action: AndroidSelfUpdatePresentation["action"],
    detail?: string,
    footer?: string,
  ): AndroidSelfUpdatePresentation => ({
    visible: state.phase !== "disabled",
    title,
    detail,
    footer,
    action,
    disabled: action === "none",
  });
  switch (state.phase) {
    case "disabled":
      return row("", "none");
    case "idle":
    case "up-to-date":
      return row(
        "Check for updates",
        "check",
        state.phase === "up-to-date" ? "Up to date" : undefined,
        "Checks fork releases and updates this app in place.",
      );
    case "checking":
      return row("Checking for updates…", "none");
    case "available":
      return row(
        "Install update",
        "install",
        version,
        state.cachedPath
          ? "Update downloaded and ready to install."
          : "A newer fork release is available.",
      );
    case "downloading":
      return row(
        "Downloading update…",
        "none",
        state.progress === null
          ? undefined
          : `${Math.max(0, Math.min(100, Math.round(state.progress * 100)))}%`,
        version,
      );
    case "installing":
      return row("Installing update…", "none", version);
    case "permission-required":
      return row(
        "Allow app installs",
        "install",
        version,
        "Turn on Install unknown apps for T3 Code, then return here to finish updating.",
      );
    case "pending-user-action":
      return row(
        "Install update",
        "install",
        version,
        "Confirm the Android update prompt to finish installing.",
      );
    case "installed":
      return row("Update installed", "none", version, "The updated app is ready.");
    case "error":
      return row(
        state.update ? "Retry update" : "Check for updates",
        state.update ? "install" : "check",
        version,
        state.message ?? "Could not update.",
      );
  }
}

const emptyState = { update: null, cachedPath: null, progress: null, message: null };

const errorMessage = (error: unknown, fallback: string): string =>
  (error instanceof Error && error.message.trim()) || fallback;

export function createAndroidSelfUpdateController(
  adapter: AndroidSelfUpdateAdapter,
): AndroidSelfUpdateController {
  const listeners = new Set<(state: AndroidSelfUpdateState) => void>();

  const readFeedConfig = () => {
    const info = adapter.getUpdateInfo();
    const feedUrl = info ? resolveAndroidUpdateFeedUrl(info) : null;
    return info && feedUrl ? { info, feedUrl } : null;
  };

  let state: AndroidSelfUpdateState = {
    ...emptyState,
    phase: readFeedConfig() ? "idle" : "disabled",
  };
  let activeTask: Promise<AndroidSelfUpdateState> | null = null;
  let pendingInstall: Promise<AndroidSelfUpdateState> | null = null;
  let appState: "active" | "background" | "inactive" = "active";
  let appStateGeneration = 0;
  let backgroundedAtMs: number | null = null;
  const backgroundPrefetchFailed = new Set<number>();
  const backgroundInstallAttempted = new Set<number>();

  const isBackgroundInstallSafe = (): boolean => {
    if (appState !== "background") return false;
    if (!adapter.isSafeToInstallInBackground) return true;
    try {
      return adapter.isSafeToInstallInBackground();
    } catch {
      return false;
    }
  };

  const setState = (
    phase: AndroidSelfUpdatePhase,
    fields?: Partial<Omit<AndroidSelfUpdateState, "phase">>,
  ) => {
    state = { ...emptyState, ...fields, phase };
    for (const listener of listeners) listener(state);
    return state;
  };

  const runSerialized = (fn: () => Promise<AndroidSelfUpdateState>) => {
    if (activeTask) return activeTask;
    const promise = fn().finally(() => {
      if (activeTask === promise) activeTask = null;
    });
    activeTask = promise;
    return promise;
  };

  const downloadUpdate = (update: AndroidAppReleaseEntry): Promise<AndroidNativeDownloadResult> =>
    adapter
      .downloadApk(
        { url: update.downloadUrl, sha256: update.sha256, versionCode: update.versionCode },
        (progress) => {
          if (state.phase === "downloading" && state.update?.versionCode === update.versionCode) {
            setState("downloading", { update, progress });
          }
        },
      )
      .catch((error: unknown) => ({
        ok: false,
        error: errorMessage(error, "Could not download the update."),
      }));

  const installPackage = (
    options: Parameters<AndroidSelfUpdateAdapter["installApk"]>[0],
  ): Promise<AndroidNativeInstallResult> =>
    adapter.installApk(options).catch((error: unknown) => ({
      status: "error",
      message: errorMessage(error, "Could not install the update."),
    }));

  const showInstalling = (update: AndroidAppReleaseEntry, cachedPath: string | null) =>
    setState(cachedPath ? "installing" : "downloading", { update, cachedPath });

  const runInstall = () => {
    if (pendingInstall) return pendingInstall;
    if (activeTask && state.update) showInstalling(state.update, state.cachedPath);
    const promise = (async () => {
      if (activeTask) {
        const finished = await activeTask;
        if (finished.phase === "installed") return finished;
      }
      return runSerialized(performInstall);
    })().finally(() => {
      if (pendingInstall === promise) pendingInstall = null;
    });
    pendingInstall = promise;
    return promise;
  };

  const showChecking = () =>
    setState("checking", { update: state.update, cachedPath: state.cachedPath });

  // The phase records what the user waits for, so a request made during silent work makes it visible.
  const performCheck = async (): Promise<AndroidSelfUpdateState> => {
    const config = readFeedConfig();
    if (!config) return setState("disabled");
    const fail = (message: string) =>
      state.phase === "checking"
        ? setState("error", { update: state.update, cachedPath: state.cachedPath, message })
        : state;

    let rawManifest: string;
    try {
      rawManifest = await Effect.runPromise(
        fetchManifest(config.feedUrl).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, adapter.fetchFn ?? globalThis.fetch),
          Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
        ),
      );
    } catch (error) {
      return fail(errorMessage(error, "Could not check for updates."));
    }
    const manifest = Option.getOrNull(decodeFeedManifest(rawManifest));
    if (!manifest) return fail("Update feed could not be read.");

    const available = manifest.apps[config.info.packageName];
    if (!available || available.versionCode <= config.info.versionCode) {
      return setState("up-to-date");
    }
    if (!isAllowedAndroidUpdateDownloadUrl(available.downloadUrl, config.feedUrl)) {
      return fail("Update download URL is not allowed.");
    }
    const cachedPath =
      state.update?.versionCode === available.versionCode &&
      state.update.sha256 === available.sha256
        ? state.cachedPath
        : null;
    if (pendingInstall && state.update) return showInstalling(available, cachedPath);

    const isBackground = state.phase !== "checking";
    setState("available", { update: available, cachedPath });

    if (
      isBackground &&
      config.info.canRequestPackageInstalls &&
      cachedPath === null &&
      !backgroundPrefetchFailed.has(available.versionCode)
    ) {
      const downloaded = await downloadUpdate(available);
      if (downloaded.ok) {
        return setState(state.phase, { ...state, cachedPath: downloaded.cachedPath });
      }
      backgroundPrefetchFailed.add(available.versionCode);
    }
    return state;
  };

  const performInstall = async (): Promise<AndroidSelfUpdateState> => {
    const config = readFeedConfig();
    if (!config) return setState("disabled");

    let { update, cachedPath } = state;
    if (!update) {
      showChecking();
      const checked = await performCheck();
      if (checked.phase !== "available" || !checked.update) return checked;
      update = checked.update;
      cachedPath = checked.cachedPath;
    }

    const requestPermission = () => {
      setState("permission-required", { update, cachedPath });
      adapter.openUnknownAppSourcesSettings();
      return state;
    };
    if (!config.info.canRequestPackageInstalls) return requestPermission();

    if (!cachedPath) {
      setState("downloading", { update, progress: 0 });
      const downloaded = await downloadUpdate(update);
      if (!downloaded.ok) {
        return setState("error", {
          update,
          message: downloaded.error || "Could not download the update.",
        });
      }
      cachedPath = downloaded.cachedPath;
    }

    setState("installing", { update, cachedPath });
    if (adapter.flushPendingWrites) {
      try {
        await adapter.flushPendingWrites();
      } catch {
        // A manual install can proceed even if saving drafts failed.
      }
    }
    const result = await installPackage({
      cachedPath,
      sha256: update.sha256,
      allowUserPrompt: true,
    });
    switch (result.status) {
      case "success":
        return setState("installed", { update });
      case "pending-user-action":
        return setState("pending-user-action", { update, cachedPath });
      case "permission-required":
        return requestPermission();
      case "aborted":
        return setState("available", { update, cachedPath });
      case "error":
        return setState("error", {
          update,
          message: result.message?.trim() || "Could not install the update.",
        });
    }
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    checkForUpdates: (mode) => {
      if (mode === "manual" && !(activeTask && state.update)) showChecking();
      return runSerialized(performCheck);
    },
    installUpdate: runInstall,
    handleAppStateChange: (nextState) => {
      if (nextState !== appState) {
        appState = nextState;
        appStateGeneration += 1;
      }
      if (nextState === "background") {
        backgroundedAtMs = Effect.runSync(Clock.currentTimeMillis);
        const config = readFeedConfig();
        if (
          !activeTask &&
          !pendingInstall &&
          state.phase === "available" &&
          state.update &&
          state.cachedPath &&
          config?.info.canRequestPackageInstalls &&
          config.info.isSelfInstaller &&
          !backgroundInstallAttempted.has(state.update.versionCode) &&
          isBackgroundInstallSafe()
        ) {
          const { update, cachedPath } = state;
          const generation = appStateGeneration;
          void runSerialized(async () => {
            if (adapter.flushPendingWrites) {
              try {
                await adapter.flushPendingWrites();
              } catch {
                return state;
              }
              if (
                appStateGeneration !== generation ||
                pendingInstall ||
                state.phase !== "available" ||
                !isBackgroundInstallSafe()
              ) {
                return state;
              }
            }
            backgroundInstallAttempted.add(update.versionCode);
            const result = await installPackage({
              cachedPath,
              sha256: update.sha256,
              allowUserPrompt: false,
            });
            if (result.status === "success") return setState("installed", { update });
            return result.status === "error"
              ? setState(state.phase, { ...state, cachedPath: null })
              : state;
          });
        }
        return;
      }
      if (nextState !== "active") return;
      const elapsed =
        backgroundedAtMs === null ? 0 : Effect.runSync(Clock.currentTimeMillis) - backgroundedAtMs;
      backgroundedAtMs = null;
      if (
        state.phase === "permission-required" &&
        adapter.getUpdateInfo()?.canRequestPackageInstalls
      ) {
        void runInstall();
      } else if (elapsed >= FOREGROUND_RECHECK_INTERVAL_MS) {
        void runSerialized(performCheck);
      }
    },
  };
}
