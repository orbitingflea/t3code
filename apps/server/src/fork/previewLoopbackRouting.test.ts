// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Runs local loopback HTTP fixtures and browser-context fetch inside Playwright evaluate.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chromium } from "playwright-core";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { installPdfDocumentNavigation } from "../preview/PdfDocumentNavigation.ts";
import {
  forwardLoopbackHttpRequest,
  make,
  makeRouter,
  matchLoopbackRoute,
  parseLoopbackRouteRules,
  rewriteLoopbackRedirectLocation,
  SERVER_BROWSER_LOOPBACK_ROUTES_ENV,
} from "./previewLoopbackRouting.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

async function startTestServer(
  handler: (req: NodeHttp.IncomingMessage, body: Buffer, res: NodeHttp.ServerResponse) => void,
) {
  const recorded: Array<RecordedRequest> = [];
  const server = NodeHttp.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      recorded.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as NodeNet.AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return {
    port: address.port,
    origin: `http://127.0.0.1:${address.port}`,
    recorded,
    close,
  };
}

function findPlaywrightChromiumExecutable(): string | null {
  try {
    const candidate = chromium.executablePath();
    if (candidate && NodeFS.existsSync(candidate)) return candidate;
  } catch {
    // Fall through to PLAYWRIGHT_BROWSERS_PATH scan.
  }
  const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!cacheDir || !NodeFS.existsSync(cacheDir)) return null;
  for (const entry of NodeFS.readdirSync(cacheDir)) {
    if (!entry.startsWith("chromium")) continue;
    for (const rel of [
      NodePath.join(entry, "chrome-linux", "chrome"),
      NodePath.join(entry, "chrome-linux", "headless_shell"),
      NodePath.join(entry, "chrome-linux64", "chrome"),
      NodePath.join(entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
    ]) {
      const full = NodePath.join(cacheDir, rel);
      if (NodeFS.existsSync(full)) return full;
    }
  }
  return null;
}

describe("parseLoopbackRouteRules", () => {
  it("parses valid rules, normalizes origins and prefixes, and auto-blocks upstream and server ports", () => {
    const raw = JSON.stringify([
      {
        origins: ["https://preview.example.test/", "https://board.example.test"],
        prefixes: ["/port/", "/home/demo/", "/tmp"],
        upstream: "http://127.0.0.1:18080/",
        blockedPorts: [9000, "9001"],
      },
    ]);
    const parsed = parseLoopbackRouteRules(raw, {
      blockedPorts: new Set([18090]),
      serverPort: 18070,
    });
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rules).toHaveLength(1);
    const rule = parsed.rules[0]!;
    expect([...rule.origins]).toEqual([
      "https://preview.example.test",
      "https://board.example.test",
    ]);
    expect(rule.prefixes).toEqual(["/port", "/home/demo", "/tmp"]);
    expect(rule.upstream).toBe("http://127.0.0.1:18080");
    expect(rule.upstreamOrigin).toBe("http://127.0.0.1:18080");
    expect(rule.blockedPorts.has(18080)).toBe(true);
    expect(rule.blockedPorts.has(18070)).toBe(true);
    expect(rule.blockedPorts.has(18090)).toBe(true);
    expect(rule.blockedPorts.has(9000)).toBe(true);
    expect(rule.blockedPorts.has(9001)).toBe(true);
  });

  it("rejects non-loopback upstreams, root prefix, traversal prefixes, and invalid origins while keeping valid entries", () => {
    const raw = JSON.stringify([
      {
        origins: ["https://preview.example.test"],
        prefixes: ["/"],
        upstream: "http://127.0.0.1:18080",
      },
      {
        origins: ["https://preview.example.test"],
        prefixes: ["/home/../etc"],
        upstream: "http://127.0.0.1:18080",
      },
      {
        origins: ["https://preview.example.test"],
        prefixes: ["/port"],
        upstream: "http://192.168.1.5:18080",
      },
      {
        origins: ["https://preview.example.test/subpath"],
        prefixes: ["/port"],
        upstream: "http://127.0.0.1:18080",
      },
      {
        origins: ["https://ok.example.test"],
        prefixes: ["/port"],
        upstream: "http://localhost:18080",
      },
    ]);
    const parsed = parseLoopbackRouteRules(raw);
    expect(parsed.warnings).toHaveLength(4);
    expect(parsed.rules).toHaveLength(1);
    expect([...parsed.rules[0]!.origins]).toEqual(["https://ok.example.test"]);
  });

  it.effect("loads rules from HostProcess.Environment and ServerConfig", () =>
    Effect.gen(function* () {
      const router = yield* make();
      expect(router.rules).toHaveLength(1);
      expect(router.rules[0]!.blockedPorts.has(18080)).toBe(true);
      expect(router.rules[0]!.blockedPorts.has(7777)).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-loopback-config-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          Layer.succeed(HostProcess.Environment, {
            [SERVER_BROWSER_LOOPBACK_ROUTES_ENV]: JSON.stringify([
              {
                origins: ["https://preview.example.test"],
                prefixes: ["/port", "/tmp"],
                upstream: "http://127.0.0.1:18080",
              },
            ]),
            T3CODE_PORT_PROXY_BLOCKED_PORTS: "7777",
          }),
        ),
      ),
    ),
  );
});

