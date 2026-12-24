// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Local HTTP fixture server for asset proxy tests.
import * as NodeHttp from "node:http";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerBrowser from "../../preview/ServerBrowser.ts";
import { parseLoopbackRouteRules, type LoopbackRouter } from "../previewLoopbackRouting.ts";
import { createAssetProxy } from "./assetProxy.ts";
import { routeLayer as mirrorRouteLayer } from "./http.ts";
import type { Api as PreviewDomMirrorApi } from "./PreviewDomMirror.ts";
import type { MirrorSubscriberOutput } from "./TabMirror.ts";

let fixtureServer: NodeHttp.Server;
let fixturePort = 0;
let baseUrl = "";
let cssHits = 0;

function makeStubPage(
  pageUrl: string,
  cookies: ReadonlyArray<{ name: string; value: string }> = [],
  options?: { readonly onRequestGet?: (url: string) => void; readonly getPageUrl?: () => string },
): Page {
  const request = {
    get: async (url: string, opts?: { headers?: Record<string, string> }) => {
      options?.onRequestGet?.(url);
      const res = await fetch(url, {
        ...(opts?.headers ? { headers: opts.headers } : {}),
        redirect: "manual",
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      return {
        status: () => res.status,
        headers: () => headers,
        body: async () => buf,
      };
    },
  };
  const context = {
    request,
    cookies: async () => cookies,
  } as unknown as BrowserContext;
  return {
    url: () => options?.getPageUrl?.() ?? pageUrl,
    isClosed: () => false,
    evaluate: async () => "TestBrowser/1.0",
    context: () => context,
  } as unknown as Page;
}

describe("PreviewDomMirror assetProxy", () => {
  beforeAll(async () => {
    fixtureServer = NodeHttp.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/style.css") {
        cssHits += 1;
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Set-Cookie": "secret=leak",
        });
        res.end(`@import "sub.css"; body { background: url(img/logo.png); }`);
        return;
      }
      if (reqUrl.pathname === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end(
          `<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:red}</style><rect/></svg>`,
        );
        return;
      }
      if (reqUrl.pathname === "/secret.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body>secret</body></html>");
        return;
      }
      if (reqUrl.pathname === "/secret.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"token":"abc"}`);
        return;
      }
      if (reqUrl.pathname === "/redir-to-server-port") {
        const targetPort = reqUrl.searchParams.get("port") ?? "3773";
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/icon.svg` });
        res.end();
        return;
      }
      if (reqUrl.pathname === "/redir-to-open-editor") {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${fixturePort}/__open-in-editor?file=/etc/passwd`,
        });
        res.end();
        return;
      }
      if (reqUrl.pathname === "/redir-to-target") {
        const target = reqUrl.searchParams.get("to") ?? `${baseUrl}/icon.svg`;
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }
      if (reqUrl.pathname === "/port/9000/app.css") {
        const cookie = req.headers.cookie ?? "";
        const fwdHost = req.headers["x-forwarded-host"] ?? "";
        res.writeHead(200, { "Content-Type": "text/css" });
        res.end(`/* cookie=${cookie} host=${fwdHost} */ body { color: blue; }`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      fixtureServer.listen(0, "127.0.0.1", () => {
        const addr = fixtureServer.address();
        fixturePort = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${fixturePort}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
  });

  it("enforces grants, strict MIME allowlist, security headers, CSS rewriting, and immediate revocation", async () => {
    const emptyRouter: LoopbackRouter = { rules: [], install: async () => undefined };
    const proxy = createAssetProxy({
      loopbackRouter: emptyRouter,
      serverPort: 3773,
      blockedPorts: new Set([4444]),
    });

    // Unknown key -> 404
    expect(await proxy.fetchAsset("unknown-key", `${baseUrl}/icon.svg`)).toEqual({
      ok: false,
      error: { status: 404, message: "Not Found" },
    });

    const page = makeStubPage(`${baseUrl}/`);
    const key = proxy.acquireGrant("sess-1", page, "profile-a");

    // Re-acquiring for the same (sessionId, page) reuses the same key.
    expect(proxy.acquireGrant("sess-1", page, "profile-a")).toBe(key);

    // HTML & JSON rejected with 415
    expect(await proxy.fetchAsset(key, `${baseUrl}/secret.html`)).toEqual({
      ok: false,
      error: { status: 415, message: "Unsupported Media Type" },
    });
    expect(await proxy.fetchAsset(key, `${baseUrl}/secret.json`)).toEqual({
      ok: false,
      error: { status: 415, message: "Unsupported Media Type" },
    });

    // CSS allowed, rewritten to query-relative ?u=..., Set-Cookie stripped, security headers set
    const cssRes = await proxy.fetchAsset(key, `${baseUrl}/style.css`);
    expect(cssRes.ok).toBe(true);
    if (cssRes.ok) {
      expect(cssRes.asset.status).toBe(200);
      expect(cssRes.asset.headers["set-cookie"]).toBeUndefined();
      expect(cssRes.asset.headers["x-content-type-options"]).toBe("nosniff");
      expect(cssRes.asset.headers["referrer-policy"]).toBe("no-referrer");
      expect(cssRes.asset.headers["access-control-allow-origin"]).toBe("*");
      expect(cssRes.asset.headers["content-security-policy"]).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
      const cssBody = Buffer.from(cssRes.asset.body).toString("utf8");
      expect(cssBody).toContain(`?u=${encodeURIComponent(`${baseUrl}/sub.css`)}`);
      expect(cssBody).toContain(`?u=${encodeURIComponent(`${baseUrl}/img/logo.png`)}`);
      expect(cssBody).not.toContain(key);
    }

    // SVG allowed with style-src 'unsafe-inline' sandbox CSP
    const svgRes = await proxy.fetchAsset(key, `${baseUrl}/icon.svg`);
    expect(svgRes.ok).toBe(true);

    // Revoking session immediately invalidates grant
    proxy.revokeSession("sess-1");
    expect(await proxy.fetchAsset(key, `${baseUrl}/icon.svg`)).toEqual({
      ok: false,
      error: { status: 404, message: "Not Found" },
    });

    proxy.dispose();
  });

  it("blocks redirect hops to server port, blocked ports, and /__open-in-editor, and routes loopback previews", async () => {
    const parsed = parseLoopbackRouteRules(
      JSON.stringify([
        {
          origins: ["https://preview.example.test"],
          prefixes: ["/port"],
          upstream: `http://127.0.0.1:${fixturePort}`,
        },
      ]),
      { serverPort: 3773 },
    );
    const router: LoopbackRouter = { rules: parsed.rules, install: async () => undefined };
    const proxy = createAssetProxy({
      loopbackRouter: router,
      serverPort: 3773,
      blockedPorts: new Set([4444]),
    });

    const page = makeStubPage("https://preview.example.test/port/9000/", [
      { name: "auth", value: "tok123" },
    ]);
    const key = proxy.acquireGrant("sess-2", page, "profile-a");

    // Redirect hop to serverPort -> 403
    expect(await proxy.fetchAsset(key, `${baseUrl}/redir-to-server-port?port=3773`)).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    // Redirect hop to blockedPort -> 403
    expect(await proxy.fetchAsset(key, `${baseUrl}/redir-to-server-port?port=4444`)).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    // Redirect hop to /__open-in-editor -> 403
    expect(await proxy.fetchAsset(key, `${baseUrl}/redir-to-open-editor`)).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    // Loopback routed preview URL forwards with cookies + x-forwarded-host
    const routed = await proxy.fetchAsset(key, "https://preview.example.test/port/9000/app.css");
    expect(routed.ok).toBe(true);
    if (routed.ok) {
      const text = Buffer.from(routed.asset.body).toString("utf8");
      expect(text).toContain("cookie=auth=tok123");
      expect(text).toContain("host=preview.example.test");
    }

    // Cross-site page trying to fetch loopback-routed URL -> 403
    const otherPage = makeStubPage("https://untrusted.example.test/");
    const otherKey = proxy.acquireGrant("sess-3", otherPage, "profile-b");
    expect(
      await proxy.fetchAsset(otherKey, "https://preview.example.test/port/9000/app.css"),
    ).toEqual({ ok: false, error: { status: 403, message: "Forbidden" } });

    proxy.dispose();
  });

  it("partitions cache by profileScope and invalidates per profile", async () => {
    const emptyRouter: LoopbackRouter = { rules: [], install: async () => undefined };
    const proxy = createAssetProxy({
      loopbackRouter: emptyRouter,
      serverPort: 3773,
      blockedPorts: new Set(),
    });
    const pageA = makeStubPage(`${baseUrl}/`);
    const pageB = makeStubPage(`${baseUrl}/`);
    const keyA = proxy.acquireGrant("sess-a", pageA, "profile-a");
    const keyB = proxy.acquireGrant("sess-b", pageB, "profile-b");

    const beforeHits = cssHits;
    await proxy.fetchAsset(keyA, `${baseUrl}/style.css`);
    await proxy.fetchAsset(keyA, `${baseUrl}/style.css`);
    expect(cssHits).toBe(beforeHits + 1);

    // Profile B must not reuse Profile A's cache entry
    await proxy.fetchAsset(keyB, `${baseUrl}/style.css`);
    expect(cssHits).toBe(beforeHits + 2);

    // Clearing Profile A invalidates only Profile A
    proxy.clearProfileCache("profile-a");
    await proxy.fetchAsset(keyB, `${baseUrl}/style.css`);
    expect(cssHits).toBe(beforeHits + 2);
    await proxy.fetchAsset(keyA, `${baseUrl}/style.css`);
    expect(cssHits).toBe(beforeHits + 3);

    proxy.dispose();
  });

  it("blocks loopback aliases (0.0.0.0, ::, IPv4-mapped IPv6, *.localhost) on initial and redirect hops", async () => {
    const emptyRouter: LoopbackRouter = { rules: [], install: async () => undefined };
    const proxy = createAssetProxy({
      loopbackRouter: emptyRouter,
      serverPort: 3773,
      blockedPorts: new Set([4444]),
    });

    const attemptedGets: string[] = [];
    const page = makeStubPage(`${baseUrl}/`, [], {
      onRequestGet: (url) => attemptedGets.push(url),
    });
    const key = proxy.acquireGrant("sess-loopback", page, "profile-loopback");

    const blockedDirectUrls = [
      "http://0.0.0.0:3773/icon.svg",
      "http://0.0.0.0:4444/icon.svg",
      `http://0.0.0.0:${fixturePort}/__open-in-editor`,
      "http://[::]:3773/icon.svg",
      "http://[::]:4444/icon.svg",
      `http://[::]:${fixturePort}/__open-in-editor`,
      "http://[::ffff:127.0.0.1]:3773/icon.svg",
      "http://[::ffff:0.0.0.0]:4444/icon.svg",
      `http://[::ffff:7f00:1]:${fixturePort}/__open-in-editor`,
      "http://[::ffff:0:0]:3773/icon.svg",
      "http://sub.localhost:3773/icon.svg",
      "http://a.b.localhost.:4444/icon.svg",
      `http://evil.localhost:${fixturePort}/__open-in-editor`,
    ];

    for (const url of blockedDirectUrls) {
      expect(await proxy.fetchAsset(key, url)).toEqual({
        ok: false,
        error: { status: 403, message: "Forbidden" },
      });
    }
    expect(attemptedGets).toEqual([]);

    const blockedRedirectTargets = [
      "http://0.0.0.0:3773/icon.svg",
      "http://[::]:4444/icon.svg",
      "http://[::ffff:127.0.0.1]:3773/icon.svg",
      "http://[::ffff:0:0]:4444/icon.svg",
      `http://sub.localhost:${fixturePort}/__open-in-editor`,
    ];

    for (const target of blockedRedirectTargets) {
      const redirUrl = `${baseUrl}/redir-to-target?to=${encodeURIComponent(target)}`;
      expect(await proxy.fetchAsset(key, redirUrl)).toEqual({
        ok: false,
        error: { status: 403, message: "Forbidden" },
      });
    }
    // Only the initial fixture redirect hop should have been fetched, never any blocked alias target.
    expect(attemptedGets.every((u) => u.startsWith(`${baseUrl}/redir-to-target`))).toBe(true);

    proxy.dispose();
  });

  it("enforces per-tab loopback route authorization before serving from shared profileScope cache", async () => {
    const parsed = parseLoopbackRouteRules(
      JSON.stringify([
        {
          origins: ["https://preview.example.test"],
          prefixes: ["/port"],
          upstream: `http://127.0.0.1:${fixturePort}`,
        },
      ]),
      { serverPort: 3773 },
    );
    const router: LoopbackRouter = { rules: parsed.rules, install: async () => undefined };
    const proxy = createAssetProxy({
      loopbackRouter: router,
      serverPort: 3773,
      blockedPorts: new Set(),
    });

    let tab1Url = "https://preview.example.test/port/9000/";
    const sameSitePage = makeStubPage(tab1Url, [{ name: "auth", value: "tok123" }], {
      getPageUrl: () => tab1Url,
    });
    const crossSitePage = makeStubPage("https://untrusted.example.test/");

    // Both tabs share the exact same profileScope.
    const sameSiteKey = proxy.acquireGrant("sess-same", sameSitePage, "profile-shared");
    const crossSiteKey = proxy.acquireGrant("sess-cross", crossSitePage, "profile-shared");

    // 1. Direct loopback-routed URL populates cache for profile-shared.
    const warm = await proxy.fetchAsset(
      sameSiteKey,
      "https://preview.example.test/port/9000/app.css",
    );
    expect(warm.ok).toBe(true);

    // 2. Cross-site tab in the same profileScope must get 403, NOT a 200 cache hit.
    expect(
      await proxy.fetchAsset(crossSiteKey, "https://preview.example.test/port/9000/app.css"),
    ).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    // 3. Redirect chain ending at a loopback-routed URL is also blocked on cache hit for cross-site tabs.
    const redirToLoopback = `${baseUrl}/redir-to-target?to=${encodeURIComponent(
      "https://preview.example.test/port/9000/app.css",
    )}`;
    const warmRedir = await proxy.fetchAsset(sameSiteKey, redirToLoopback);
    expect(warmRedir.ok).toBe(true);
    expect(await proxy.fetchAsset(crossSiteKey, redirToLoopback)).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    // 4. Same tab navigating to a cross-site origin loses access to cached loopback-routed URLs.
    tab1Url = "https://untrusted.example.test/";
    expect(
      await proxy.fetchAsset(sameSiteKey, "https://preview.example.test/port/9000/app.css"),
    ).toEqual({
      ok: false,
      error: { status: 403, message: "Forbidden" },
    });

    proxy.dispose();
  });

  it("blocks DNS-to-loopback SSRF bypasses on initial and redirect hops while allowing valid external assets", async () => {
    const emptyRouter: LoopbackRouter = { rules: [], install: async () => undefined };
    const dnsMap: Record<string, ReadonlyArray<string>> = {
      "v4-loop.example.test": ["127.0.0.1"],
      "v6-loop.example.test": ["::1"],
      "unspec-v4.example.test": ["0.0.0.0"],
      "unspec-v6.example.test": ["::"],
      "mapped-loop.example.test": ["::ffff:127.0.0.1"],
      "dual-record.example.test": ["93.184.216.34", "127.0.0.2"],
      "public-cdn.example.test": ["93.184.216.34"],
    };
    const lookedUp: string[] = [];
    const proxy = createAssetProxy({
      loopbackRouter: emptyRouter,
      serverPort: 3773,
      blockedPorts: new Set([4444]),
      lookupHost: async (hostname) => {
        lookedUp.push(hostname);
        const addrs = dnsMap[hostname];
        if (!addrs) throw new Error(`ENOTFOUND ${hostname}`);
        return addrs;
      },
    });

    const attemptedGets: string[] = [];
    const page = makeStubPage(`${baseUrl}/`, [], {
      onRequestGet: (url) => attemptedGets.push(url),
    });
    const key = proxy.acquireGrant("sess-dns", page, "profile-dns");

    // 1. Direct hops resolving to loopback/unspecified on serverPort, blockedPorts, or /__open-in-editor -> 403
    const blockedDirect = [
      "http://v4-loop.example.test:3773/icon.svg",
      "http://v6-loop.example.test:4444/icon.svg",
      "http://unspec-v4.example.test:3773/icon.svg",
      "http://unspec-v6.example.test:4444/icon.svg",
      "http://mapped-loop.example.test:3773/icon.svg",
      "http://dual-record.example.test:3773/icon.svg",
      `http://v4-loop.example.test:${fixturePort}/__open-in-editor`,
    ];
    for (const url of blockedDirect) {
      expect(await proxy.fetchAsset(key, url)).toEqual({
        ok: false,
        error: { status: 403, message: "Forbidden" },
      });
    }

    // 2. DNS failure on a restricted port fails closed (502) without calling context.request.get.
    expect(await proxy.fetchAsset(key, "http://nxdomain.example.test:3773/icon.svg")).toEqual({
      ok: false,
      error: { status: 502, message: "Asset fetch failed" },
    });
    expect(attemptedGets).toEqual([]);

    // 3. Redirect hops to DNS-to-loopback targets -> 403, never calling context.request.get for the target.
    const blockedRedirects = [
      "http://v4-loop.example.test:3773/icon.svg",
      "http://dual-record.example.test:4444/icon.svg",
      `http://mapped-loop.example.test:${fixturePort}/__open-in-editor`,
    ];
    for (const target of blockedRedirects) {
      const redirUrl = `${baseUrl}/redir-to-target?to=${encodeURIComponent(target)}`;
      expect(await proxy.fetchAsset(key, redirUrl)).toEqual({
        ok: false,
        error: { status: 403, message: "Forbidden" },
      });
    }
    expect(attemptedGets.every((u) => u.startsWith(`${baseUrl}/redir-to-target`))).toBe(true);

    // 4. Valid external host resolving exclusively to public IP passes authorization even on port 3773.
    const externalGets: string[] = [];
    const externalPage = {
      url: () => "https://site.example.test/",
      isClosed: () => false,
      evaluate: async () => "TestBrowser/1.0",
      context: () => ({
        request: {
          get: async (url: string) => {
            externalGets.push(url);
            return {
              status: () => 200,
              headers: () => ({ "content-type": "image/svg+xml" }),
              body: async () => Buffer.from("<svg/>"),
            };
          },
        },
        cookies: async () => [],
      }),
    } as unknown as Page;
    const extKey = proxy.acquireGrant("sess-ext", externalPage, "profile-ext");
    const extOk = await proxy.fetchAsset(extKey, "https://public-cdn.example.test:3773/icon.svg");
    expect(extOk.ok).toBe(true);
    expect(externalGets).toEqual(["https://public-cdn.example.test:3773/icon.svg"]);
    expect(lookedUp).toContain("public-cdn.example.test");

    // 5. Loopback-resolved URL on a non-restricted dev port still works without breaking local assets.
    const devOk = await proxy.fetchAsset(
      extKey,
      `http://v4-loop.example.test:${fixturePort}/icon.svg`,
    );
    expect(devOk.ok).toBe(true);

    proxy.dispose();
  });

  effectIt.live(
    "revokes grants immediately on session invalidation even during post-WS-close grace window",
    () =>
      Effect.gen(function* () {
        const emptyRouter: LoopbackRouter = { rules: [], install: async () => undefined };
        const proxy = createAssetProxy({
          loopbackRouter: emptyRouter,
          serverPort: 3773,
          blockedPorts: new Set(),
          grantGraceMs: 60_000,
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => proxy.dispose()));
        const page = makeStubPage(`${baseUrl}/`);
        const sessionId = AuthSessionId.make("sess-grace-revoke");

        const invalidated = yield* Deferred.make<void>();
        const socketReleased = Promise.withResolvers<void>();
        const grantsDrained = Promise.withResolvers<void>();
        let assetKey = "";

        const domMirror: PreviewDomMirrorApi = {
          attach: (input) =>
            Effect.gen(function* () {
              assetKey = proxy.acquireGrant(input.sessionId, page, "profile-grace");
              const queue = yield* Queue.unbounded<MirrorSubscriberOutput>();
              yield* Queue.offer(queue, {
                _tag: "message",
                text: JSON.stringify({
                  t: "hello",
                  v: 1,
                  assetBase: `/api/preview-mirror/asset/${assetKey}/`,
                  assetKey,
                }),
              });
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  proxy.releaseSocket(assetKey);
                  socketReleased.resolve();
                }),
              );
              return { output: queue, receive: () => Effect.void };
            }),
          coalesceKey: () => null,
          mergeCoalesced: (_w, next) => next,
          input: async () => false,
          watching: () => false,
          pointer: () => undefined,
          asset: (key, url, accept) => proxy.fetchAsset(key, url, accept),
          revokeSession: (sid) => proxy.revokeSession(sid),
          hasSessionGrants: (sid) => proxy.hasSessionGrants(sid),
          onSessionGrantsEmpty: (sid, listener) => proxy.onSessionGrantsEmpty(sid, listener),
          clearProfileCache: (scope) => proxy.clearProfileCache(scope),
        };

        const browser = ServerBrowser.ServerBrowser.of({
          clearProfile: () => Effect.void,
          profileReporter: Effect.succeed(() => Effect.void),
          openDownload: () => Effect.succeedNone,
          answerFileChooser: () => Effect.succeed(false),
          attachViewer: () => Effect.die(new Error("unused")),
          domMirror,
        });

        const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));
        const authLayer = Layer.merge(
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateWebSocketUpgrade: () =>
              Effect.succeed({
                sessionId,
                subject: "grace-test",
                method: "bearer-access-token" as const,
                scopes: [AuthPreviewOperateScope],
              }),
          }),
          Layer.mock(SessionStore.SessionStore, {
            cookieName: "test",
            legacyCookieName: undefined,
            awaitInvalidation: () => Deferred.await(invalidated),
          }),
        );

        const services = yield* Layer.build(
          HttpRouter.serve(
            mirrorRouteLayer.pipe(
              Layer.provide(Layer.succeed(ServerBrowser.ServerBrowser, browser)),
              Layer.provide(platformLayer),
            ),
            { disableListenLog: true },
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provide(authLayer)),
        );

        const server = Context.get(services, HttpServer.HttpServer);
        const client = Context.get(services, HttpClient.HttpClient);
        const httpOrigin = HttpServer.formatAddress(server.address);
        const wsOrigin = httpOrigin.replace(/^http/, "ws");

        const helloReceived = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        const ws = new WebSocket(`${wsOrigin}/api/preview-mirror/ws?threadId=t1&tabId=tab1`);
        ws.addEventListener("message", () => helloReceived.resolve());
        ws.addEventListener("close", () => closed.resolve());
        ws.addEventListener("error", () => helloReceived.reject(new Error("ws error")));

        yield* Effect.promise(() => helloReceived.promise);
        expect(assetKey.length).toBeGreaterThan(0);

        const assetPath = `/api/preview-mirror/asset/${assetKey}/?u=${encodeURIComponent(`${baseUrl}/icon.svg`)}`;
        const whileOpen = yield* client.get(assetPath);
        expect(whileOpen.status).toBe(200);

        // Close WS cleanly -> grant enters 60s grace window.
        ws.close();
        yield* Effect.promise(() => closed.promise);
        yield* Effect.promise(() => socketReleased.promise);
        expect(proxy.hasSessionGrants(sessionId)).toBe(true);

        // Still accessible during grace window before revocation.
        const duringGrace = yield* client.get(assetPath);
        expect(duringGrace.status).toBe(200);

        // Session invalidation must revoke the grace-window grant immediately.
        const unsubEmpty = proxy.onSessionGrantsEmpty(sessionId, () => grantsDrained.resolve());
        yield* Deferred.succeed(invalidated, undefined);
        yield* Effect.promise(() => grantsDrained.promise);
        unsubEmpty();
        expect(proxy.hasSessionGrants(sessionId)).toBe(false);

        const afterInvalidation = yield* client.get(assetPath);
        expect(afterInvalidation.status).toBe(404);
      }).pipe(Effect.scoped),
  );
});
