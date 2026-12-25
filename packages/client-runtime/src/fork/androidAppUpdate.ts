import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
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
export type AndroidAppReleaseEntry = typeof AndroidAppReleaseEntrySchema.Type;

const AndroidUpdateFeedManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  updatedAt: Schema.NonEmptyString,
  commitSha: Schema.optionalKey(Schema.NonEmptyString),
  apps: Schema.Record(Schema.String, AndroidAppReleaseEntrySchema),
});
type AndroidUpdateFeedManifest = typeof AndroidUpdateFeedManifestSchema.Type;

const decodeFeedManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(AndroidUpdateFeedManifestSchema),
);

export interface AndroidNativeUpdateInfo {
  readonly packageName: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly repository: string;
  readonly feedUrlOverride?: string;
  readonly canRequestPackageInstalls: boolean;
  readonly isSelfInstaller: boolean;
}

export type AndroidNativeDownloadResult =
  | { readonly ok: true; readonly cachedPath: string }
  | { readonly ok: false; readonly error: string };

export interface AndroidNativeInstallResult {
  readonly status: "success" | "pending-user-action" | "permission-required" | "aborted" | "error";
  readonly message?: string;
}

export type AndroidSelfUpdatePhase =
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

export interface AndroidSelfUpdateAdapter {
  readonly getUpdateInfo: () => AndroidNativeUpdateInfo | null;
  readonly openUnknownAppSourcesSettings: () => boolean;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly fetchManifest?: (url: string) => Promise<string>;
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
  readonly now?: () => number;
}

export interface AndroidSelfUpdateController {
  readonly getState: () => AndroidSelfUpdateState;
  readonly subscribe: (listener: (state: AndroidSelfUpdateState) => void) => () => void;
  readonly checkForUpdates: (mode: "background" | "manual") => Promise<AndroidSelfUpdateState>;
  readonly installUpdate: () => Promise<AndroidSelfUpdateState>;
  readonly handleAppStateChange: (nextState: "active" | "background" | "inactive") => void;
}

export interface AndroidSelfUpdatePresentation {
  readonly visible: boolean;
  readonly title: string;
  readonly detail: string | undefined;
  readonly footer: string | undefined;
  readonly action: "check" | "install" | "none";
  readonly disabled: boolean;
}

