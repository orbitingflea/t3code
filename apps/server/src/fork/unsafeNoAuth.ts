import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type { SessionCredentialError } from "../auth/SessionStore.ts";

const UNSAFE_NO_AUTH_ENV = "T3CODE_UNSAFE_NO_AUTH";
const UNSAFE_NO_AUTH_REQUIRE_HEADER_ENV = "T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER";

const VALID_HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const DISALLOWED_REQUIRED_HEADERS = new Set(["authorization", "dpop"]);
const TRUSTED_LOOPBACK_PEER_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** The session `T3CODE_UNSAFE_NO_AUTH` grants. */
const UNSAFE_NO_AUTH_SESSION_ID = AuthSessionId.make("unsafe-no-auth");

export const UNSAFE_NO_AUTH_SESSION: AuthenticatedSession & { readonly audience?: undefined } = {
  sessionId: UNSAFE_NO_AUTH_SESSION_ID,
  subject: "unsafe-no-auth",
  method: "browser-session-cookie",
  scopes: AuthStandardClientScopes,
};

/** The unsafe no-auth session has no stored row in SessionStore, so it never invalidates. */
export const isUnsafeNoAuthSession = (sessionId: AuthSessionId) =>
  sessionId === UNSAFE_NO_AUTH_SESSION_ID;

export type UnsafeNoAuthPolicy =
  | { readonly mode: "disabled" }
  | { readonly mode: "unrestricted" }
  | { readonly mode: "require-header"; readonly headerName: string };

export function resolveUnsafeNoAuthPolicy(
  env: Readonly<Record<string, string | undefined>>,
): UnsafeNoAuthPolicy {
  if (env[UNSAFE_NO_AUTH_ENV] !== "1") {
    return { mode: "disabled" };
  }
  const rawRequireHeader = env[UNSAFE_NO_AUTH_REQUIRE_HEADER_ENV];
  if (rawRequireHeader === undefined) {
    return { mode: "unrestricted" };
  }
  const headerName = rawRequireHeader.trim().toLowerCase();
  if (!VALID_HTTP_HEADER_NAME.test(headerName) || DISALLOWED_REQUIRED_HEADERS.has(headerName)) {
    return { mode: "disabled" };
  }
  return { mode: "require-header", headerName };
}

export const readUnsafeNoAuthPolicy = Effect.fn("ForkUnsafeNoAuth.readPolicy")(function* () {
  const env = yield* HostProcess.Environment;
  const policy = resolveUnsafeNoAuthPolicy(env);
  if (
    env[UNSAFE_NO_AUTH_ENV] === "1" &&
    env[UNSAFE_NO_AUTH_REQUIRE_HEADER_ENV] !== undefined &&
    policy.mode === "disabled"
  ) {
    yield* Effect.logWarning(
      `Invalid ${UNSAFE_NO_AUTH_REQUIRE_HEADER_ENV}; disabling ${UNSAFE_NO_AUTH_ENV}.`,
    );
  }
  return policy;
});

/** The session has no stored row, so its own WebSocket ticket fails as an unknown session. */
export const isUnsafeNoAuthTicketError = (
  policy: UnsafeNoAuthPolicy,
  error: SessionCredentialError,
) =>
  policy.mode !== "disabled" &&
  error._tag === "UnknownWebSocketSessionError" &&
  isUnsafeNoAuthSession(error.sessionId);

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

export function isTrustedLoopbackPeer(request: HttpServerRequest.HttpServerRequest): boolean {
  const remoteAddress = readPeerRemoteAddress(request.source);
  if (remoteAddress === undefined) return false;
  return TRUSTED_LOOPBACK_PEER_ADDRESSES.has(remoteAddress.toLowerCase());
}

export function allowsUnsafeNoAuthRequest(
  policy: UnsafeNoAuthPolicy,
  request: HttpServerRequest.HttpServerRequest,
): boolean {
  switch (policy.mode) {
    case "disabled":
      return false;
    case "unrestricted":
      return true;
    case "require-header": {
      if (!isTrustedLoopbackPeer(request)) {
        return false;
      }
      if (request.headers["authorization"] !== undefined || request.headers["dpop"] !== undefined) {
        return false;
      }
      const headerValue = request.headers[policy.headerName];
      return typeof headerValue === "string" && headerValue.trim().length > 0;
    }
  }
}
