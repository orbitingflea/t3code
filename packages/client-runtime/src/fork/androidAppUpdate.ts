import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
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

export const AndroidAppReleaseEntrySchema = Schema.Struct({
  versionName: Schema.NonEmptyString,
  versionCode: Schema.Int.check(Schema.isGreaterThan(0)),
  releaseTag: Schema.NonEmptyString,
  assetName: Schema.NonEmptyString,
  downloadUrl: Schema.NonEmptyString,
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX_PATTERN)),
  sizeBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type AndroidAppReleaseEntry = typeof AndroidAppReleaseEntrySchema.Type;

export const AndroidUpdateFeedManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  updatedAt: Schema.NonEmptyString,
  commitSha: Schema.optionalKey(Schema.NonEmptyString),
  apps: Schema.Record(Schema.String, AndroidAppReleaseEntrySchema),
});
export type AndroidUpdateFeedManifest = typeof AndroidUpdateFeedManifestSchema.Type;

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

export function parseAndroidUpdateFeed(rawJson: string): AndroidUpdateFeedManifest | null {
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

export function resolveAvailableAndroidUpdate(
  manifest: AndroidUpdateFeedManifest,
  installed: Pick<AndroidNativeUpdateInfo, "packageName" | "versionCode">,
  feedUrl: string,
): AndroidAppReleaseEntry | null {
  const entry = manifest.apps[installed.packageName];
  if (!entry || entry.versionCode <= installed.versionCode) return null;
  return isAllowedAndroidUpdateDownloadUrl(entry.downloadUrl, feedUrl) ? entry : null;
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

function defaultFetchManifest(url: string): Promise<string> {
  return Effect.runPromise(
    fetchManifestEffect(url).pipe(
      Effect.provide(FetchHttpClient.layer),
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

export function createAndroidSelfUpdateController(
  adapter: AndroidSelfUpdateAdapter,
): AndroidSelfUpdateController {
  const now = adapter.now ?? Date.now;
  const fetchManifest = adapter.fetchManifest ?? defaultFetchManifest;
  const listeners = new Set<(state: AndroidSelfUpdateState) => void>();

  const readFeedConfig = () => {
    const info = adapter.getUpdateInfo();
    const feedUrl = info ? resolveAndroidUpdateFeedUrl(info) : null;
    return info && feedUrl ? { info, feedUrl } : null;
  };

  let state: AndroidSelfUpdateState = makeState(readFeedConfig() ? "idle" : "disabled");
  let inFlight: Promise<AndroidSelfUpdateState> | null = null;
  let resumeInstallOnForeground = false;
  let backgroundedAtMs: number | null = null;
  const backgroundPrefetchFailed = new Set<number>();
  const backgroundInstallAttempted = new Set<number>();

  const setState = (next: AndroidSelfUpdateState): AndroidSelfUpdateState => {
    state = next;
    for (const listener of listeners) listener(state);
    return state;
  };

  const cachedPathFor = (update: AndroidAppReleaseEntry): string | null =>
    state.update?.versionCode === update.versionCode && state.update.sha256 === update.sha256
      ? state.cachedPath
      : null;

  const serialize = (fn: () => Promise<AndroidSelfUpdateState>) => {
    if (inFlight) return inFlight;
    const promise = fn().finally(() => {
      if (inFlight === promise) inFlight = null;
    });
    inFlight = promise;
    return promise;
  };

  const performCheck = async (mode: "background" | "manual"): Promise<AndroidSelfUpdateState> => {
    const config = readFeedConfig();
    if (!config) return setState(makeState("disabled"));
    const previous = state;
    if (mode === "manual") {
      setState(makeState("checking", { update: previous.update, cachedPath: previous.cachedPath }));
    }

    let rawManifest: string;
    try {
      rawManifest = await fetchManifest(config.feedUrl);
    } catch (error) {
      if (mode === "background") return previous;
      const message =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Could not check for updates.";
      return setState(
        makeState("error", { update: previous.update, cachedPath: previous.cachedPath, message }),
      );
    }

    const manifest = parseAndroidUpdateFeed(rawManifest);
    if (!manifest) {
      return mode === "background"
        ? previous
        : setState(
            makeState("error", {
              update: previous.update,
              message: "Update feed could not be read.",
            }),
          );
    }

    const available = resolveAvailableAndroidUpdate(manifest, config.info, config.feedUrl);
    if (!available) return setState(makeState("up-to-date"));

    let cachedPath = cachedPathFor(available);
    setState(makeState("available", { update: available, cachedPath }));

    if (
      mode === "background" &&
      config.info.canRequestPackageInstalls &&
      cachedPath === null &&
      !backgroundPrefetchFailed.has(available.versionCode)
    ) {
      const downloaded = await adapter.downloadApk(
        {
          url: available.downloadUrl,
          sha256: available.sha256,
          versionCode: available.versionCode,
        },
        () => {},
      );
      if (downloaded.ok) {
        cachedPath = downloaded.cachedPath;
        return setState(makeState("available", { update: available, cachedPath }));
      }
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
      const checked = await performCheck("manual");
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
      const downloaded = await adapter.downloadApk(
        { url: update.downloadUrl, sha256: update.sha256, versionCode: update.versionCode },
        (progress) => {
          if (state.phase === "downloading" && state.update?.versionCode === update.versionCode) {
            setState(makeState("downloading", { update, progress }));
          }
        },
      );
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
    const result = await adapter.installApk({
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
            cachedPath,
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
    checkForUpdates: (mode) => serialize(() => performCheck(mode)),
    installUpdate: () => serialize(performInstall),
    handleAppStateChange: (nextState) => {
      if (nextState === "background") {
        backgroundedAtMs = now();
        const config = readFeedConfig();
        if (
          !inFlight &&
          state.phase === "available" &&
          state.update &&
          state.cachedPath &&
          config?.info.canRequestPackageInstalls &&
          config.info.isSelfInstaller &&
          !backgroundInstallAttempted.has(state.update.versionCode)
        ) {
          const { update, cachedPath } = state;
          backgroundInstallAttempted.add(update.versionCode);
          void serialize(async () => {
            const result = await adapter.installApk({
              cachedPath,
              sha256: update.sha256,
              allowUserPrompt: false,
            });
            return result.status === "success"
              ? setState(makeState("installed", { update }))
              : state;
          });
        }
        return;
      }
      if (nextState !== "active") return;
      if (resumeInstallOnForeground && state.phase === "permission-required") {
        if (adapter.getUpdateInfo()?.canRequestPackageInstalls) {
          resumeInstallOnForeground = false;
          void serialize(performInstall);
          return;
        }
      }
      const elapsed = backgroundedAtMs === null ? 0 : now() - backgroundedAtMs;
      backgroundedAtMs = null;
      if (elapsed >= FOREGROUND_RECHECK_INTERVAL_MS) {
        void serialize(() => performCheck("background"));
      }
    },
  };
}
