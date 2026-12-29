// oxlint-disable effecttsgo/node-builtin-import -- test fixture creates a raw Node HTTP+WS upstream server.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as CodeServerManager from "./CodeServerManager.ts";
import * as BuiltinProxyHttp from "./http.ts";

const SESSION_SCOPES: Readonly<Record<string, ReadonlyArray<AuthEnvironmentScope>>> = {
  "Bearer reader": [AuthOrchestrationReadScope],
  "Bearer operator": [AuthOrchestrationOperateScope],
  "Bearer both": [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const READER = { authorization: "Bearer reader" };
const OPERATOR = { authorization: "Bearer operator" };

const makeAuthLayer = () =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const authHeader = request.headers.authorization ?? "";
      if (/^DPoP /i.test(authHeader)) {
        return Effect.fail(
          new EnvironmentAuth.ServerAuthInvalidCredentialError({
            credentialFailureReason: "session_revoked",
            dpopFailureReason: "invalid_proof",
          }),
        );
      }
      const scopes = SESSION_SCOPES[authHeader];
      return scopes === undefined
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError())
        : Effect.succeed({
            sessionId: AuthSessionId.make("test-session"),
            subject: "test",
            method: "bearer-access-token" as const,
            scopes,
          });
    },
    authenticateWebSocketUpgrade: (request) => {
      const authHeader = request.headers.authorization ?? "";
      if (/^DPoP /i.test(authHeader)) {
        return Effect.fail(
          new EnvironmentAuth.ServerAuthInvalidCredentialError({
            credentialFailureReason: "session_revoked",
            dpopFailureReason: "invalid_proof",
          }),
        );
      }
      const url = new URL(request.url, "http://t3.test");
      const ticket = url.searchParams.get("wsTicket");
      const key = ticket === "op-ticket" ? "Bearer operator" : authHeader;
      const scopes = SESSION_SCOPES[key];
      return scopes === undefined
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError())
        : Effect.succeed({
            sessionId: AuthSessionId.make("test-session"),
            subject: "test",
            method: "bearer-access-token" as const,
            scopes,
          });
    },
  });

const startUpstreamServer = Effect.fn("BuiltinProxyHttpTest.startUpstreamServer")(function* () {
  const received: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: NodeHttp.IncomingHttpHeaders;
    readonly body: string;
  }> = [];
  const wsConnections: Array<{
    readonly url: string;
    readonly protocol: string;
    readonly headers: NodeHttp.IncomingHttpHeaders;
    readonly closed: Promise<void>;
  }> = [];

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly port: number;
          readonly wss: NodeWS.WebSocketServer;
        }>((resolve, reject) => {
          const httpServer = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              received.push({
                method: req.method ?? "GET",
                url: req.url ?? "/",
                headers: req.headers,
                body,
              });
              if (req.url === "/redirect-relative") {
                res.writeHead(302, { location: "/next?ok=1" });
                res.end();
                return;
              }
              if (req.url === "/no-content") {
                res.writeHead(204, { "x-empty": "yes" });
                res.end();
                return;
              }
              if (req.url === "/cacheable") {
                res.writeHead(200, {
                  "content-type": "application/javascript",
                  "cache-control": "public, max-age=3600",
                  "set-cookie": "upstream=1; Path=/",
                  "clear-site-data": '"cookies"',
                });
                res.end("console.log(1);");
                return;
              }
              res.writeHead(200, {
                "content-type": "application/json",
                "x-upstream-echo": req.headers["x-custom"]?.toString() ?? "",
              });
              res.end(
                JSON.stringify({
                  method: req.method,
                  url: req.url,
                  body,
                  origin: req.headers.origin ?? null,
                  cookie: req.headers.cookie ?? null,
                  authorization: req.headers.authorization ?? null,
                }),
              );
            });
          });
          const wss = new NodeWS.WebSocketServer({
            noServer: true,
            handleProtocols: (protocols) => [...protocols].at(-1) ?? false,
          });
          httpServer.on("upgrade", (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, (ws) => {
              const closed = Promise.withResolvers<void>();
              wsConnections.push({
                url: req.url ?? "/",
                protocol: ws.protocol,
                headers: req.headers,
                closed: closed.promise,
              });
              ws.on("message", (data, isBinary) => {
                if (isBinary) {
                  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                  ws.send(Buffer.concat([Buffer.from([0xff]), bytes]), { binary: true });
                } else {
                  ws.send(`echo:${data.toString()}`, { binary: false });
                }
              });
              ws.on("close", () => {
                closed.resolve();
              });
            });
          });
          httpServer.once("error", reject);
          httpServer.listen(0, "127.0.0.1", () => {
            const addr = httpServer.address();
            if (addr && typeof addr === "object") {
              resolve({ server: httpServer, port: addr.port, wss });
            } else {
              reject(new Error("Missing upstream address"));
            }
          });
        }),
    ),
    ({ server, wss }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of wss.clients) client.terminate();
            wss.close(() => server.close(() => resolve()));
          }),
      ),
  );

  return {
    port: server.port,
    origin: `http://127.0.0.1:${server.port}`,
    received,
    wsConnections,
  };
});