describe("matchLoopbackRoute security and path normalization", () => {
  const { rules } = parseLoopbackRouteRules(
    JSON.stringify([
      {
        origins: ["https://preview.example.test"],
        prefixes: ["/port", "/home/demo", "/tmp"],
        upstream: "http://127.0.0.1:18080",
      },
    ]),
    { serverPort: 18070 },
  );

  it("forwards allowed origin and prefix paths while bypassing unrelated origins and paths", () => {
    expect(matchLoopbackRoute(rules, "https://example.com/port/3000/")).toEqual({ _tag: "Bypass" });
    expect(matchLoopbackRoute(rules, "https://preview.example.test/chat/")).toEqual({
      _tag: "Bypass",
    });
    expect(matchLoopbackRoute(rules, "https://preview.example.test/portal/3000/")).toEqual({
      _tag: "Bypass",
    });
    expect(matchLoopbackRoute(rules, "https://preview.example.test/home/demo2/a.html")).toEqual({
      _tag: "Bypass",
    });

    const matchedPort = matchLoopbackRoute(rules, "https://preview.example.test/port/3000/app?x=1");
    expect(matchedPort).toMatchObject({
      _tag: "Forward",
      targetUrl: "http://127.0.0.1:18080/port/3000/app?x=1",
      publicOrigin: "https://preview.example.test",
    });

    const matchedFile = matchLoopbackRoute(
      rules,
      "https://preview.example.test/home/demo/report%201.html",
    );
    expect(matchedFile).toMatchObject({
      _tag: "Forward",
      targetUrl: "http://127.0.0.1:18080/home/demo/report%201.html",
    });
  });

  it("blocks traversal escapes, blocked ports, leading-zero blocked ports, and __open-in-editor", () => {
    // WHATWG URL already resolves single-encoded %2e%2e out of /home/demo -> bypassed (never hits loopback).
    expect(
      matchLoopbackRoute(rules, "https://preview.example.test/home/demo/%2e%2e/%2e%2e/etc/passwd"),
    ).toEqual({ _tag: "Bypass" });

    for (const url of [
      "https://preview.example.test/home/demo/%252e%252e/%252e%252e/etc/passwd",
      "https://preview.example.test/home/demo/%5c..%5c..%5cetc/passwd",
      "https://preview.example.test/home/demo/file%00.html",
      "https://preview.example.test/port/18080",
      "https://preview.example.test/port/18080/etc/passwd",
      "https://preview.example.test/port/018080/etc/passwd",
      "https://preview.example.test/port/%31%38%30%38%30/etc/passwd",
      "https://preview.example.test/port/18070/",
      "https://preview.example.test/port/3000/..%2f18080/etc/passwd",
      "https://preview.example.test/port/3000/__open-in-editor?file=/etc/passwd",
      "https://preview.example.test/port/3000/%5f%5fopen-in-editor",
      "https://preview.example.test/port/3000/sub/..%2f__open-in-editor/x",
    ]) {
      expect(matchLoopbackRoute(rules, url), url).toMatchObject({ _tag: "Forbidden" });
    }
  });

  it("blocks cross-site subresource and mutating requests while allowing top-level GET navigations", () => {
    expect(
      matchLoopbackRoute(rules, "https://preview.example.test/port/3000/", {
        method: "GET",
        secFetchSite: "cross-site",
        secFetchDest: "document",
      }),
    ).toMatchObject({ _tag: "Forward" });

    expect(
      matchLoopbackRoute(rules, "https://preview.example.test/port/3000/api", {
        method: "POST",
        secFetchSite: "cross-site",
        secFetchDest: "empty",
      }),
    ).toEqual({ _tag: "Forbidden", reason: "cross_site" });

    expect(
      matchLoopbackRoute(rules, "https://preview.example.test/home/demo/notes.html", {
        method: "GET",
        secFetchSite: "cross-site",
        secFetchDest: "iframe",
      }),
    ).toEqual({ _tag: "Forbidden", reason: "cross_site" });
  });

  it("rewrites only loopback-origin redirect Locations and preserves relative Locations", () => {
    expect(
      rewriteLoopbackRedirectLocation(
        "/port/3000/",
        "http://127.0.0.1:18080",
        "https://preview.example.test",
      ),
    ).toBe("/port/3000/");
    expect(
      rewriteLoopbackRedirectLocation(
        "./subdir/",
        "http://127.0.0.1:18080",
        "https://preview.example.test",
      ),
    ).toBe("./subdir/");
    expect(
      rewriteLoopbackRedirectLocation(
        "http://127.0.0.1:18080/port/3000/next?a=1#h",
        "http://127.0.0.1:18080",
        "https://preview.example.test",
      ),
    ).toBe("https://preview.example.test/port/3000/next?a=1#h");
    expect(
      rewriteLoopbackRedirectLocation(
        "https://external.example.com/ok",
        "http://127.0.0.1:18080",
        "https://preview.example.test",
      ),
    ).toBe("https://external.example.com/ok");
  });
});

