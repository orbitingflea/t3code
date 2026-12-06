import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

const SSH_AUTHORIZED_KEYS_PATH_ENV = "T3CODE_SSH_AUTHORIZED_KEYS_PATH";
const SSH_AUTH_EMAIL_HEADER_ENV = "T3CODE_SSH_AUTH_EMAIL_HEADER";
const WEB_VSCODE_URL_ENV = "T3CODE_WEB_VSCODE_URL";

const DEFAULT_AUTH_EMAIL_HEADER = "x-auth-email";
const LOCAL_OWNER_KEY = "local";

const VALID_HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const VALID_EMAIL_PATTERN =
  /^[^\s@<>(),;:"\\[\]\u0000-\u001f\u007f]+@[^\s@<>(),;:"\\[\]\u0000-\u001f\u007f]+$/;
const MAX_EMAIL_LENGTH = 254;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const TRUSTED_LOOPBACK_PEER_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export interface SshIdentitiesConfig {
  readonly authorizedKeysPath: string;
  readonly authEmailHeader: string;
  readonly webEditorUrl: string | null;
}

export interface ResolvedSshOwner {
  readonly ownerKey: string;
  readonly ownerEmail: string | null;
}

function expandHomePrefix(rawPath: string, homeDirectory: string, path: Path.Path): string {
  if (rawPath === "~") return homeDirectory;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDirectory, rawPath.slice(2));
  }
  return rawPath;
}

function parseWebEditorUrl(raw: string | undefined): {
  readonly value: string | null;
  readonly invalid: boolean;
} {
  if (raw === undefined) return { value: null, invalid: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { value: null, invalid: false };
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return { value: null, invalid: true };

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return { value: trimmed, invalid: false };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { value: parsed.toString(), invalid: false };
    }
    return { value: null, invalid: true };
  } catch {
    return { value: null, invalid: true };
  }
}

export const readSshIdentitiesConfig = Effect.fn("ForkSshIdentitiesConfig.read")(function* () {
  const env = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;

  const rawAuthorizedKeysPath = env[SSH_AUTHORIZED_KEYS_PATH_ENV]?.trim();
  const authorizedKeysPath =
    rawAuthorizedKeysPath !== undefined && rawAuthorizedKeysPath.length > 0
      ? path.resolve(expandHomePrefix(rawAuthorizedKeysPath, homeDirectory, path))
      : path.join(homeDirectory, ".ssh", "authorized_keys");

  const rawAuthEmailHeader = env[SSH_AUTH_EMAIL_HEADER_ENV]?.trim().toLowerCase();
  let authEmailHeader = DEFAULT_AUTH_EMAIL_HEADER;
  if (rawAuthEmailHeader !== undefined && rawAuthEmailHeader.length > 0) {
    if (VALID_HTTP_HEADER_NAME.test(rawAuthEmailHeader)) {
      authEmailHeader = rawAuthEmailHeader;
    } else {
      yield* Effect.logWarning(`Ignoring invalid ${SSH_AUTH_EMAIL_HEADER_ENV}.`);
    }
  }

  const parsedWebEditorUrl = parseWebEditorUrl(env[WEB_VSCODE_URL_ENV]);
  if (parsedWebEditorUrl.invalid) {
    yield* Effect.logWarning(`Ignoring invalid ${WEB_VSCODE_URL_ENV}.`);
  }

  return {
    authorizedKeysPath,
    authEmailHeader,
    webEditorUrl: parsedWebEditorUrl.value,
  } satisfies SshIdentitiesConfig;
});

function readPeerRemoteAddress(source: unknown): string | undefined {
  if (!source || typeof source !== "object") {
    return undefined;
  }
  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: {
      readonly remoteAddress?: string | null;
    };
  };
  const raw = candidate.socket?.remoteAddress ?? candidate.remoteAddress;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTrustedLoopbackPeer(request: HttpServerRequest.HttpServerRequest): boolean {
  const remoteAddress = readPeerRemoteAddress(request.source);
  if (remoteAddress === undefined) return false;
  return TRUSTED_LOOPBACK_PEER_ADDRESSES.has(remoteAddress.toLowerCase());
}

function normalizeOwnerEmail(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > MAX_EMAIL_LENGTH) {
    return null;
  }
  if (!VALID_EMAIL_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

export function resolveOwnerFromRequest(
  request: HttpServerRequest.HttpServerRequest,
  authEmailHeader: string,
): ResolvedSshOwner {
  if (!isTrustedLoopbackPeer(request)) {
    return { ownerKey: LOCAL_OWNER_KEY, ownerEmail: null };
  }
  const email = normalizeOwnerEmail(request.headers[authEmailHeader.toLowerCase()]);
  if (email === null) {
    return { ownerKey: LOCAL_OWNER_KEY, ownerEmail: null };
  }
  return {
    ownerKey: `email:${email}`,
    ownerEmail: email,
  };
}