function parseJsonObject(rawJson: string): Record<string, unknown> | null {
  if (!rawJson.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveAndroidUpdateFeedUrl(options: {
  readonly repository?: string | null | undefined;
  readonly feedUrlOverride?: string | null | undefined;
}): string | null {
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
  const slug = options.repository?.trim() ?? "";
  const [owner, repo] = slug.split("/");
  if (
    !GITHUB_SLUG_PATTERN.test(slug) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    return null;
  }
  return `https://github.com/${slug}/releases/download/update-feed/android.json`;
}

export function isAllowedAndroidUpdateDownloadUrl(downloadUrl: string, feedUrl: string): boolean {
  if (!URL.canParse(downloadUrl) || !URL.canParse(feedUrl)) return false;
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

function parseAndroidUpdateFeed(rawJson: string): AndroidUpdateFeedManifest | null {
  return Option.getOrNull(decodeFeedManifest(rawJson));
}

export function parseAndroidNativeUpdateInfo(rawJson: string): AndroidNativeUpdateInfo | null {
  const obj = parseJsonObject(rawJson);
  if (
    !obj ||
    typeof obj.packageName !== "string" ||
    !obj.packageName ||
    typeof obj.versionName !== "string" ||
    typeof obj.versionCode !== "number" ||
    !Number.isInteger(obj.versionCode) ||
    obj.versionCode < 0 ||
    typeof obj.repository !== "string" ||
    typeof obj.canRequestPackageInstalls !== "boolean" ||
    typeof obj.isSelfInstaller !== "boolean"
  ) {
    return null;
  }
  return {
    packageName: obj.packageName,
    versionName: obj.versionName,
    versionCode: obj.versionCode,
    repository: obj.repository,
    ...(typeof obj.feedUrlOverride === "string" && obj.feedUrlOverride
      ? { feedUrlOverride: obj.feedUrlOverride }
      : {}),
    canRequestPackageInstalls: obj.canRequestPackageInstalls,
    isSelfInstaller: obj.isSelfInstaller,
  };
}

export function parseAndroidNativeDownloadResult(rawJson: string): AndroidNativeDownloadResult {
  const obj = parseJsonObject(rawJson);
  if (obj?.ok === true && typeof obj.cachedPath === "string" && obj.cachedPath.length > 0) {
    return { ok: true, cachedPath: obj.cachedPath };
  }
  return {
    ok: false,
    error: typeof obj?.error === "string" && obj.error ? obj.error : "Could not download update.",
  };
}

const VALID_INSTALL_STATUSES = new Set<AndroidNativeInstallResult["status"]>([
  "success",
  "pending-user-action",
  "permission-required",
  "aborted",
  "error",
]);

export function parseAndroidNativeInstallResult(rawJson: string): AndroidNativeInstallResult {
  const obj = parseJsonObject(rawJson);
  if (
    obj &&
    typeof obj.status === "string" &&
    VALID_INSTALL_STATUSES.has(obj.status as AndroidNativeInstallResult["status"])
  ) {
    return {
      status: obj.status as AndroidNativeInstallResult["status"],
      ...(typeof obj.message === "string" && obj.message ? { message: obj.message } : {}),
    };
  }
  return { status: "error", message: "Could not read update install result." };
}

type AvailableAndroidUpdateResult =
  | { readonly kind: "up-to-date" }
  | { readonly kind: "invalid-url" }
  | { readonly kind: "available"; readonly entry: AndroidAppReleaseEntry };

function resolveAvailableAndroidUpdate(
  manifest: AndroidUpdateFeedManifest,
  installed: Pick<AndroidNativeUpdateInfo, "packageName" | "versionCode">,
  feedUrl: string,
): AvailableAndroidUpdateResult {
  const entry = manifest.apps[installed.packageName];
  if (!entry || entry.versionCode <= installed.versionCode) return { kind: "up-to-date" };
  return isAllowedAndroidUpdateDownloadUrl(entry.downloadUrl, feedUrl)
    ? { kind: "available", entry }
    : { kind: "invalid-url" };
}

const fetchManifestEffect = Effect.fn("ForkAndroidUpdate.fetchManifest")(function* (url: string) {
  const nowMs = yield* Clock.currentTimeMillis;
  const separator = url.includes("?") ? "&" : "?";
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.get(`${url}${separator}t=${nowMs}`).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(`Update check failed (HTTP ${response.status}).`);
  }
  return yield* response.text;
});

function defaultFetchManifest(url: string, fetchFn?: typeof globalThis.fetch): Promise<string> {
  const httpLayer = fetchFn
    ? FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)))
    : FetchHttpClient.layer;
  return Effect.runPromise(
    fetchManifestEffect(url).pipe(
      Effect.provide(httpLayer),
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
    ),
  );
}

const formatVersion = (u: AndroidAppReleaseEntry) => `${u.versionName} (${u.versionCode})`;

