// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- binds a real loopback Node HTTP server and sends HTTP requests against it.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { MANAGED_BLOCK_START } from "./authorizedKeys.ts";
import { resolveOwnerFromRequest } from "./config.ts";
import * as SshIdentitiesHttp from "./http.ts";
import type { SshIdentitiesServiceOptions } from "./service.ts";
import { makeEd25519PublicKey, makeRsaPublicKey, wrapAtColumn } from "./testKeys.ts";

const SESSION_SCOPES: Readonly<Record<string, ReadonlyArray<AuthEnvironmentScope>>> = {
  "Bearer operator": [AuthOrchestrationOperateScope],
  "Bearer reader": [AuthOrchestrationReadScope],
};

const OPERATOR_AUTH = { authorization: "Bearer operator" };
const READER_AUTH = { authorization: "Bearer reader" };

const layerAuth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: (request) => {
    const scopes = SESSION_SCOPES[request.headers.authorization ?? ""];
    return scopes === undefined
      ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError())
      : Effect.succeed({
          sessionId: AuthSessionId.make("test-session"),
          subject: "test-subject",
          method: "bearer-access-token" as const,
          scopes,
        });
  },
});

const layerTestConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-ssh-identities-http-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface MockGitHubResponse {
  readonly status: number;
  readonly body?: string;
  readonly hang?: boolean;
  readonly networkError?: boolean;
  readonly contentLengthHeader?: string;
}

const makeMockHttpClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => MockGitHubResponse | Promise<MockGitHubResponse>,
) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() => Promise.resolve(handler(request)));
      if (result.hang) {
        return yield* Effect.never;
      }
      if (result.networkError) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("simulated network failure"),
          }),
        });
      }
      const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
      if (result.contentLengthHeader !== undefined) {
        headers.set("content-length", result.contentLengthHeader);
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(result.body ?? "", { status: result.status, headers }),
      );
    }),
  );

