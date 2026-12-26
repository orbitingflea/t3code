import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isPosixAbsolutePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readPreparedConnection } from "~/state/session";

interface SshPublicKeyRecord {
  readonly keyType: string;
  readonly keyData: string;
  readonly fingerprint: string;
  readonly comment: string | null;
}

interface SshGitHubIdentityEntry {
  readonly id: string;
  readonly kind: "github";
  readonly username: string;
  readonly keys: ReadonlyArray<SshPublicKeyRecord>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSyncedAt: string;
}

interface SshPublicKeyIdentityEntry {
  readonly id: string;
  readonly kind: "public-key";
  readonly label: string | null;
  readonly key: SshPublicKeyRecord;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type SshIdentityEntry = SshGitHubIdentityEntry | SshPublicKeyIdentityEntry;

export type SshIdentityErrorCode =
  | "invalid_request"
  | "invalid_username"
  | "github_not_found"
  | "github_no_keys"
  | "github_fetch_failed"
  | "private_key_rejected"
  | "invalid_public_key"
  | "duplicate"
  | "not_found";

interface SshIdentitiesSnapshot {
  readonly ownerEmail: string | null;
  readonly webEditorUrl: string | null;
  readonly entries: ReadonlyArray<SshIdentityEntry>;
}

export interface BuiltinProxyStatus {
  readonly webVscodeAvailable: boolean;
  readonly webVscodePath: string;
}

type FetchSshIdentitiesResult =
  | { readonly status: "ok"; readonly data: SshIdentitiesSnapshot }
  | { readonly status: "unsupported" }
  | { readonly status: "error"; readonly message: string };

type MutateSshIdentityResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: SshIdentityErrorCode | "network_error";
    };

const SSH_IDENTITIES_PATH = "/api/ssh-identities";
const SSH_IDENTITIES_GITHUB_PATH = "/api/ssh-identities/github";
const SSH_IDENTITIES_PUBLIC_KEY_PATH = "/api/ssh-identities/public-key";
const BUILTIN_PROXY_STATUS_PATH = "/api/builtin-proxy/status";

const KNOWN_ERROR_CODES = new Set<string>([
  "invalid_request",
  "invalid_username",
  "github_not_found",
  "github_no_keys",
  "github_fetch_failed",
  "private_key_rejected",
  "invalid_public_key",
  "duplicate",
  "not_found",
]);

function resolveEnvironmentEndpointUrl(environmentId: EnvironmentId, path: string): string {
  const prepared = readPreparedConnection(environmentId);
  const baseUrl =
    prepared?.httpBaseUrl ?? (typeof window !== "undefined" ? window.location.origin : "");
  if (baseUrl.length === 0) return path;
  try {
    return new URL(path, baseUrl).toString();
  } catch {
    return path;
  }
}

async function createDpopHeader(
  method: "GET" | "POST" | "DELETE",
  url: string,
  accessToken: string,
): Promise<string | null> {
  try {
    return await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
        Effect.flatMap((context) =>
          Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner).pipe(
            Effect.flatMap((signer) =>
              Option.isSome(signer)
                ? signer.value.createProof({ method, url, accessToken })
                : Effect.succeed<string | null>(null),
            ),
            Effect.provide(context),
          ),
        ),
      ),
    );
  } catch {
    return null;
  }
}

async function authorizedEnvironmentFetch(
  environmentId: EnvironmentId,
  path: string,
  init: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly body?: string;
  },
): Promise<Response> {
  const prepared = readPreparedConnection(environmentId);
  const url = resolveEnvironmentEndpointUrl(environmentId, path);
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  const auth = prepared?.httpAuthorization ?? null;
  let credentials: RequestCredentials | undefined;
  if (auth === null) {
    credentials = "include";
  } else if (auth._tag === "Bearer") {
    headers.authorization = `Bearer ${auth.token}`;
  } else if (auth._tag === "Dpop") {
    const proof = await createDpopHeader(init.method, url, auth.accessToken);
    if (proof !== null) {
      headers.authorization = `DPoP ${auth.accessToken}`;
      headers.dpop = proof;
    }
  }

  return globalThis.fetch(url, {
    method: init.method,
    headers,
    cache: "no-store",
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
  });
}