export function describeAndroidSelfUpdate(
  state: AndroidSelfUpdateState,
): AndroidSelfUpdatePresentation {
  const version = state.update ? formatVersion(state.update) : undefined;
  switch (state.phase) {
    case "disabled":
      return {
        visible: false,
        title: "",
        detail: undefined,
        footer: undefined,
        action: "none",
        disabled: true,
      };
    case "idle":
    case "up-to-date":
      return {
        visible: true,
        title: "Check for updates",
        detail: state.phase === "up-to-date" ? "Up to date" : undefined,
        footer: "Checks fork releases and updates this app in place.",
        action: "check",
        disabled: false,
      };
    case "checking":
      return {
        visible: true,
        title: "Checking for updates…",
        detail: undefined,
        footer: undefined,
        action: "none",
        disabled: true,
      };
    case "available":
      return {
        visible: true,
        title: "Install update",
        detail: version,
        footer: state.cachedPath
          ? "Update downloaded and ready to install."
          : "A newer fork release is available.",
        action: "install",
        disabled: false,
      };
    case "downloading":
      return {
        visible: true,
        title: "Downloading update…",
        detail:
          state.progress === null
            ? undefined
            : `${Math.max(0, Math.min(100, Math.round(state.progress * 100)))}%`,
        footer: version,
        action: "none",
        disabled: true,
      };
    case "installing":
      return {
        visible: true,
        title: "Installing update…",
        detail: version,
        footer: undefined,
        action: "none",
        disabled: true,
      };
    case "permission-required":
      return {
        visible: true,
        title: "Allow app installs",
        detail: version,
        footer: "Turn on Install unknown apps for T3 Code, then return here to finish updating.",
        action: "install",
        disabled: false,
      };
    case "pending-user-action":
      return {
        visible: true,
        title: "Install update",
        detail: version,
        footer: "Confirm the Android update prompt to finish installing.",
        action: "install",
        disabled: false,
      };
    case "installed":
      return {
        visible: true,
        title: "Update installed",
        detail: version,
        footer: "The updated app is ready.",
        action: "none",
        disabled: true,
      };
    case "error":
      return {
        visible: true,
        title: state.update ? "Retry update" : "Check for updates",
        detail: version,
        footer: state.message ?? "Could not update.",
        action: state.update ? "install" : "check",
        disabled: false,
      };
  }
}

const makeState = (
  phase: AndroidSelfUpdatePhase,
  partial: Partial<Omit<AndroidSelfUpdateState, "phase">> = {},
): AndroidSelfUpdateState => ({
  phase,
  update: partial.update ?? null,
  cachedPath: partial.cachedPath ?? null,
  progress: partial.progress ?? null,
  message: partial.message ?? null,
});

const errorMessage = (error: unknown, fallback: string): string =>
  (error instanceof Error && error.message.trim()) || fallback;

