// oxlint-disable effecttsgo/node-builtin-import -- Local HTTP fixture server for real-Chromium TabMirror integration tests.
import * as NodeHttp from "node:http";

import { it } from "@effect/vitest";
import type { MirrorServerMessage } from "@t3tools/contracts/fork/previewDomMirror";
import {
  COLLECTOR_BINDING_NAME,
  COLLECTOR_GLOBAL_API,
} from "@t3tools/shared/fork/previewDomMirror/collector";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";

import { createTabMirror, type MirrorSubscriberOutput } from "./TabMirror.ts";

let server: NodeHttp.Server;
let baseUrl = "";
let browser: Browser | null = null;

const nextMessage = Effect.fn("nextMessage")(function* (
  queue: Queue.Dequeue<MirrorSubscriberOutput>,
  predicate: (msg: MirrorServerMessage) => boolean,
) {
  while (true) {
    const item = yield* Queue.take(queue);
    if (item._tag === "gone") {
      return yield* Effect.die(new Error("mirror subscriber closed unexpectedly"));
    }
    const parsed = JSON.parse(item.text) as MirrorServerMessage;
    if (predicate(parsed)) return parsed;
  }
});

describe("PreviewDomMirror TabMirror (Chromium integration)", () => {
  beforeAll(async () => {
    server = NodeHttp.createServer((req, res) => {
      if (req.url === "/page-a") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Page A</title><style>body { height: 2000px; }</style></head>
          <body>
            <h1 id="title">Alpha</h1>
            <input id="name" type="text" value="alice" />
            <input id="pw" type="password" value="secret-pw-value" />
            <p style="width: 120px; font-size: 16px; line-height: 24px;">
              <a id="wrapped" href="/page-b">A very long wrapped link label spanning lines</a>
            </p>
          </body></html>`);
        return;
      }
      if (req.url === "/page-b") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>Page B</title></head><body><h1 id="b">Beta</h1></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.live(
    "isolates collector globals, redacts passwords, streams ops, advances epochs on navigation, and scopes targeted snapshots",
    () =>
      Effect.gen(function* () {
        const context = yield* Effect.promise(() =>
          browser!.newContext({ viewport: { width: 800, height: 600 } }),
        );
        const page = yield* Effect.promise(() => context.newPage());
        yield* Effect.addFinalizer(() => Effect.promise(() => context.close()));

        yield* Effect.promise(() =>
          page.goto(`${baseUrl}/page-a`, { waitUntil: "domcontentloaded" }),
        );

        const mirror = createTabMirror({
          page,
          idleLingerMs: 60_000,
          onIdleCleanup: () => undefined,
          onPageClosed: () => undefined,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => mirror.dispose()));

        const sub1 = mirror.addSubscriber({
          id: "sub-1",
          clientId: "client-1",
          sessionId: "sess-1",
          assetKey: "key-1",
          queue: yield* Queue.unbounded<MirrorSubscriberOutput>(),
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => sub1.detach()));

        const hello = yield* nextMessage(sub1.output, (m) => m.t === "hello");
        expect(hello.t).toBe("hello");

        const doc1 = yield* nextMessage(sub1.output, (m) => m.t === "doc");
        expect(doc1).toEqual({ t: "doc", e: 1 });

        const snap1 = yield* nextMessage(sub1.output, (m) => m.t === "snap" && m.last);
        expect(snap1.t).toBe("snap");
        const snapJson = JSON.stringify(snap1);
        expect(snapJson).toContain("Alpha");
        expect(snapJson).not.toContain("secret-pw-value");

        const verdict1 = yield* nextMessage(sub1.output, (m) => m.t === "verdict");
        expect(verdict1).toMatchObject({ t: "verdict", e: 1, mode: "dom" });

        // I7: main world must not see collector binding or global API.
        const mainGlobals = yield* Effect.promise(() =>
          page.evaluate(
            ([bindingName, apiKey]) => ({
              binding: typeof (globalThis as unknown as Record<string, unknown>)[bindingName!],
              api: typeof (globalThis as unknown as Record<string, unknown>)[apiKey!],
            }),
            [COLLECTOR_BINDING_NAME, COLLECTOR_GLOBAL_API] as const,
          ),
        );
        expect(mainGlobals).toEqual({ binding: "undefined", api: "undefined" });

        // Mutate DOM -> ops batch arrives with seq 1
        yield* Effect.promise(() =>
          page.evaluate(() => {
            const doc = (
              globalThis as unknown as {
                document: { getElementById: (id: string) => { textContent: string } | null };
              }
            ).document;
            doc.getElementById("title")!.textContent = "Alpha Updated";
          }),
        );
        const ops1 = yield* nextMessage(sub1.output, (m) => m.t === "ops");
        expect(ops1.t).toBe("ops");
        if (ops1.t === "ops") {
          expect(ops1.e).toBe(1);
          expect(ops1.s).toBe(1);
          expect(JSON.stringify(ops1.d)).toContain("Alpha Updated");
        }

        // Join 2nd subscriber -> receives targeted snap with reqId; does not reset sub1
        const sub2 = mirror.addSubscriber({
          id: "sub-2",
          clientId: "client-2",
          sessionId: "sess-1",
          assetKey: "key-1",
          queue: yield* Queue.unbounded<MirrorSubscriberOutput>(),
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => sub2.detach()));
        const snap2 = yield* nextMessage(sub2.output, (m) => m.t === "snap" && m.last);
        if (snap2.t === "snap") {
          expect(snap2.reqId).toBe("join-sub-2");
          expect(JSON.stringify(snap2)).toContain("Alpha Updated");
        }

        // Find wrapped link node ID and verify multi-rect hit-testing via resolvePoint
        const wrappedAdd =
          snap1.t === "snap"
            ? snap1.add.find((op) => op.node.t === 1 && op.node.attrs?.id === "wrapped")
            : undefined;
        expect(wrappedAdd).toBeDefined();
        const pt0 = yield* Effect.promise(() =>
          mirror.resolvePoint(wrappedAdd!.node.id, 0, 0.5, 0.5, false),
        );
        const pt1 = yield* Effect.promise(() =>
          mirror.resolvePoint(wrappedAdd!.node.id, 1, 0.5, 0.5, false),
        );
        expect(pt0).not.toBeNull();
        expect(pt1).not.toBeNull();
        expect(pt1!.y).toBeGreaterThan(pt0!.y);

        // Origin-tagged scroll from client-1 reaches client-2 without echoing back to client-1
        yield* Effect.promise(() => mirror.setScroll(0, 0, 240, "client-1"));
        const scrollToSub2 = yield* nextMessage(sub2.output, (m) => m.t === "scroll");
        expect(scrollToSub2).toMatchObject({ t: "scroll", e: 1, node: 0, top: 240 });

        // Navigate to Page B -> epoch advances to 2 and fresh snapshot arrives
        yield* Effect.promise(() =>
          page.goto(`${baseUrl}/page-b`, { waitUntil: "domcontentloaded" }),
        );
        const doc2 = yield* nextMessage(sub1.output, (m) => m.t === "doc" && m.e === 2);
        expect(doc2).toEqual({ t: "doc", e: 2 });
        const snapB = yield* nextMessage(sub1.output, (m) => m.t === "snap" && m.e === 2 && m.last);
        expect(JSON.stringify(snapB)).toContain("Beta");
      }).pipe(Effect.scoped),
  );
});

interface FakeCdpSession {
  readonly sent: Array<{ readonly method: string; readonly params?: unknown }>;
  detached: boolean;
  readonly emit: (event: string, payload: unknown) => void;
  readonly on: (event: string, listener: (payload: unknown) => void) => void;
  readonly send: (method: string, params?: unknown) => Promise<unknown>;
  readonly detach: () => Promise<void>;
}

function createFakeCdpSession(
  overrides?: (method: string, params?: unknown) => Promise<unknown> | undefined,
): FakeCdpSession {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const session: FakeCdpSession = {
    sent: [],
    detached: false,
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) {
        listener(payload);
      }
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    async send(method, params) {
      session.sent.push({ method, params });
      const custom = overrides?.(method, params);
      if (custom !== undefined) return custom;
      switch (method) {
        case "Page.addScriptToEvaluateOnNewDocument":
          return { identifier: "script-1" };
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "frame-main" } } };
        case "Page.createIsolatedWorld":
          return { executionContextId: 10 };
        case "Runtime.evaluate":
          return { result: { value: true } };
        default:
          return {};
      }
    },
    async detach() {
      session.detached = true;
    },
  };
  return session;
}

function createFakePage(nextSession: () => Promise<FakeCdpSession>): Page {
  return {
    isClosed: () => false,
    on: () => undefined,
    off: () => undefined,
    context: () => ({
      newCDPSession: nextSession,
    }),
  } as unknown as Page;
}

describe("PreviewDomMirror TabMirror edge cases", () => {
  it.live(
    "re-sends setObserving(false) on a new document when all subscribers have wantDom=false",
    () =>
      Effect.gen(function* () {
        const session = createFakeCdpSession();
        const mirror = createTabMirror({
          page: createFakePage(async () => session),
          idleLingerMs: 60_000,
          onIdleCleanup: () => undefined,
          onPageClosed: () => undefined,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => mirror.dispose()));

        const sub = mirror.addSubscriber({
          id: "sub-1",
          clientId: "client-1",
          sessionId: "sess-1",
          assetKey: "key-1",
          queue: yield* Queue.unbounded<MirrorSubscriberOutput>(),
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => sub.detach()));

        // Wait for ensureArmed() to register listeners and run initial Runtime.evaluate.
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            expect(session.sent.some((call) => call.method === "Runtime.evaluate")).toBe(true);
          }),
        );

        // Boot doc 1, then pause observation via wantDom=false.
        session.emit("Runtime.bindingCalled", {
          name: COLLECTOR_BINDING_NAME,
          payload: JSON.stringify({ k: "doc", tok: "doc-1" }),
          executionContextId: 10,
        });
        yield* nextMessage(sub.output, (m) => m.t === "doc" && m.e === 1);

        yield* sub.receive({ t: "want", dom: false });
        const disableOnDoc1 = session.sent.filter(
          (call) =>
            call.method === "Runtime.evaluate" &&
            typeof (call.params as { expression?: string } | undefined)?.expression === "string" &&
            (call.params as { expression: string }).expression.includes("setObserving(false)"),
        );
        expect(disableOnDoc1).toHaveLength(1);

        // Navigate to doc 2 in a new isolated context while wantDom is still false.
        session.sent.length = 0;
        session.emit("Runtime.bindingCalled", {
          name: COLLECTOR_BINDING_NAME,
          payload: JSON.stringify({ k: "doc", tok: "doc-2" }),
          executionContextId: 11,
        });
        yield* nextMessage(sub.output, (m) => m.t === "doc" && m.e === 2);

        const disableOnDoc2 = session.sent.filter(
          (call) =>
            call.method === "Runtime.evaluate" &&
            (call.params as { contextId?: number; expression?: string } | undefined)?.contextId ===
              11 &&
            (call.params as { expression?: string }).expression?.includes("setObserving(false)"),
        );
        expect(disableOnDoc2).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.live(
    "rolls back partial CDP state on ensureArmed failures so later retries re-arm cleanly",
    () =>
      Effect.gen(function* () {
        const sessions: Array<FakeCdpSession> = [];
        let attempt = 0;
        const mirror = createTabMirror({
          page: createFakePage(async () => {
            attempt += 1;
            if (attempt === 1) {
              const s1 = createFakeCdpSession((method) =>
                method === "Runtime.addBinding" ? Promise.reject(new Error("mid-nav")) : undefined,
              );
              sessions.push(s1);
              return s1;
            }
            if (attempt === 2) {
              const s2 = createFakeCdpSession((method) =>
                method === "Page.createIsolatedWorld"
                  ? Promise.reject(new Error("frame-detached"))
                  : undefined,
              );
              sessions.push(s2);
              return s2;
            }
            const s3 = createFakeCdpSession((method) => {
              if (method === "Runtime.evaluate") {
                s3.emit("Runtime.bindingCalled", {
                  name: COLLECTOR_BINDING_NAME,
                  payload: JSON.stringify({ k: "doc", tok: "doc-recovered" }),
                  executionContextId: 10,
                });
                return Promise.resolve({ result: { value: true } });
              }
              return undefined;
            });
            sessions.push(s3);
            return s3;
          }),
          idleLingerMs: 60_000,
          onIdleCleanup: () => undefined,
          onPageClosed: () => undefined,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => mirror.dispose()));

        // Attempt 1 fails before Page.addScriptToEvaluateOnNewDocument.
        const sub1 = mirror.addSubscriber({
          id: "sub-1",
          clientId: "client-1",
          sessionId: "sess-1",
          assetKey: "key-1",
          queue: yield* Queue.unbounded<MirrorSubscriberOutput>(),
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => sub1.detach()));

        yield* Effect.promise(() =>
          vi.waitFor(() => {
            expect(sessions[0]?.detached).toBe(true);
          }),
        );
        expect(sessions).toHaveLength(1);
        expect(
          sessions[0]!.sent.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument"),
        ).toBe(false);

        // Attempt 2 (triggered via resync) fails after Page.addScriptToEvaluateOnNewDocument -> removes script and detaches.
        yield* sub1.receive({ t: "resync", e: 0, reason: "retry-1", reqId: "r-1" });
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            expect(sessions[1]?.detached).toBe(true);
          }),
        );
        expect(sessions).toHaveLength(2);
        expect(
          sessions[1]!.sent.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument"),
        ).toBe(true);

        // Attempt 3 succeeds and delivers doc to the subscriber.
        yield* sub1.receive({ t: "resync", e: 0, reason: "retry-2", reqId: "r-2" });
        const doc = yield* nextMessage(sub1.output, (m) => m.t === "doc");
        expect(doc).toEqual({ t: "doc", e: 1 });
        expect(sessions).toHaveLength(3);
        expect(sessions[2]!.detached).toBe(false);
      }).pipe(Effect.scoped),
  );
});