async function readJsonSafely(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("json")) {
    return null;
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function parseErrorPayload(payload: unknown): {
  readonly code: SshIdentityErrorCode | "network_error";
  readonly message: string;
} {
  if (payload && typeof payload === "object") {
    const candidate = payload as { readonly code?: unknown; readonly message?: unknown };
    const code =
      typeof candidate.code === "string" && KNOWN_ERROR_CODES.has(candidate.code)
        ? (candidate.code as SshIdentityErrorCode)
        : "network_error";
    const message = typeof candidate.message === "string" ? candidate.message : "";
    return { code, message };
  }
  return { code: "network_error", message: "" };
}

function isSshPublicKeyRecord(value: unknown): value is SshPublicKeyRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.keyType === "string" &&
    typeof record.keyData === "string" &&
    typeof record.fingerprint === "string" &&
    (record.comment === null || typeof record.comment === "string")
  );
}

function isSshIdentityEntry(value: unknown): value is SshIdentityEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string") return false;
  if (entry.kind === "github") {
    return (
      typeof entry.username === "string" &&
      Array.isArray(entry.keys) &&
      entry.keys.every(isSshPublicKeyRecord)
    );
  }
  if (entry.kind === "public-key") {
    return (
      (entry.label === null || typeof entry.label === "string") && isSshPublicKeyRecord(entry.key)
    );
  }
  return false;
}