export function createAndroidSelfUpdateController(
  adapter: AndroidSelfUpdateAdapter,
): AndroidSelfUpdateController {
  const now = adapter.now ?? Date.now;
  const fetchManifest =
    adapter.fetchManifest ?? ((url: string) => defaultFetchManifest(url, adapter.fetchFn));
  const listeners = new Set<(state: AndroidSelfUpdateState) => void>();

  const readFeedConfig = () => {
    const info = adapter.getUpdateInfo();
    const feedUrl = info ? resolveAndroidUpdateFeedUrl(info) : null;
    return info && feedUrl ? { info, feedUrl } : null;
  };

  let state: AndroidSelfUpdateState = makeState(readFeedConfig() ? "idle" : "disabled");
  let activeTask: Promise<AndroidSelfUpdateState> | null = null;
  let pendingInstall: Promise<AndroidSelfUpdateState> | null = null;
  let resumeInstallOnForeground = false;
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

  const setState = (next: AndroidSelfUpdateState): AndroidSelfUpdateState => {
    state = next;
    for (const listener of listeners) listener(state);
    return state;
  };

  const cachedPathFor = (update: AndroidAppReleaseEntry): string | null =>
    state.update?.versionCode === update.versionCode && state.update.sha256 === update.sha256
      ? state.cachedPath
      : null;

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
            setState(makeState("downloading", { update, progress }));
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
    setState(makeState(cachedPath ? "installing" : "downloading", { update, cachedPath }));

  const runInstall = () => {
    if (pendingInstall) return pendingInstall;
    if (activeTask && state.update) showInstalling(state.update, state.cachedPath);
    const promise = (async () => {
      if (activeTask) await activeTask;
      return runSerialized(performInstall);
    })().finally(() => {
      if (pendingInstall === promise) pendingInstall = null;
    });
    pendingInstall = promise;
    return promise;
  };

  const showChecking = () =>
    setState(makeState("checking", { update: state.update, cachedPath: state.cachedPath }));

  // The phase records what the user waits for, so a request made during silent work makes it visible.
  const performCheck = async (): Promise<AndroidSelfUpdateState> => {
    const config = readFeedConfig();
    if (!config) return setState(makeState("disabled"));
    const fail = (message: string) =>
      state.phase === "checking"
        ? setState(
            makeState("error", { update: state.update, cachedPath: state.cachedPath, message }),
          )
        : state;

    let rawManifest: string;
    try {
      rawManifest = await fetchManifest(config.feedUrl);
    } catch (error) {
      return fail(errorMessage(error, "Could not check for updates."));
    }
    const manifest = parseAndroidUpdateFeed(rawManifest);
    if (!manifest) return fail("Update feed could not be read.");

    const resolved = resolveAvailableAndroidUpdate(manifest, config.info, config.feedUrl);
    if (resolved.kind === "up-to-date") return setState(makeState("up-to-date"));
    if (resolved.kind === "invalid-url") return fail("Update download URL is not allowed.");
    const available = resolved.entry;

    const cachedPath = cachedPathFor(available);
    if (pendingInstall && state.update) return showInstalling(available, cachedPath);

    const isBackground = state.phase !== "checking";
    setState(makeState("available", { update: available, cachedPath }));

    if (
      isBackground &&
      config.info.canRequestPackageInstalls &&
      cachedPath === null &&
      !backgroundPrefetchFailed.has(available.versionCode)
    ) {
      const downloaded = await downloadUpdate(available);
      if (downloaded.ok) return setState({ ...state, cachedPath: downloaded.cachedPath });
      backgroundPrefetchFailed.add(available.versionCode);
    }
    return state;
  };

  const performInstall = async (): Promise<AndroidSelfUpdateState> => {
    const config = readFeedConfig();
    if (!config) return setState(makeState("disabled"));

    let update = state.update;
    let cachedPath = update ? cachedPathFor(update) : null;
    if (!update) {
      showChecking();
      const checked = await performCheck();
      if (checked.phase !== "available" || !checked.update) return checked;
      update = checked.update;
      cachedPath = checked.cachedPath;
    }

    if (!config.info.canRequestPackageInstalls) {
      resumeInstallOnForeground = true;
      setState(makeState("permission-required", { update, cachedPath }));
      adapter.openUnknownAppSourcesSettings();
      return state;
    }
    resumeInstallOnForeground = false;

    if (!cachedPath) {
      setState(makeState("downloading", { update, progress: 0 }));
      const downloaded = await downloadUpdate(update);
      if (!downloaded.ok) {
        return setState(
          makeState("error", {
            update,
            message: downloaded.error || "Could not download the update.",
          }),
        );
      }
      cachedPath = downloaded.cachedPath;
    }

    setState(makeState("installing", { update, cachedPath }));
    if (adapter.flushPendingWrites) {
      await Promise.resolve()
        .then(() => adapter.flushPendingWrites?.())
        .catch(() => undefined);
    }
    const result = await installPackage({
      cachedPath,
      sha256: update.sha256,
      allowUserPrompt: true,
    });
    switch (result.status) {
      case "success":
        return setState(makeState("installed", { update }));
      case "pending-user-action":
        return setState(makeState("pending-user-action", { update, cachedPath }));
      case "permission-required":
        resumeInstallOnForeground = true;
        setState(makeState("permission-required", { update, cachedPath }));
        adapter.openUnknownAppSourcesSettings();
        return state;
      case "aborted":
        return setState(makeState("available", { update, cachedPath }));
      case "error":
        return setState(
          makeState("error", {
            update,
            message: result.message?.trim() || "Could not install the update.",
          }),
        );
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
    installUpdate: () => runInstall(),
    handleAppStateChange: (nextState) => {
      if (nextState !== appState) {
        appState = nextState;
        appStateGeneration += 1;
      }
      if (nextState === "background") {
        backgroundedAtMs = now();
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
            if (result.status === "success") return setState(makeState("installed", { update }));
            return result.status === "error" ? setState({ ...state, cachedPath: null }) : state;
          });
        }
        return;
      }
      if (nextState !== "active") return;
      if (resumeInstallOnForeground && state.phase === "permission-required") {
        if (adapter.getUpdateInfo()?.canRequestPackageInstalls) {
          resumeInstallOnForeground = false;
          void runInstall();
          return;
        }
      }
      const elapsed = backgroundedAtMs === null ? 0 : now() - backgroundedAtMs;
      backgroundedAtMs = null;
      if (elapsed >= FOREGROUND_RECHECK_INTERVAL_MS) {
        void runSerialized(performCheck);
      }
    },
  };
}