interface ProxyServicesOptions {
  readonly port?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly awaitInvalidation?: () => Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
}

const makeProxyServicesLayer = (
  options: ProxyServicesOptions & {
    readonly baseConfig: ServerConfig.ServerConfig["Service"];
  },
) =>
  Layer.mergeAll(
    makeAuthLayer(),
    Layer.mock(SessionStore.SessionStore, {
      cookieName: "t3_session",
      legacyCookieName: undefined,
      awaitInvalidation: options.awaitInvalidation ?? (() => Effect.never),
    }),
    ServerConfig.layer({ ...options.baseConfig, port: options.port ?? 3773 }),
    Layer.succeed(HostProcess.Environment, options.env ?? { ...process.env }),
    options.httpClient === undefined
      ? FetchHttpClient.layer
      : Layer.succeed(HttpClient.HttpClient, options.httpClient),
    NetService.layer,
    NodeServices.layer,
  );

const makeProxyWebHandler = (
  options: ProxyServicesOptions & { readonly manager?: CodeServerManager.CodeServerManagerShape },
) =>
  Effect.gen(function* () {
    const baseConfig = yield* ServerConfig.ServerConfig;
    const services = yield* Layer.build(makeProxyServicesLayer({ ...options, baseConfig }));
    const routes =
      options.manager === undefined
        ? BuiltinProxyHttp.layer
        : BuiltinProxyHttp.layerRoutesWithManager(options.manager);
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.merge(routes, ServerHttp.layerBrowserApiCors).pipe(
        Layer.provide(Layer.succeedContext(services)),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return (urlPath: string, init?: RequestInit) =>
      Effect.promise(() => handler(new Request(`http://t3.test${urlPath}`, init), services));
  });

describe("builtin proxy routes", () => {
  it.live("enforces auth scopes, port policy, /__open-in-editor denylist, and HTTP proxying", () =>
    Effect.gen(function* () {
      const upstream = yield* startUpstreamServer();
      const request = yield* makeProxyWebHandler({
        env: {
          ...process.env,
          T3CODE_WEB_VSCODE_UPSTREAM: upstream.origin,
          T3CODE_PORT_PROXY_BLOCKED_PORTS: "4444, 5555",
        },
      });

      // Unauthenticated requests fail with 401.
      expect((yield* request("/api/builtin-proxy/status")).status).toBe(401);
      expect((yield* request(`/port/${upstream.port}/`)).status).toBe(401);
      expect((yield* request("/vscode")).status).toBe(401);

      const preflight = {
        origin: "https://remote.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization",
      };
      for (const path of [`/port/${upstream.port}/submit`, "/VSCode/submit"]) {
        const handshake = yield* request(path, { method: "OPTIONS", headers: preflight });
        expect(handshake.status).toBe(204);
        expect(handshake.headers.get("access-control-allow-origin")).toBe("*");
        expect(handshake.headers.get("access-control-allow-headers")).toContain("authorization");

        const denied = yield* request(path, { method: "OPTIONS" });
        expect(denied.status).toBe(401);
        expect(denied.headers.get("access-control-allow-origin")).toBe("*");
        const forwarded = yield* request(path, {
          method: "OPTIONS",
          headers: { ...preflight, ...OPERATOR },
        });
        expect(forwarded.status).toBe(200);
        expect(forwarded.headers.get("access-control-allow-origin")).toBe("*");
        expect(forwarded.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
          "etag",
        );
        expect(yield* Effect.promise(() => forwarded.json())).toMatchObject({
          method: "OPTIONS",
          url: "/submit",
        });
      }

      // Read scope can inspect status, but cannot operate proxies.
      const statusRes = yield* request("/api/builtin-proxy/status", { headers: READER });
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get("cache-control")).toBe("no-store");
      expect(yield* Effect.promise(() => statusRes.json())).toEqual({
        webVscodeAvailable: true,
        webVscodePath: "/vscode/",
      });
      expect((yield* request(`/port/${upstream.port}/`, { headers: READER })).status).toBe(403);
      expect((yield* request("/vscode/", { headers: READER })).status).toBe(403);

      // Invalid ports return 404.
      expect((yield* request("/port/abc/", { headers: OPERATOR })).status).toBe(404);

      // Self port and configured blocked ports return 403.
      expect((yield* request("/port/3773", { headers: OPERATOR })).status).toBe(403);
      expect((yield* request("/port/3773/", { headers: OPERATOR })).status).toBe(403);
      expect((yield* request("/port/4444/", { headers: OPERATOR })).status).toBe(403);
      expect((yield* request("/port/5555/index.html", { headers: OPERATOR })).status).toBe(403);

      expect(
        (yield* request(`/port/${upstream.port}/__open-in-editor?file=/etc/passwd`, {
          headers: OPERATOR,
        })).status,
      ).toBe(403);

      // Bare /port/<n> redirects preserving query string.
      const portRedirect = yield* request(`/port/${upstream.port}?q=1`, { headers: OPERATOR });
      expect(portRedirect.status).toBe(302);
      expect(portRedirect.headers.get("location")).toBe(`/port/${upstream.port}/?q=1`);

      // Proxies POST with body and headers while stripping T3 credentials.
      const postRes = yield* request(`/port/${upstream.port}/submit?x=1`, {
        method: "POST",
        headers: {
          ...OPERATOR,
          "content-type": "text/plain",
          "x-custom": "hello",
          origin: "https://remote.example",
          cookie: "t3_session=secret",
        },
        body: "payload-body",
      });
      expect(postRes.status).toBe(200);
      expect(postRes.headers.get("x-upstream-echo")).toBe("hello");
      expect(yield* Effect.promise(() => postRes.json())).toEqual({
        method: "POST",
        url: "/submit?x=1",
        body: "payload-body",
        origin: upstream.origin,
        cookie: null,
        authorization: null,
      });

      // Strips set-cookie and clear-site-data while preserving upstream cache-control.
      const cacheRes = yield* request(`/port/${upstream.port}/cacheable`, { headers: OPERATOR });
      expect(cacheRes.status).toBe(200);
      expect(cacheRes.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(cacheRes.headers.get("set-cookie")).toBeNull();
      expect(cacheRes.headers.get("clear-site-data")).toBeNull();

      // Rewrites upstream redirects without following them server-side.
      const upstreamRedirect = yield* request(`/port/${upstream.port}/redirect-relative`, {
        headers: OPERATOR,
      });
      expect(upstreamRedirect.status).toBe(302);
      expect(upstreamRedirect.headers.get("location")).toBe(`/port/${upstream.port}/next?ok=1`);

      // Handles 204 null-body status cleanly.
      const noContent = yield* request(`/port/${upstream.port}/no-content`, { headers: OPERATOR });
      expect(noContent.status).toBe(204);
      expect(noContent.headers.get("x-empty")).toBe("yes");

      // Case-insensitive /vscode redirects and subpaths.
      const vscodeRedirect = yield* request("/VSCODE?folder=/tmp/work", { headers: OPERATOR });
      expect(vscodeRedirect.status).toBe(302);
      expect(vscodeRedirect.headers.get("location")).toBe("/vscode/?folder=/tmp/work");

      const vscodeRes = yield* request("/VSCode/workspace/info?folder=/tmp/work", {
        headers: OPERATOR,
      });
      expect(vscodeRes.status).toBe(200);
      expect(yield* Effect.promise(() => vscodeRes.json())).toMatchObject({
        method: "GET",
        url: "/workspace/info?folder=/tmp/work",
        cookie: null,
        authorization: null,
      });

      // Percent-encoded wsTicket/dpop params authenticate but are stripped before upstream.
      const encodedTicketRes = yield* request(
        `/port/${upstream.port}/items?%77sTicket=op-ticket&%64pop=proof&ok=1`,
      );
      expect(encodedTicketRes.status).toBe(200);
      expect(yield* Effect.promise(() => encodedTicketRes.json())).toMatchObject({
        url: "/items?ok=1",
      });

      // DPoP auth failures preserve the WWW-Authenticate challenge header and failure reasons.
      for (const path of ["/api/builtin-proxy/status", `/port/${upstream.port}/`, "/vscode/"]) {
        const dpopRes = yield* request(path, { headers: { authorization: "DPoP bad-token" } });
        expect(dpopRes.status, path).toBe(401);
        expect(dpopRes.headers.get("www-authenticate"), path).toBe("DPoP");
        expect(dpopRes.headers.get("cache-control"), path).toBe("no-store");
        expect(yield* Effect.promise(() => dpopRes.json()), path).toMatchObject({
          code: "auth_invalid",
          reason: "invalid_credential",
          credentialFailureReason: "session_revoked",
          dpopFailureReason: "invalid_proof",
        });
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-proxy-http-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("returns 503 plain/HTML when code-server is not installed", () =>
    Effect.gen(function* () {
      const request = yield* makeProxyWebHandler({
        env: {
          ...process.env,
          T3CODE_WEB_VSCODE_UPSTREAM: "",
          T3CODE_WEB_VSCODE_BIN: "/nonexistent/code-server",
        },
      });

      const statusRes = yield* request("/api/builtin-proxy/status", { headers: READER });
      expect(statusRes.status).toBe(200);
      expect(yield* Effect.promise(() => statusRes.json())).toEqual({
        webVscodeAvailable: false,
        webVscodePath: "/vscode/",
      });

      const plainRes = yield* request("/vscode/", { headers: OPERATOR });
      expect(plainRes.status).toBe(503);
      expect(yield* Effect.promise(() => plainRes.text())).toContain("code-server");

      const htmlRes = yield* request("/vscode/", {
        headers: { ...OPERATOR, accept: "text/html,application/xhtml+xml" },
      });
      expect(htmlRes.status).toBe(503);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(yield* Effect.promise(() => htmlRes.text())).toContain("<h1>");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-proxy-missing-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("interrupts an open HTTP stream and releases upstream on session invalidation", () =>
    Effect.gen(function* () {
      const invalidated = Promise.withResolvers<void>();
      let aborted = 0;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array([7, 8])),
      });
      const fakeHttpClient = HttpClient.make((request, _url, signal) =>
        Effect.sync(() => {
          signal.addEventListener("abort", () => {
            aborted += 1;
          });
          return HttpClientResponse.fromWeb(request, new Response(stream));
        }),
      );

      const request = yield* makeProxyWebHandler({
        awaitInvalidation: () => Effect.promise(() => invalidated.promise),
        httpClient: fakeHttpClient,
        manager: {
          status: Effect.succeed({ webVscodeAvailable: true, webVscodePath: "/vscode/" }),
          ensureUpstreamBaseUrl: Effect.succeed("http://127.0.0.1:18080"),
        },
      });

      const response = yield* request("/port/18080/events", { headers: OPERATOR });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(yield* Effect.promise(() => reader.read())).toEqual({
        done: false,
        value: new Uint8Array([7, 8]),
      });
      invalidated.resolve();
      expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
      expect(aborted).toBe(1);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-proxy-stream-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live(
    "proxies WebSockets for /port/<n>/ and /vscode/ with protocol forwarding and tears down on invalidation",
    () =>
      Effect.gen(function* () {
        const upstream = yield* startUpstreamServer();
        const invalidated = yield* Deferred.make<void>();
        const baseConfig = yield* ServerConfig.ServerConfig;

        const serverLayer = HttpRouter.serve(BuiltinProxyHttp.layer, { disableLogger: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
            }),
          ),
          Layer.provide(
            makeProxyServicesLayer({
              baseConfig,
              port: 0,
              env: { ...process.env, T3CODE_WEB_VSCODE_UPSTREAM: upstream.origin },
              awaitInvalidation: () => Deferred.await(invalidated),
            }),
          ),
        );

        const ctx = yield* Layer.build(serverLayer);
        const httpServer = yield* HttpServer.HttpServer.pipe(Effect.provide(ctx));
        const address = httpServer.address;
        if (typeof address === "string" || !("port" in address)) {
          throw new Error("Expected TCP server address");
        }
        const serverPort = address.port;

        // Self-port detection works even when config.port is 0 (ephemeral server port).
        const client = yield* HttpClient.HttpClient;
        const selfStatus = yield* client
          .execute(
            HttpClientRequest.get(`http://127.0.0.1:${serverPort}/port/${serverPort}/`).pipe(
              HttpClientRequest.setHeaders(OPERATOR),
            ),
          )
          .pipe(
            Effect.map((res) => res.status),
            Effect.scoped,
          );
        expect(selfStatus).toBe(403);

        // WebSocket proxy over /port/<n>/ with text, binary, subprotocol, and ticket stripping.
        const portWs = new NodeWS.WebSocket(
          `ws://127.0.0.1:${serverPort}/port/${upstream.port}/hmr?wsTicket=op-ticket&token=ok`,
          ["other", "vite-hmr"],
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => portWs.terminate()));
        const portClosed = Promise.withResolvers<void>();
        portWs.once("close", () => portClosed.resolve());

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              portWs.once("open", () => resolve());
              portWs.once("error", reject);
            }),
        );
        expect(upstream.wsConnections[0]?.url).toBe("/hmr?token=ok");
        expect(upstream.wsConnections[0]?.protocol).toBe("vite-hmr");
        expect(portWs.protocol).toBe("vite-hmr");

        const textReply = yield* Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              portWs.once("message", (data, isBinary) => {
                expect(isBinary).toBe(false);
                resolve(data.toString());
              });
              portWs.send("ping-hmr");
            }),
        );
        expect(textReply).toBe("echo:ping-hmr");

        const binaryReply = yield* Effect.promise(
          () =>
            new Promise<Buffer>((resolve) => {
              portWs.once("message", (data, isBinary) => {
                expect(isBinary).toBe(true);
                resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
              });
              portWs.send(Buffer.from([1, 2, 3]), { binary: true });
            }),
        );
        expect([...binaryReply]).toEqual([0xff, 1, 2, 3]);

        // WebSocket proxy over case-insensitive /VSCODE/.
        const vscodeWs = new NodeWS.WebSocket(
          `ws://127.0.0.1:${serverPort}/VSCODE/ws?reconnection=false`,
          {
            headers: OPERATOR,
          },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => vscodeWs.terminate()));
        const vscodeClosed = Promise.withResolvers<void>();
        vscodeWs.once("close", () => vscodeClosed.resolve());

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              vscodeWs.once("open", () => resolve());
              vscodeWs.once("error", reject);
            }),
        );
        expect(upstream.wsConnections[1]?.url).toBe("/ws?reconnection=false");
        const vscodeReply = yield* Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              vscodeWs.once("message", (data) => resolve(data.toString()));
              vscodeWs.send("hello-vscode");
            }),
        );
        expect(vscodeReply).toBe("echo:hello-vscode");

        // Unreachable loopback ports return 502 for both HTTP and WebSocket upgrades.
        const deadPort = yield* NetService.NetService.pipe(
          Effect.flatMap((net) => net.reserveLoopbackPort("127.0.0.1")),
          Effect.provide(NetService.layer),
        );
        const deadHttpStatus = yield* client
          .execute(
            HttpClientRequest.get(`http://127.0.0.1:${serverPort}/port/${deadPort}/`).pipe(
              HttpClientRequest.setHeaders(OPERATOR),
            ),
          )
          .pipe(
            Effect.map((res) => res.status),
            Effect.scoped,
          );
        expect(deadHttpStatus).toBe(502);

        const deadWsStatus = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${serverPort}/port/${deadPort}/ws`, {
                headers: OPERATOR,
              });
              ws.once("unexpected-response", (_req, res) => {
                resolve(res.statusCode ?? 0);
                ws.terminate();
              });
              ws.once("open", () => {
                ws.terminate();
                reject(new Error("Expected 502 handshake failure"));
              });
              ws.once("error", () => undefined);
            }),
        );
        expect(deadWsStatus).toBe(502);

        // Invalidating the session tears down both live proxied WebSockets.
        yield* Deferred.succeed(invalidated, undefined);
        yield* Effect.promise(() =>
          Promise.all([
            portClosed.promise,
            vscodeClosed.promise,
            upstream.wsConnections[0]!.closed,
            upstream.wsConnections[1]!.closed,
          ]),
        ).pipe(Effect.timeout("5 seconds"));
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-proxy-ws-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
          ),
        ),
      ),
  );
});