export async function fetchSshIdentities(
  environmentId: EnvironmentId,
): Promise<FetchSshIdentitiesResult> {
  try {
    const response = await authorizedEnvironmentFetch(environmentId, SSH_IDENTITIES_PATH, {
      method: "GET",
    });
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { status: "unsupported" };
    }
    const payload = await readJsonSafely(response);
    if (!response.ok) {
      const error = parseErrorPayload(payload);
      return {
        status: "error",
        message: error.message || `HTTP ${response.status}`,
      };
    }
    if (!payload || typeof payload !== "object") {
      return { status: "unsupported" };
    }
    const body = payload as Record<string, unknown>;
    if (!Array.isArray(body.entries)) {
      return { status: "unsupported" };
    }
    const entries = body.entries.filter(isSshIdentityEntry);
    return {
      status: "ok",
      data: {
        ownerEmail: typeof body.ownerEmail === "string" ? body.ownerEmail : null,
        webEditorUrl: typeof body.webEditorUrl === "string" ? body.webEditorUrl : null,
        entries,
      },
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function fetchBuiltinProxyStatus(
  environmentId: EnvironmentId,
): Promise<BuiltinProxyStatus | null> {
  try {
    const response = await authorizedEnvironmentFetch(environmentId, BUILTIN_PROXY_STATUS_PATH, {
      method: "GET",
    });
    if (!response.ok) return null;
    const payload = await readJsonSafely(response);
    if (!payload || typeof payload !== "object") return null;
    const body = payload as Record<string, unknown>;
    if (typeof body.webVscodeAvailable !== "boolean" || typeof body.webVscodePath !== "string") {
      return null;
    }
    return {
      webVscodeAvailable: body.webVscodeAvailable,
      webVscodePath: body.webVscodePath,
    };
  } catch {
    return null;
  }
}

export async function addGitHubSshIdentity(
  environmentId: EnvironmentId,
  username: string,
): Promise<MutateSshIdentityResult<SshGitHubIdentityEntry>> {
  try {
    const response = await authorizedEnvironmentFetch(environmentId, SSH_IDENTITIES_GITHUB_PATH, {
      method: "POST",
      body: JSON.stringify({ username }),
    });
    const payload = await readJsonSafely(response);
    if (!response.ok) {
      const error = parseErrorPayload(payload);
      return { ok: false, code: error.code };
    }
    const entry =
      payload && typeof payload === "object"
        ? (payload as { readonly entry?: unknown }).entry
        : null;
    if (!isSshIdentityEntry(entry) || entry.kind !== "github") {
      return { ok: false, code: "network_error" };
    }
    return { ok: true, value: entry };
  } catch {
    return { ok: false, code: "network_error" };
  }
}

export async function addPublicKeySshIdentity(
  environmentId: EnvironmentId,
  publicKey: string,
  label?: string | null,
): Promise<MutateSshIdentityResult<SshPublicKeyIdentityEntry>> {
  try {
    const response = await authorizedEnvironmentFetch(
      environmentId,
      SSH_IDENTITIES_PUBLIC_KEY_PATH,
      {
        method: "POST",
        body: JSON.stringify(label ? { publicKey, label } : { publicKey }),
      },
    );
    const payload = await readJsonSafely(response);
    if (!response.ok) {
      const error = parseErrorPayload(payload);
      return { ok: false, code: error.code };
    }
    const entry =
      payload && typeof payload === "object"
        ? (payload as { readonly entry?: unknown }).entry
        : null;
    if (!isSshIdentityEntry(entry) || entry.kind !== "public-key") {
      return { ok: false, code: "network_error" };
    }
    return { ok: true, value: entry };
  } catch {
    return { ok: false, code: "network_error" };
  }
}

export async function deleteSshIdentity(
  environmentId: EnvironmentId,
  id: string,
): Promise<boolean> {
  try {
    const response = await authorizedEnvironmentFetch(
      environmentId,
      `${SSH_IDENTITIES_PATH}/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return response.ok;
  } catch {
    return false;
  }
}

function resolveMaybeRelativeUrl(rawUrl: string, httpBaseUrl: string | null): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (httpBaseUrl !== null && httpBaseUrl.length > 0) {
      try {
        return new URL(trimmed, httpBaseUrl).toString();
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveWebVscodeBaseUrl(input: {
  readonly webEditorUrl: string | null;
  readonly builtinProxy: BuiltinProxyStatus | null;
  readonly httpBaseUrl: string | null;
}): string | null {
  if (input.webEditorUrl !== null) {
    const explicit = resolveMaybeRelativeUrl(input.webEditorUrl, input.httpBaseUrl);
    if (explicit !== null) return explicit;
  }
  if (input.builtinProxy?.webVscodeAvailable) {
    return resolveMaybeRelativeUrl(input.builtinProxy.webVscodePath, input.httpBaseUrl);
  }
  return null;
}

function parentFolderForFilePath(filePath: string): string | null {
  const isPosix = isPosixAbsolutePath(filePath);
  const trimmed = filePath.replace(isPosix ? /\/+$/ : /[/\\]+$/, "");
  const separatorIndex = isPosix
    ? trimmed.lastIndexOf("/")
    : Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (separatorIndex < 0) return null;
  if (separatorIndex === 0) return trimmed.slice(0, 1);
  const parent = trimmed.slice(0, separatorIndex);
  return /^\/?[a-zA-Z]:$/.test(parent) ? `${parent}${trimmed[separatorIndex]}` : parent;
}

export function buildWebVscodeFolderUrl(
  baseUrl: string,
  cwd: string | null,
  isFile = false,
): string {
  const folder = cwd && isFile ? parentFolderForFilePath(cwd) : cwd;
  if (!folder || folder.length === 0) return baseUrl;
  const separator = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${separator}folder=${encodeURIComponent(folder)}`;
}

export function openWebVscodeTab(baseUrl: string, cwd: string | null, isFile = false): boolean {
  const url = buildWebVscodeFolderUrl(baseUrl, cwd, isFile);
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (bridge !== undefined) {
    void bridge.openExternal(url);
    return true;
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}