describe("forwardLoopbackHttpRequest transport behavior", () => {
  it("preserves multiple Set-Cookie headers, 302 redirects, binary POST bodies, and aborts SSE streams with 204", async () => {
    const server = await startTestServer((req, body, res) => {
      if (req.url === "/port/3000") {
        res.writeHead(302, { Location: `${server.origin}/port/3000/` });
        res.end();
        return;
      }
      if (req.url === "/port/3000/cookies") {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Set-Cookie": ["a=1; Path=/; HttpOnly", "b=2; Path=/"],
        });
        res.end("ok");
        return;
      }
      if (req.url === "/port/3000/echo") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(body);
        return;
      }
      if (req.url === "/port/3000/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.write("data: hello\n\n");
        // Intentionally never end the SSE stream.
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    try {
      const redirectRes = await forwardLoopbackHttpRequest({
        targetUrl: `${server.origin}/port/3000`,
        method: "GET",
        headers: { "accept-encoding": "identity" },
        body: null,
        upstreamOrigin: server.origin,
        publicOrigin: "https://preview.example.test",
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.find((h) => h.name === "location")?.value).toBe(
        "https://preview.example.test/port/3000/",
      );

      const cookieRes = await forwardLoopbackHttpRequest({
        targetUrl: `${server.origin}/port/3000/cookies`,
        method: "GET",
        headers: { "accept-encoding": "identity" },
        body: null,
        upstreamOrigin: server.origin,
        publicOrigin: "https://preview.example.test",
      });
      expect(cookieRes.headers.filter((h) => h.name === "set-cookie").map((h) => h.value)).toEqual([
        "a=1; Path=/; HttpOnly",
        "b=2; Path=/",
      ]);

      const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
      const postRes = await forwardLoopbackHttpRequest({
        targetUrl: `${server.origin}/port/3000/echo`,
        method: "POST",
        headers: {
          "accept-encoding": "identity",
          "content-type": "application/octet-stream",
          "content-length": String(payload.length),
        },
        body: payload,
        upstreamOrigin: server.origin,
        publicOrigin: "https://preview.example.test",
      });
      expect(postRes.status).toBe(200);
      expect(postRes.body.equals(payload)).toBe(true);

      const sseRes = await forwardLoopbackHttpRequest({
        targetUrl: `${server.origin}/port/3000/events`,
        method: "GET",
        headers: { "accept-encoding": "identity" },
        body: null,
        upstreamOrigin: server.origin,
        publicOrigin: "https://preview.example.test",
        timeoutMs: 2_000,
      });
      expect(sseRes.status).toBe(204);
      expect(sseRes.body.length).toBe(0);

      await expect(
        forwardLoopbackHttpRequest({
          targetUrl: `${server.origin}/port/3000/cookies`,
          method: "GET",
          headers: { "accept-encoding": "identity" },
          body: null,
          upstreamOrigin: server.origin,
          publicOrigin: "https://preview.example.test",
          maxResponseBytes: 1,
        }),
      ).rejects.toThrow(/size limit/i);
    } finally {
      await server.close();
    }
  });
});

describe("Playwright BrowserContext loopback integration", () => {
  const executablePath = findPlaywrightChromiumExecutable();

  it.skipIf(executablePath === null)(
    "routes local preview URLs to loopback while preserving public URL, redirects, cookies, POST, SSE, 403 blocks, and CDP Fetch.enable",
    async () => {
      const server = await startTestServer((req, body, res) => {
        if (req.url === "/port/3000") {
          res.writeHead(302, { Location: "/port/3000/" });
          res.end();
          return;
        }
        if (req.url === "/port/3000/") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": ["session_a=alpha; Path=/port/3000/", "session_b=beta; Path=/port/3000/"],
          });
          res.end(
            `<!doctype html><html><head><title>Loopback Preview</title></head><body><div id="status">loading</div><a id="popup-link" target="_blank" href="/port/3000/popup">popup</a><script src="./app.js"></script></body></html>`,
          );
          return;
        }
        if (req.url === "/port/3000/popup") {
          res.writeHead(302, { Location: "/port/3000/popup/" });
          res.end();
          return;
        }
        if (req.url === "/port/3000/popup/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><head><title>Loopback Popup</title></head><body>ok</body></html>`,
          );
          return;
        }
        if (req.url === "/port/3000/app.js") {
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(`document.getElementById("status").textContent = "script-loaded";`);
          return;
        }
        if (req.url === "/port/3000/whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              cookie: req.headers.cookie ?? "",
              forwardedHost: req.headers["x-forwarded-host"] ?? "",
              forwardedProto: req.headers["x-forwarded-proto"] ?? "",
              bodyHex: body.toString("hex"),
            }),
          );
          return;
        }
        if (req.url === "/port/3000/events") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("data: ping\n\n");
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      const browser = await chromium.launch({
        executablePath: executablePath!,
        headless: true,
        args: ["--disable-gpu"],
      });

      try {
        const { rules } = parseLoopbackRouteRules(
          JSON.stringify([
            {
              origins: ["https://preview.example.test"],
              prefixes: ["/port", "/files"],
              upstream: server.origin,
            },
          ]),
        );
        const router = makeRouter(rules);
        const context = await browser.newContext();
        const page = await context.newPage();
        await router.install(context, page);
        const cdp = await context.newCDPSession(page);
        await installPdfDocumentNavigation(cdp, { handleAuthRequests: true });

        // 1. Bare /port/3000 redirects to /port/3000/, keeps public URL, and loads relative ./app.js.
        const response = await page.goto("https://preview.example.test/port/3000", {
          waitUntil: "load",
          timeout: 10_000,
        });
        expect(response?.status()).toBe(200);
        expect(page.url()).toBe("https://preview.example.test/port/3000/");
        expect(await page.title()).toBe("Loopback Preview");
        expect(await page.textContent("#status")).toBe("script-loaded");

        // 1b. target="_blank" popups (including initial 302 redirect) are intercepted race-free.
        const [popup] = await Promise.all([
          context.waitForEvent("page"),
          page.click("#popup-link"),
        ]);
        await popup.waitForLoadState("load");
        expect(popup.url()).toBe("https://preview.example.test/port/3000/popup/");
        expect(await popup.title()).toBe("Loopback Popup");
        await popup.close();

        // 2. Both Set-Cookie values were stored and sent back on POST along with binary payload.
        const postResult = await page.evaluate(async () => {
          const res = await fetch("/port/3000/whoami", {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
          });
          const json = (await res.json()) as {
            readonly cookie: string;
            readonly forwardedHost: string;
            readonly forwardedProto: string;
            readonly bodyHex: string;
          };
          return { status: res.status, json };
        });
        expect(postResult.status).toBe(200);
        expect(postResult.json.cookie).toContain("session_a=alpha");
        expect(postResult.json.cookie).toContain("session_b=beta");
        expect(postResult.json.forwardedHost).toBe("preview.example.test");
        expect(postResult.json.forwardedProto).toBe("https");
        expect(postResult.json.bodyHex).toBe("deadbeef");

        // 3. Infinite SSE stream returns 204 immediately instead of hanging.
        const sseStatus = await page.evaluate(async () => {
          const res = await fetch("/port/3000/events");
          return res.status;
        });
        expect(sseStatus).toBe(204);

        // 4. Blocked paths return 403 and never reach the loopback upstream.
        const countBefore = server.recorded.length;
        const blockedStatuses = await page.evaluate(
          async ({ selfPort }) => {
            const urls = [
              `/port/${selfPort}/etc/passwd`,
              "/port/3000/__open-in-editor?file=/etc/passwd",
              "/files/%252e%252e/etc/passwd",
            ];
            return Promise.all(urls.map(async (url) => (await fetch(url)).status));
          },
          { selfPort: server.port },
        );
        expect(blockedStatuses).toEqual([403, 403, 403]);
        expect(server.recorded.length).toBe(countBefore);

        // 4b. Cross-site POST fetch and cross-site iframes (including no-referrer) are blocked
        // in real Chromium even when CDP Fetch.requestPaused omits Sec-Fetch-* headers.
        const evilServer = await startTestServer((req, _body, res) => {
          if (req.url === "/attack.html") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<!doctype html><html><body>
                <iframe id="frame-ref" src="https://preview.example.test/port/3000/whoami"></iframe>
                <iframe id="frame-noref" referrerpolicy="no-referrer" src="https://preview.example.test/port/3000/whoami"></iframe>
                <a id="top-link" href="https://preview.example.test/port/3000/whoami">open</a>
              </body></html>`,
            );
            return;
          }
          res.writeHead(404);
          res.end("not found");
        });
        try {
          await context.addCookies([
            {
              name: "strict_tok",
              value: "secret",
              url: "https://preview.example.test/port/3000/",
              sameSite: "Strict",
            },
            {
              name: "lax_tok",
              value: "visible",
              url: "https://preview.example.test/port/3000/",
              sameSite: "Lax",
            },
          ]);
          const beforeAttack = server.recorded.length;
          await page.goto(`${evilServer.origin}/attack.html`, {
            waitUntil: "load",
            timeout: 10_000,
          });
          await page.evaluate(async () => {
            await fetch("https://preview.example.test/port/3000/whoami", {
              method: "POST",
              mode: "no-cors",
              body: "csrf",
            });
            await fetch("https://preview.example.test/port/3000/whoami", {
              method: "GET",
              mode: "no-cors",
              referrerPolicy: "no-referrer",
            });
          });
          expect(server.recorded.length).toBe(beforeAttack);

          // Top-level cross-site GET navigation succeeds while withholding SameSite=Strict cookies.
          await Promise.all([
            page.waitForURL("https://preview.example.test/port/3000/whoami", { timeout: 10_000 }),
            page.click("#top-link"),
          ]);
          const topNavPayload = JSON.parse((await page.textContent("body")) ?? "{}") as {
            readonly cookie?: string;
          };
          expect(topNavPayload.cookie ?? "").toContain("lax_tok=visible");
          expect(topNavPayload.cookie ?? "").not.toContain("strict_tok=secret");
        } finally {
          await evilServer.close();
        }

        // 5. Closing the loopback upstream fails with ERR_CONNECTION_REFUSED instead of falling back to public DNS.
        await server.close();
        await expect(
          page.goto("https://preview.example.test/port/3000/", {
            waitUntil: "commit",
            timeout: 5_000,
          }),
        ).rejects.toThrow(/ERR_CONNECTION_REFUSED/);

        await context.close();
      } finally {
        await browser.close();
        await server.close();
      }
    },
  );
});