const startLoopbackServer = Effect.fn("SshIdentitiesHttpTest.startLoopbackServer")(
  function* (input?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly githubHandler?: (
      request: HttpClientRequest.HttpClientRequest,
    ) => MockGitHubResponse | Promise<MockGitHubResponse>;
    readonly serviceOptions?: SshIdentitiesServiceOptions;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-home-" });
    const authorizedKeysPath = path.join(homeDir, ".ssh", "authorized_keys");

    const env: NodeJS.ProcessEnv = {
      T3CODE_SSH_AUTHORIZED_KEYS_PATH: authorizedKeysPath,
      ...input?.env,
    };

    const recordedGitHubRequests: Array<HttpClientRequest.HttpClientRequest> = [];
    const githubClient = makeMockHttpClient((request) => {
      recordedGitHubRequests.push(request);
      if (input?.githubHandler) {
        return input.githubHandler(request);
      }
      return { status: 404, body: "Not Found" };
    });

    const serverLayer = HttpRouter.serve(
      SshIdentitiesHttp.layerWithOptions(input?.serviceOptions),
      {
        disableLogger: true,
      },
    ).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
        }),
      ),
      Layer.provide(
        Layer.mergeAll(
          layerAuth,
          Layer.succeed(HttpClient.HttpClient, githubClient),
          Layer.succeed(HostProcess.Environment, env),
          Layer.succeed(HostProcess.HomeDirectory, homeDir),
          Layer.succeed(ServerConfig.ServerConfig, config),
          NodeServices.layer,
          NodeHttpPlatform.layer,
          NodeCrypto.layer,
        ),
      ),
    );

    const ctx = yield* Layer.build(serverLayer);
    const server = Context.get(ctx, HttpServer.HttpServer);
    const address = server.address;
    if (typeof address === "string" || !("port" in address)) {
      throw new Error("Expected TCP server address.");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const requestJson = (
      method: string,
      urlPath: string,
      options?: {
        readonly headers?: Record<string, string>;
        readonly body?: unknown;
        readonly rawBody?: string;
      },
    ) =>
      Effect.promise(async () => {
        const headers: Record<string, string> = { ...options?.headers };
        let body: string | undefined;
        if (options?.rawBody !== undefined) {
          headers["content-type"] = headers["content-type"] ?? "application/json";
          body = options.rawBody;
        } else if (options?.body !== undefined) {
          headers["content-type"] = "application/json";
          body = JSON.stringify(options.body);
        }
        const response = await fetch(`${baseUrl}${urlPath}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        });
        const text = await response.text();
        const json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null;
        return { response, json };
      });

    return {
      baseUrl,
      homeDir,
      authorizedKeysPath,
      storePath: path.join(config.stateDir, "ssh-identities.json"),
      recordedGitHubRequests,
      requestJson,
    };
  },
);

describe("SSH identities owner resolution", () => {
  it("trusts configured proxy header only from loopback peers", () => {
    const makeFakeRequest = (
      remoteAddress: string | undefined,
      headers: Record<string, string>,
    ): HttpServerRequest.HttpServerRequest =>
      ({
        headers,
        source: remoteAddress === undefined ? {} : { socket: { remoteAddress } },
      }) as unknown as HttpServerRequest.HttpServerRequest;

    for (const loopback of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"]) {
      expect(
        resolveOwnerFromRequest(
          makeFakeRequest(loopback, { "x-auth-email": " Alice@Example.COM " }),
          "x-auth-email",
        ),
      ).toEqual({
        ownerKey: "email:alice@example.com",
        ownerEmail: "alice@example.com",
      });
    }

    // Non-loopback peers and missing socket metadata must ignore the header.
    for (const untrusted of ["192.168.1.50", "10.0.0.5", "::ffff:192.168.1.50", undefined]) {
      expect(
        resolveOwnerFromRequest(
          makeFakeRequest(untrusted, {
            "x-auth-email": "spoofed@example.com",
            "x-forwarded-for": "127.0.0.1",
          }),
          "x-auth-email",
        ),
      ).toEqual({
        ownerKey: "local",
        ownerEmail: null,
      });
    }

    // Malformed email headers fall back to local scope.
    expect(
      resolveOwnerFromRequest(
        makeFakeRequest("127.0.0.1", { "x-auth-email": "not-an-email" }),
        "x-auth-email",
      ),
    ).toEqual({
      ownerKey: "local",
      ownerEmail: null,
    });
  });
});

describe("SSH identities HTTP API", () => {
  it.live("requires EnvironmentAuth with AuthOrchestrationOperateScope on all endpoints", () =>
    Effect.gen(function* () {
      const server = yield* startLoopbackServer();
      const endpoints: ReadonlyArray<readonly [string, string, unknown?]> = [
        ["GET", "/api/ssh-identities"],
        ["POST", "/api/ssh-identities/github", { username: "octocat" }],
        ["POST", "/api/ssh-identities/public-key", { publicKey: makeEd25519PublicKey(0x01) }],
        ["DELETE", "/api/ssh-identities/nonexistent"],
        ["POST", "/api/ssh-identities/nonexistent/refresh"],
      ];

      for (const [method, urlPath, body] of endpoints) {
        const unauth = yield* server.requestJson(method, urlPath, { body });
        expect(unauth.response.status).toBe(401);
        expect(unauth.response.headers.get("cache-control")).toBe("no-store");

        const readOnly = yield* server.requestJson(method, urlPath, {
          headers: READER_AUTH,
          body,
        });
        expect(readOnly.response.status).toBe(403);
        expect(readOnly.response.headers.get("cache-control")).toBe("no-store");
      }
    }).pipe(Effect.provide(layerTestConfig)),
  );

  it.live("returns ownerEmail, webEditorUrl, and supports custom auth email header", () =>
    Effect.gen(function* () {
      const server = yield* startLoopbackServer({
        env: {
          T3CODE_SSH_AUTH_EMAIL_HEADER: "X-Custom-User-Email",
          T3CODE_WEB_VSCODE_URL: "https://editor.example.com/workspace",
        },
      });

      const withHeader = yield* server.requestJson("GET", "/api/ssh-identities", {
        headers: {
          ...OPERATOR_AUTH,
          "x-custom-user-email": "Alice@Example.com",
        },
      });
      expect(withHeader.response.status).toBe(200);
      expect(withHeader.json).toEqual({
        ownerEmail: "alice@example.com",
        webEditorUrl: "https://editor.example.com/workspace",
        entries: [],
      });

      const withoutHeader = yield* server.requestJson("GET", "/api/ssh-identities", {
        headers: OPERATOR_AUTH,
      });
      expect(withoutHeader.response.status).toBe(200);
      expect(withoutHeader.json).toEqual({
        ownerEmail: null,
        webEditorUrl: "https://editor.example.com/workspace",
        entries: [],
      });
    }).pipe(Effect.provide(layerTestConfig)),
  );

  it.live(
    "adds GitHub identity, validates keys, never leaks email, refreshes keys, and syncs authorized_keys",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const keyV1 = makeEd25519PublicKey(0x11);
        const keyV2 = makeEd25519PublicKey(0x22);
        let currentGitHubBody = `${keyV1}\n`;

        const server = yield* startLoopbackServer({
          githubHandler: (req) => {
            if (req.url === "https://github.com/octocat.keys") {
              return { status: 200, body: currentGitHubBody };
            }
            return { status: 404, body: "Not Found" };
          },
        });

        const aliceHeaders = {
          ...OPERATOR_AUTH,
          "x-auth-email": "alice@example.com",
        };

        const created = yield* server.requestJson("POST", "/api/ssh-identities/github", {
          headers: aliceHeaders,
          body: { username: "https://github.com/OctoCat.keys" },
        });
        expect(created.response.status).toBe(201);
        const entry = created.json?.entry as {
          id: string;
          kind: string;
          username: string;
          keys: Array<{ keyData: string; fingerprint: string }>;
        };
        expect(entry.kind).toBe("github");
        expect(entry.username).toBe("octocat");
        expect(entry.keys).toHaveLength(1);

        // Verify outbound GitHub request never leaked caller email or auth headers.
        expect(server.recordedGitHubRequests).toHaveLength(1);
        const outbound = server.recordedGitHubRequests[0]!;
        expect(outbound.url).toBe("https://github.com/octocat.keys");
        const serializedHeaders = JSON.stringify(outbound.headers).toLowerCase();
        expect(serializedHeaders).not.toContain("alice@example.com");
        expect(serializedHeaders).not.toContain("authorization");
        expect(serializedHeaders).not.toContain("cookie");
        expect(serializedHeaders).not.toContain("x-auth-email");

        // Store file is 0600; authorized_keys has the managed key.
        if ((yield* HostProcess.Platform) !== "win32") {
          const storeStat = yield* fs.stat(server.storePath);
          expect(storeStat.mode & 0o777).toBe(0o600);
        }
        const authKeysV1 = yield* fs.readFileString(server.authorizedKeysPath);
        expect(authKeysV1).toContain(entry.keys[0]!.keyData);
        expect(authKeysV1).toContain("t3code:github:octocat");

        // Duplicate GitHub username for the same owner is rejected with 409 duplicate.
        const dup = yield* server.requestJson("POST", "/api/ssh-identities/github", {
          headers: aliceHeaders,
          body: { username: "@octocat" },
        });
        expect(dup.response.status).toBe(409);
        expect(dup.json?.code).toBe("duplicate");

        // Rotate GitHub keys and refresh.
        currentGitHubBody = `${keyV2}\n`;
        const refreshed = yield* server.requestJson(
          "POST",
          `/api/ssh-identities/${entry.id}/refresh`,
          { headers: aliceHeaders },
        );
        expect(refreshed.response.status).toBe(200);
        const refreshedEntry = refreshed.json?.entry as {
          id: string;
          keys: Array<{ keyData: string }>;
        };
        expect(refreshedEntry.id).toBe(entry.id);
        expect(refreshedEntry.keys).toHaveLength(1);
        expect(refreshedEntry.keys[0]!.keyData).not.toBe(entry.keys[0]!.keyData);

        const authKeysV2 = yield* fs.readFileString(server.authorizedKeysPath);
        expect(authKeysV2).not.toContain(entry.keys[0]!.keyData);
        expect(authKeysV2).toContain(refreshedEntry.keys[0]!.keyData);
      }).pipe(Effect.provide(layerTestConfig)),
  );

  it.live(
    "returns structured GitHub error codes for not_found, no_keys, timeout, oversize, and bad keys",
    () =>
      Effect.gen(function* () {
        const server = yield* startLoopbackServer({
          serviceOptions: { githubFetch: { timeoutMs: 80, maxBytes: 256 } },
          githubHandler: (req) => {
            if (req.url === "https://github.com/missing-user.keys") {
              return { status: 404, body: "Not Found" };
            }
            if (req.url === "https://github.com/empty-user.keys") {
              return { status: 200, body: "   \n\n" };
            }
            if (req.url === "https://github.com/slow-user.keys") {
              return { status: 200, body: makeEd25519PublicKey(0x10), hang: true };
            }
            if (req.url === "https://github.com/huge-user.keys") {
              return { status: 200, body: "x".repeat(512) };
            }
            if (req.url === "https://github.com/corrupt-user.keys") {
              return { status: 200, body: "<html>not a key</html>" };
            }
            return { status: 503, body: "Service Unavailable" };
          },
        });

        const badName = yield* server.requestJson("POST", "/api/ssh-identities/github", {
          headers: OPERATOR_AUTH,
          body: { username: "https://evil.example.com/user" },
        });
        expect(badName.response.status).toBe(400);
        expect(badName.json?.code).toBe("invalid_username");

        const notFound = yield* server.requestJson("POST", "/api/ssh-identities/github", {
          headers: OPERATOR_AUTH,
          body: { username: "missing-user" },
        });
        expect(notFound.response.status).toBe(404);
        expect(notFound.json?.code).toBe("github_not_found");

        const noKeys = yield* server.requestJson("POST", "/api/ssh-identities/github", {
          headers: OPERATOR_AUTH,
          body: { username: "empty-user" },
        });
        expect(noKeys.response.status).toBe(422);
        expect(noKeys.json?.code).toBe("github_no_keys");

        for (const failingUser of ["slow-user", "huge-user", "corrupt-user", "upstream-503"]) {
          const res = yield* server.requestJson("POST", "/api/ssh-identities/github", {
            headers: OPERATOR_AUTH,
            body: { username: failingUser },
          });
          expect(res.response.status).toBe(502);
          expect(res.json?.code).toBe("github_fetch_failed");
        }
      }).pipe(Effect.provide(layerTestConfig)),
  );

  it.live(
    "enforces strict per-owner isolation and deduplicates shared keys across owners on delete",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const server = yield* startLoopbackServer();
        const sharedKey = makeEd25519PublicKey(0x44, "shared@laptop");
        const wrappedRsa = wrapAtColumn(makeRsaPublicKey(0x55, 256, "rsa@work"), 64);

        const aliceHeaders = { ...OPERATOR_AUTH, "x-auth-email": "alice@example.com" };
        const bobHeaders = { ...OPERATOR_AUTH, "x-auth-email": "bob@example.com" };

        // Private key rejected cleanly.
        const privRes = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: aliceHeaders,
          body: {
            publicKey:
              "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
          },
        });
        expect(privRes.response.status).toBe(400);
        expect(privRes.json?.code).toBe("private_key_rejected");

        // Leading authorized_keys options rejected.
        const optRes = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: aliceHeaders,
          body: { publicKey: `command="/bin/sh" ${sharedKey}` },
        });
        expect(optRes.response.status).toBe(400);
        expect(optRes.json?.code).toBe("invalid_public_key");

        // Alice adds shared key and wrapped RSA key.
        const aliceShared = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: aliceHeaders,
          body: { publicKey: sharedKey, label: "Alice Shared" },
        });
        expect(aliceShared.response.status).toBe(201);
        const aliceSharedId = (aliceShared.json as { entry: { id: string } }).entry.id;

        const aliceRsa = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: aliceHeaders,
          body: { publicKey: wrappedRsa, label: "Alice RSA" },
        });
        expect(aliceRsa.response.status).toBe(201);
        const aliceRsaId = (aliceRsa.json as { entry: { id: string } }).entry.id;

        // Refreshing a public-key entry fails with invalid_request.
        const refreshPub = yield* server.requestJson(
          "POST",
          `/api/ssh-identities/${aliceSharedId}/refresh`,
          { headers: aliceHeaders },
        );
        expect(refreshPub.response.status).toBe(400);
        expect(refreshPub.json?.code).toBe("invalid_request");

        // Duplicate public key for Alice fails with 409.
        const aliceDup = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: aliceHeaders,
          body: { publicKey: sharedKey },
        });
        expect(aliceDup.response.status).toBe(409);
        expect(aliceDup.json?.code).toBe("duplicate");

        // Bob sees an empty list and cannot delete or refresh Alice's entries.
        const bobListEmpty = yield* server.requestJson("GET", "/api/ssh-identities", {
          headers: bobHeaders,
        });
        expect(bobListEmpty.json?.entries).toEqual([]);

        const bobDeleteAlice = yield* server.requestJson(
          "DELETE",
          `/api/ssh-identities/${aliceSharedId}`,
          { headers: bobHeaders },
        );
        expect(bobDeleteAlice.response.status).toBe(404);
        expect(bobDeleteAlice.json?.code).toBe("not_found");

        const bobRefreshAlice = yield* server.requestJson(
          "POST",
          `/api/ssh-identities/${aliceSharedId}/refresh`,
          { headers: bobHeaders },
        );
        expect(bobRefreshAlice.response.status).toBe(404);

        // Bob can add the same key to his own scope; authorized_keys deduplicates it.
        const bobShared = yield* server.requestJson("POST", "/api/ssh-identities/public-key", {
          headers: bobHeaders,
          body: { publicKey: sharedKey, label: "Bob Shared" },
        });
        expect(bobShared.response.status).toBe(201);
        const bobSharedId = (bobShared.json as { entry: { id: string } }).entry.id;

        const sharedKeyData = sharedKey.split(" ")[1]!;
        const authKeysBoth = yield* fs.readFileString(server.authorizedKeysPath);
        expect(authKeysBoth.split(sharedKeyData).length - 1).toBe(1);

        // When Alice deletes both of her keys, Bob's shared key remains in authorized_keys.
        expect(
          (yield* server.requestJson("DELETE", `/api/ssh-identities/${aliceSharedId}`, {
            headers: aliceHeaders,
          })).response.status,
        ).toBe(200);
        expect(
          (yield* server.requestJson("DELETE", `/api/ssh-identities/${aliceRsaId}`, {
            headers: aliceHeaders,
          })).response.status,
        ).toBe(200);

        const authKeysAfterAlice = yield* fs.readFileString(server.authorizedKeysPath);
        expect(authKeysAfterAlice).toContain(sharedKeyData);

        // When Bob deletes his key too, the managed block is removed cleanly.
        expect(
          (yield* server.requestJson("DELETE", `/api/ssh-identities/${bobSharedId}`, {
            headers: bobHeaders,
          })).response.status,
        ).toBe(200);

        const authKeysEmpty = yield* fs.readFileString(server.authorizedKeysPath);
        expect(authKeysEmpty).not.toContain(MANAGED_BLOCK_START);
        expect(authKeysEmpty).not.toContain(sharedKeyData);
      }).pipe(Effect.provide(layerTestConfig)),
  );

  it.live("serializes concurrent mutations without losing entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const server = yield* startLoopbackServer();

      const keys = [1, 2, 3, 4, 5, 6].map((seed) => makeEd25519PublicKey(seed, `k${seed}@host`));
      const responses = yield* Effect.forEach(
        keys,
        (publicKey, index) =>
          server.requestJson("POST", "/api/ssh-identities/public-key", {
            headers: {
              ...OPERATOR_AUTH,
              "x-auth-email": index % 2 === 0 ? "alice@example.com" : "bob@example.com",
            },
            body: { publicKey, label: `key-${index + 1}` },
          }),
        { concurrency: "unbounded" },
      );

      for (const res of responses) {
        expect(res.response.status).toBe(201);
      }

      const aliceList = yield* server.requestJson("GET", "/api/ssh-identities", {
        headers: { ...OPERATOR_AUTH, "x-auth-email": "alice@example.com" },
      });
      const bobList = yield* server.requestJson("GET", "/api/ssh-identities", {
        headers: { ...OPERATOR_AUTH, "x-auth-email": "bob@example.com" },
      });
      expect(aliceList.json?.entries).toHaveLength(3);
      expect(bobList.json?.entries).toHaveLength(3);

      const authKeys = yield* fs.readFileString(server.authorizedKeysPath);
      for (const key of keys) {
        expect(authKeys).toContain(key.split(" ")[1]!);
      }
    }).pipe(Effect.provide(layerTestConfig)),
  );
});
