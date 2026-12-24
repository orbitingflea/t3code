import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { UNSAFE_NO_AUTH_SESSION, resolveUnsafeNoAuthPolicy } from "./unsafeNoAuth.ts";

const TEST_SERVER_PORT = 13_773;

type AuthRequest = Parameters<
  EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
>[0];

const layerEnvironmentAuth = (env: Readonly<Record<string, string | undefined>>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(Layer.succeed(HostProcess.Environment, env)),
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return {
            ...config,
            port: TEST_SERVER_PORT,
          } satisfies ServerConfig.ServerConfig["Service"];
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-unsafe-auth-test-" })),
      ),
    ),
  );

const makeRequest = (input?: {
  readonly cookies?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly remoteAddress?: string;
  readonly directRemoteAddress?: string;
  readonly url?: string;
}): AuthRequest =>
  ({
    cookies: input?.cookies ?? {},
    headers: input?.headers ?? {},
    ...(input?.url !== undefined ? { url: input.url } : {}),
    ...(input?.remoteAddress !== undefined
      ? { source: { socket: { remoteAddress: input.remoteAddress } } }
      : input?.directRemoteAddress !== undefined
        ? { source: { remoteAddress: input.directRemoteAddress } }
        : {}),
  }) as unknown as AuthRequest;

const expectAuthErrorTag = (
  effect: Effect.Effect<
    unknown,
    EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError
  >,
  expectedTag: "ServerAuthMissingCredentialError" | "ServerAuthInvalidCredentialError",
) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
      expect(failure?._tag).toBe("Fail");
      if (failure?._tag === "Fail") {
        expect((failure.error as { readonly _tag?: string })._tag).toBe(expectedTag);
      }
    }
  });

