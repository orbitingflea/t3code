import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
} from "@t3tools/contracts/environmentHttp";
import type { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import * as ServerConfig from "../../config.ts";
import * as CodeServerManager from "./CodeServerManager.ts";
import {
  BUILTIN_PROXY_STATUS_PATH,
  isBlockedPortProxyPath,
  parseBlockedPorts,
  parsePortProxyRequest,
  parseVscodeRequest,
  PORT_PROXY_PREFIX,
  stripProxyTicketFromSearch,
  WEB_VSCODE_PREFIX,
} from "./proxyPolicy.ts";
import { isWebSocketUpgrade, proxyHttp, proxyWebSocket, servedPortOf } from "./proxyTransport.ts";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character] ?? character);

const unavailableResponse = (
  request: HttpServerRequest.HttpServerRequest,
  title: string,
  message: string,
) => {
  const accept = request.headers.accept?.toLowerCase() ?? "";
  if (accept.includes("text/html")) {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
    return HttpServerResponse.text(html, {
      status: 503,
      contentType: "text/html; charset=utf-8",
      headers: { ...NO_STORE_HEADERS, "x-content-type-options": "nosniff" },
    });
  }
  return HttpServerResponse.text(message, {
    status: 503,
    headers: { ...NO_STORE_HEADERS, "x-content-type-options": "nosniff" },
  });
};

const authenticateRequest = Effect.fnUntraced(function* (
  requiredScope: AuthEnvironmentScope,
  options: { readonly allowTicket: boolean },
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const authEffect = options.allowTicket
    ? auth.authenticateWebSocketUpgrade(request, "media")
    : auth.authenticateHttpRequest(request);
  const session = yield* authEffect.pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  return session;
});

const toNoStoreResponse = (
  error: EnvironmentAuthInvalidError | EnvironmentScopeRequiredError | EnvironmentInternalError,
) =>
  HttpServerRespondable.toResponse(error).pipe(
    Effect.map((response) => HttpServerResponse.setHeaders(response, NO_STORE_HEADERS)),
  );

const respondAuthErrors = <R>(
  effect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    EnvironmentAuthInvalidError | EnvironmentScopeRequiredError | EnvironmentInternalError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: toNoStoreResponse,
      EnvironmentScopeRequiredError: toNoStoreResponse,
      EnvironmentInternalError: toNoStoreResponse,
    }),
  );

const awaitSessionInvalidation = (
  sessions: SessionStore.SessionStore["Service"],
  session: EnvironmentAuth.AuthenticatedSession,
): Effect.Effect<void> =>
  sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint).pipe(
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );

const statusHandler = (manager: CodeServerManager.CodeServerManagerShape) =>
  respondAuthErrors(
    Effect.gen(function* () {
      yield* authenticateRequest(AuthOrchestrationReadScope, { allowTicket: false });
      const status = yield* manager.status;
      return HttpServerResponse.jsonUnsafe(status, { status: 200, headers: NO_STORE_HEADERS });
    }),
  );

const portProxyHandler = respondAuthErrors(
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const session = yield* authenticateRequest(AuthOrchestrationOperateScope, {
      allowTicket: true,
    });
    const parsed = parsePortProxyRequest(request.url);
    if (parsed._tag === "InvalidPort") {
      return HttpServerResponse.text("Not Found", { status: 404, headers: NO_STORE_HEADERS });
    }
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    const blockedPorts = parseBlockedPorts(env.T3CODE_PORT_PROXY_BLOCKED_PORTS);
    const servedPort = servedPortOf(request);
    if (
      (config.port > 0 && parsed.port === config.port) ||
      (servedPort !== undefined && parsed.port === servedPort) ||
      blockedPorts.has(parsed.port)
    ) {
      return HttpServerResponse.text("Forbidden", { status: 403, headers: NO_STORE_HEADERS });
    }
    if (parsed._tag === "RedirectSlash") {
      return HttpServerResponse.redirect(parsed.location, {
        status: 302,
        headers: NO_STORE_HEADERS,
      });
    }
    if (isBlockedPortProxyPath(parsed.upstreamPath)) {
      return HttpServerResponse.text("Forbidden", { status: 403, headers: NO_STORE_HEADERS });
    }
    const sessions = yield* SessionStore.SessionStore;
    const invalidated = awaitSessionInvalidation(sessions, session);
    const search = stripProxyTicketFromSearch(parsed.search);
    const upstreamUrl = `http://127.0.0.1:${parsed.port}${parsed.upstreamPath}${search}`;
    if (isWebSocketUpgrade(request)) {
      return yield* proxyWebSocket(request, { upstreamUrl, invalidated });
    }
    return yield* proxyHttp(request, {
      upstreamUrl,
      mountPrefix: `${PORT_PROXY_PREFIX}/${parsed.port}`,
      invalidated,
    });
  }),
);

const vscodeProxyHandler = (manager: CodeServerManager.CodeServerManagerShape) =>
  respondAuthErrors(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = yield* authenticateRequest(AuthOrchestrationOperateScope, {
        allowTicket: true,
      });
      const parsed = parseVscodeRequest(request.url);
      if (parsed._tag === "NotMatched") {
        return HttpServerResponse.text("Not Found", { status: 404, headers: NO_STORE_HEADERS });
      }
      if (parsed._tag === "RedirectSlash") {
        return HttpServerResponse.redirect(parsed.location, {
          status: 302,
          headers: NO_STORE_HEADERS,
        });
      }
      const upstreamBase = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.map((baseUrl) => ({ _tag: "Ready" as const, baseUrl })),
        Effect.catchTags({
          CodeServerNotInstalledError: (error) =>
            Effect.succeed({
              _tag: "Unavailable" as const,
              title: "VS Code Server Not Installed",
              message: error.message,
            }),
          CodeServerUpstreamInvalidError: (error) =>
            Effect.succeed({
              _tag: "Unavailable" as const,
              title: "VS Code Upstream Misconfigured",
              message: error.message,
            }),
          CodeServerStartError: (error) =>
            Effect.succeed({
              _tag: "Unavailable" as const,
              title: "VS Code Server Unavailable",
              message: error.message,
            }),
        }),
      );
      if (upstreamBase._tag === "Unavailable") {
        return unavailableResponse(request, upstreamBase.title, upstreamBase.message);
      }
      const sessions = yield* SessionStore.SessionStore;
      const invalidated = awaitSessionInvalidation(sessions, session);
      const search = stripProxyTicketFromSearch(parsed.search);
      const upstreamUrl = `${upstreamBase.baseUrl}${parsed.upstreamPath}${search}`;
      if (isWebSocketUpgrade(request)) {
        return yield* proxyWebSocket(request, { upstreamUrl, invalidated });
      }
      return yield* proxyHttp(request, {
        upstreamUrl,
        mountPrefix: WEB_VSCODE_PREFIX,
        invalidated,
      });
    }),
  );

export const layerRoutesWithManager = (manager: CodeServerManager.CodeServerManagerShape) =>
  Layer.mergeAll(
    HttpRouter.add("GET", BUILTIN_PROXY_STATUS_PATH, statusHandler(manager)),
    HttpRouter.add("*", `${PORT_PROXY_PREFIX}/*`, portProxyHandler),
    HttpRouter.add("*", `${WEB_VSCODE_PREFIX}/*`, vscodeProxyHandler(manager)),
  );

export const layer = Layer.unwrap(
  Effect.map(CodeServerManager.CodeServerManager, layerRoutesWithManager),
).pipe(Layer.provide(CodeServerManager.layer.pipe(Layer.provide(NetService.layer))));