it.each([
  {
    name: "disabled when T3CODE_UNSAFE_NO_AUTH is unset",
    env: {},
    expected: { mode: "disabled" },
  },
  {
    name: "disabled when T3CODE_UNSAFE_NO_AUTH is not 1",
    env: { T3CODE_UNSAFE_NO_AUTH: "true", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth-email" },
    expected: { mode: "disabled" },
  },
  {
    name: "unrestricted when require-header env var is unset",
    env: { T3CODE_UNSAFE_NO_AUTH: "1" },
    expected: { mode: "unrestricted" },
  },
  {
    name: "require-header trims and lowercases valid header names",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "  X-Auth-Email  " },
    expected: { mode: "require-header", headerName: "x-auth-email" },
  },
  {
    name: "fails closed on empty header name",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "" },
    expected: { mode: "disabled" },
  },
  {
    name: "fails closed on whitespace-only header name",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "   " },
    expected: { mode: "disabled" },
  },
  {
    name: "fails closed on header name with spaces",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth email" },
    expected: { mode: "disabled" },
  },
  {
    name: "fails closed on header name with colon",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth:email" },
    expected: { mode: "disabled" },
  },
  {
    name: "fails closed on authorization header name",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "Authorization" },
    expected: { mode: "disabled" },
  },
  {
    name: "fails closed on dpop header name",
    env: { T3CODE_UNSAFE_NO_AUTH: "1", T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "DPoP" },
    expected: { mode: "disabled" },
  },
])("resolveUnsafeNoAuthPolicy: $name", ({ env, expected }) => {
  expect(resolveUnsafeNoAuthPolicy(env)).toEqual(expected);
});

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))("unsafeNoAuth", (it) => {
  it.effect(
    "unrestricted mode authenticates requests without credentials, falls back on invalid credentials, and never ends that session",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const request = makeRequest();
        const session = yield* serverAuth.authenticateHttpRequest(request);
        const invalidCredSession = yield* serverAuth.authenticateHttpRequest(
          makeRequest({ headers: { authorization: "Bearer invalid-token" } }),
        );
        const ticket = yield* serverAuth.issueWebSocketTicket(session);
        const websocketSession = yield* serverAuth.authenticateWebSocketUpgrade(
          makeRequest({
            url: `/?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`,
          }),
          "rpc",
        );

        expect(session.subject).toBe("unsafe-no-auth");
        expect(session.scopes).toEqual(AuthStandardClientScopes);
        expect(invalidCredSession).toEqual(session);
        expect(websocketSession).toEqual(session);

        const issued = yield* serverAuth.issueSession({ subject: "real-client" });
        const realSession = yield* serverAuth.authenticateHttpRequest(
          makeRequest({ headers: { authorization: `Bearer ${issued.token}` } }),
        );
        expect(realSession.sessionId).toBe(issued.sessionId);

        const unsafeInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(session.sessionId)
          .pipe(
            Effect.exit,
            Effect.andThen(Deferred.succeed(unsafeInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const control = yield* sessions.issue({ subject: "control" });
        yield* sessions.revoke(control.sessionId);
        yield* sessions.awaitInvalidation(control.sessionId);
        expect(yield* Deferred.isDone(unsafeInvalidated)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(layerEnvironmentAuth({ T3CODE_UNSAFE_NO_AUTH: "1" }))),
  );

  it.effect(
    "require-header mode allows loopback requests with non-empty header and stale cookies, while preserving real T3 credentials",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        for (const request of [
          makeRequest({
            remoteAddress: "127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
          }),
          makeRequest({
            remoteAddress: "::1",
            headers: { "x-auth-email": "  alice@example.com  " },
          }),
          makeRequest({
            remoteAddress: "::ffff:127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
          }),
          makeRequest({
            directRemoteAddress: "127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
          }),
          makeRequest({
            remoteAddress: "127.0.0.1",
            cookies: { [sessions.cookieName]: "stale-invalid-cookie" },
            headers: { "x-auth-email": "alice@example.com" },
          }),
        ]) {
          const session = yield* serverAuth.authenticateHttpRequest(request);
          expect(session).toEqual(UNSAFE_NO_AUTH_SESSION);
        }

        const issued = yield* serverAuth.issueSession({ subject: "paired-client" });
        const publicApiSession = yield* serverAuth.authenticateHttpRequest(
          makeRequest({
            remoteAddress: "198.51.100.10",
            headers: { authorization: `Bearer ${issued.token}` },
          }),
        );
        expect(publicApiSession.sessionId).toBe(issued.sessionId);

        const proxyWithRealBearer = yield* serverAuth.authenticateHttpRequest(
          makeRequest({
            remoteAddress: "127.0.0.1",
            headers: {
              "x-auth-email": "alice@example.com",
              authorization: `Bearer ${issued.token}`,
            },
          }),
        );
        expect(proxyWithRealBearer.sessionId).toBe(issued.sessionId);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerEnvironmentAuth({
            T3CODE_UNSAFE_NO_AUTH: "1",
            T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "X-Auth-Email",
          }),
        ),
      ),
  );

  it.effect(
    "require-header mode rejects non-loopback peers, missing or empty headers, and explicit authorization or dpop headers",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        // Non-loopback or missing peer address
        for (const request of [
          makeRequest({
            remoteAddress: "10.0.0.5",
            headers: { "x-auth-email": "alice@example.com" },
          }),
          makeRequest({
            remoteAddress: "192.168.1.25",
            headers: { "x-auth-email": "alice@example.com" },
          }),
          makeRequest({
            headers: { "x-auth-email": "alice@example.com" },
          }),
        ]) {
          yield* expectAuthErrorTag(
            serverAuth.authenticateHttpRequest(request),
            "ServerAuthMissingCredentialError",
          );
        }

        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "10.0.0.5",
              cookies: { [sessions.cookieName]: "stale-invalid-cookie" },
              headers: { "x-auth-email": "alice@example.com" },
            }),
          ),
          "ServerAuthInvalidCredentialError",
        );

        // Missing or empty required header on loopback
        for (const headers of [
          {} as Record<string, string>,
          { "x-auth-email": "" },
          { "x-auth-email": "   \t  " },
        ]) {
          yield* expectAuthErrorTag(
            serverAuth.authenticateHttpRequest(
              makeRequest({ remoteAddress: "127.0.0.1", headers }),
            ),
            "ServerAuthMissingCredentialError",
          );
          yield* expectAuthErrorTag(
            serverAuth.authenticateHttpRequest(
              makeRequest({
                remoteAddress: "127.0.0.1",
                cookies: { [sessions.cookieName]: "stale-invalid-cookie" },
                headers,
              }),
            ),
            "ServerAuthInvalidCredentialError",
          );
        }

        // Explicit authorization or dpop header must never fall back to unsafe-no-auth
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: {
                "x-auth-email": "alice@example.com",
                authorization: "Bearer invalid-token",
              },
            }),
          ),
          "ServerAuthInvalidCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: {
                "x-auth-email": "alice@example.com",
                authorization: "Basic dXNlcjpwYXNz",
              },
            }),
          ),
          "ServerAuthMissingCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: {
                "x-auth-email": "alice@example.com",
                authorization: "",
              },
            }),
          ),
          "ServerAuthMissingCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: {
                "x-auth-email": "alice@example.com",
                dpop: "invalid-proof",
              },
            }),
          ),
          "ServerAuthMissingCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              cookies: { [sessions.cookieName]: "stale-invalid-cookie" },
              headers: {
                "x-auth-email": "alice@example.com",
                dpop: "invalid-proof",
              },
            }),
          ),
          "ServerAuthInvalidCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              cookies: { [sessions.cookieName]: "stale-invalid-cookie" },
              headers: {
                "x-auth-email": "alice@example.com",
                authorization: "Bearer invalid-token",
              },
            }),
          ),
          "ServerAuthInvalidCredentialError",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerEnvironmentAuth({
            T3CODE_UNSAFE_NO_AUTH: "1",
            T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth-email",
          }),
        ),
      ),
  );

  it.effect(
    "require-header mode keeps HMAC-verified wsTicket acceptance and enforces require-header when no wsTicket is presented",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* serverAuth.authenticateHttpRequest(
          makeRequest({
            remoteAddress: "127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
          }),
        );
        const ticket = yield* serverAuth.issueWebSocketTicket(session);

        const wsFromTicket = yield* serverAuth.authenticateWebSocketUpgrade(
          makeRequest({
            remoteAddress: "198.51.100.10",
            url: `/?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`,
          }),
          "rpc",
        );
        expect(wsFromTicket).toEqual(UNSAFE_NO_AUTH_SESSION);

        yield* expectAuthErrorTag(
          serverAuth.authenticateWebSocketUpgrade(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: { "x-auth-email": "alice@example.com" },
              url: `/?wsTicket=${encodeURIComponent(`${Redacted.value(ticket.ticket)}tampered`)}`,
            }),
            "rpc",
          ),
          "ServerAuthInvalidCredentialError",
        );

        const wsFromProxyHeader = yield* serverAuth.authenticateWebSocketUpgrade(
          makeRequest({
            remoteAddress: "127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
            url: "/",
          }),
          "rpc",
        );
        expect(wsFromProxyHeader).toEqual(UNSAFE_NO_AUTH_SESSION);

        yield* expectAuthErrorTag(
          serverAuth.authenticateWebSocketUpgrade(
            makeRequest({ remoteAddress: "127.0.0.1", url: "/" }),
            "rpc",
          ),
          "ServerAuthMissingCredentialError",
        );
        yield* expectAuthErrorTag(
          serverAuth.authenticateWebSocketUpgrade(
            makeRequest({
              remoteAddress: "10.0.0.5",
              headers: { "x-auth-email": "alice@example.com" },
              url: "/",
            }),
            "rpc",
          ),
          "ServerAuthMissingCredentialError",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerEnvironmentAuth({
            T3CODE_UNSAFE_NO_AUTH: "1",
            T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth-email",
          }),
        ),
      ),
  );

  it.effect(
    "invalid require-header config fails closed for both HTTP requests and unsafe-no-auth wsTickets",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;

        yield* expectAuthErrorTag(
          serverAuth.authenticateHttpRequest(
            makeRequest({
              remoteAddress: "127.0.0.1",
              headers: { "x-auth-email": "alice@example.com" },
            }),
          ),
          "ServerAuthMissingCredentialError",
        );

        const ticket = yield* serverAuth.issueWebSocketTicket(UNSAFE_NO_AUTH_SESSION);
        yield* expectAuthErrorTag(
          serverAuth.authenticateWebSocketUpgrade(
            makeRequest({
              remoteAddress: "127.0.0.1",
              url: `/?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`,
            }),
            "rpc",
          ),
          "ServerAuthInvalidCredentialError",
        );

        const issued = yield* serverAuth.issueSession({ subject: "valid-client" });
        const session = yield* serverAuth.authenticateHttpRequest(
          makeRequest({ headers: { authorization: `Bearer ${issued.token}` } }),
        );
        expect(session.sessionId).toBe(issued.sessionId);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerEnvironmentAuth({
            T3CODE_UNSAFE_NO_AUTH: "1",
            T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "bad header",
          }),
        ),
      ),
  );

  it.effect(
    "unsafe-no-auth sessions can issue pairing credentials through callerSessionId verification",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* serverAuth.authenticateHttpRequest(
          makeRequest({
            remoteAddress: "127.0.0.1",
            headers: { "x-auth-email": "alice@example.com" },
          }),
        );
        expect(session).toEqual(UNSAFE_NO_AUTH_SESSION);

        const pairing = yield* serverAuth.issuePairingCredential(
          { label: "Phone" },
          undefined,
          session.sessionId,
        );
        expect(pairing.credential.length).toBeGreaterThan(0);

        const links = yield* serverAuth.listPairingLinks();
        expect(links.some((link) => link.id === pairing.id && link.label === "Phone")).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerEnvironmentAuth({
            T3CODE_UNSAFE_NO_AUTH: "1",
            T3CODE_UNSAFE_NO_AUTH_REQUIRE_HEADER: "x-auth-email",
          }),
        ),
      ),
  );
});
