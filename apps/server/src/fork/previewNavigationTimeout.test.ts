import * as NodeEvents from "node:events";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewAutomationStatus } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "../preview/DesktopBrowserChannel.ts";
import * as Manager from "../preview/Manager.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { ServerSettingsService } from "../serverSettings.ts";

interface FakeNavigationRequest {
  readonly url: () => string;
  readonly method: () => string;
  readonly isNavigationRequest: () => boolean;
  readonly frame: () => unknown;
  readonly redirectedFrom: () => null;
  readonly failure: () => { readonly errorText: string } | null;
}

const contexts: Array<ReturnType<typeof makeContext>> = [];
let nextGotoBehavior:
  | ((url: string, page: ReturnType<typeof makeContext>["page"]) => Promise<void>)
  | null = null;

vi.mock("../preview/ServerBrowserContexts.ts", () => ({
  grantPreviewPermissions: async () => {},
  pagePainting: async () => undefined,
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    async contextFor() {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

const timeoutError = (url: string) =>
  Object.assign(
    new Error(`page.goto: Timeout 15000ms exceeded.\nCall log:\n  - navigating to "${url}"`),
    {
      name: "TimeoutError",
    },
  );

function makeNavigationRequest(
  page: unknown,
  url: string,
  errorText?: string,
): FakeNavigationRequest {
  return {
    url: () => url,
    method: () => "GET",
    isNavigationRequest: () => true,
    frame: () => page,
    redirectedFrom: () => null,
    failure: () => (errorText === undefined ? null : { errorText }),
  };
}

function makeSession(onStopLoading: () => void) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, callback: (...args: unknown[]) => void) => events.on(name, callback)),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Page.stopLoading") {
        onStopLoading();
        return {};
      }
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") return { data: "ZnJhbWU=" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const world = (input as { worldName?: string }).worldName;
        if (world === "t3-preview-viewport") return { executionContextId: 9 };
        if (world === "t3-preview-title") return { executionContextId: 11 };
        return { executionContextId: 1 };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11) {
        return new Promise(() => {});
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 9) {
        return { result: { value: { width: 1280, height: 800 } } };
      }
      return { result: { value: [] } };
    }),
  };
}

function makeContext() {
  const events = new NodeEvents.EventEmitter();
  const sessions: Array<ReturnType<typeof makeSession>> = [];
  let url = "about:blank";
  let viewport: ReturnType<Page["viewportSize"]> = { width: 1280, height: 800 };
  let closed = false;
  let activeRequest: FakeNavigationRequest | null = null;
  let activeErrorText: string | undefined;

  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    setUrl: (next: string) => {
      url = next;
    },
    title: vi.fn(async () => (url === "about:blank" ? "" : "Loaded page")),
    viewportSize: vi.fn(() => viewport),
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string) => {
      const behavior = nextGotoBehavior;
      nextGotoBehavior = null;
      if (behavior) {
        await behavior(next, page);
        return;
      }
      const req = makeNavigationRequest(page, next);
      activeRequest = req;
      events.emit("request", req);
      url = next;
      activeRequest = null;
      events.emit("load");
    }),
    reload: vi.fn(async () => {
      const req = makeNavigationRequest(page, url);
      events.emit("request", req);
      events.emit("load");
    }),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    exposeFunction: vi.fn(async () => {}),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (closed) return;
      closed = true;
      events.emit("close");
    }),
    startPendingRequest: (next: string) => {
      activeErrorText = undefined;
      const req: FakeNavigationRequest = {
        url: () => next,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        redirectedFrom: () => null,
        failure: () => (activeErrorText === undefined ? null : { errorText: activeErrorText }),
      };
      activeRequest = req;
      events.emit("request", req);
      return req;
    },
  };

  const context = {
    page,
    sessions,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    route: vi.fn(async () => {}),
    on: vi.fn(),
    newCDPSession: async () => {
      const session = makeSession(() => {
        if (activeRequest !== null) {
          const req = activeRequest;
          activeRequest = null;
          activeErrorText = "net::ERR_ABORTED";
          events.emit("requestfailed", req);
        }
      });
      sessions.push(session);
      return session;
    },
    close: vi.fn(async () => {
      await page.close();
    }),
  };
  return context;
}

const threadId = ThreadId.make("nav-timeout-thread");
const environmentId = EnvironmentId.make("nav-timeout-environment");
const scope = {
  environmentId,
  thread: {
    threadId,
    providerSessionId: "agent-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  requestNamespace: "nav-timeout-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const layer = ServerBrowser.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Broker.layer,
      Manager.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused descriptor"),
      }),
      Layer.succeed(PreviewBrowser.PreviewBrowser, {
        executable: Effect.die("mock Chromium does not need an executable"),
        installed: Effect.die("mock Chromium does not need an executable"),
      }),
      Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
        available: false,
        awaitAttached: () => Effect.succeed(false),
        awaitShown: () => Effect.succeed(false),
        detached: Stream.never,
        attached: Stream.never,
        isAttached: () => Effect.succeed(false),
        isShown: () => false,
        isRecording: () => false,
        loadFailure: () => undefined,
        endpoint: () => Effect.die("no desktop"),
        pointer: () => Effect.void,
        viewerSize: () => Effect.void,
        turn: () => Effect.void,
      }),
      PreviewAgentActivity.layer,
      ServerSettingsService.layerTest(),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-nav-timeout-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const flush = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow);

beforeEach(() => {
  contexts.length = 0;
  nextGotoBehavior = null;
});

it.effect(
  "reports LoadFailed ERR_TIMED_OUT when an initial user navigation times out, stops loading, and retries on reload",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const manager = yield* Manager.PreviewManager;
        const broker = yield* Broker.PreviewAutomationBroker;
        yield* Effect.yieldNow;

        const targetUrl = "https://preview.example.test/port/3000/";
        const opened = yield* manager.open({ threadId, url: targetUrl, runtime: "server" });

        nextGotoBehavior = async (url, page) => {
          page.startPendingRequest(url);
          throw timeoutError(url);
        };

        const viewer = yield* browser.attachViewer({
          threadId,
          tabId: opened.tabId,
          canOperate: true,
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* flush;

        const { sessions } = yield* manager.list({ threadId });
        const session = sessions.find((candidate) => candidate.tabId === opened.tabId);
        expect(session?.navStatus).toEqual({
          _tag: "LoadFailed",
          url: targetUrl,
          title: "",
          code: -7,
          description: "ERR_TIMED_OUT",
        });

        const tabCdp = contexts[0]!.sessions[0]!;
        expect(tabCdp.send).toHaveBeenCalledWith("Page.stopLoading");

        // status also surfaces the timed-out loadError while page.url() remains about:blank.
        const status = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId: opened.tabId,
          operation: "status",
          input: {},
        });
        expect(status.loadError).toEqual({
          url: targetUrl,
          code: -7,
          description: "ERR_TIMED_OUT",
        });

        // Clicking Reload on the unreachable card retries the timed-out URL instead of about:blank.
        yield* viewer.input({ type: "reload" });
        yield* flush;

        expect(contexts[0]!.page.goto).toHaveBeenCalledTimes(2);
        expect(contexts[0]!.page.goto).toHaveBeenLastCalledWith(
          targetUrl,
          expect.objectContaining({ waitUntil: "commit" }),
        );
        const afterReload = (yield* manager.list({ threadId })).sessions.find(
          (candidate) => candidate.tabId === opened.tabId,
        );
        expect(afterReload?.navStatus).toEqual({
          _tag: "Success",
          url: targetUrl,
          title: "Loaded page",
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect(
  "reports LoadFailed ERR_TIMED_OUT when a viewer address-bar navigation times out and retries on reload",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const browser = yield* ServerBrowser.ServerBrowser;
        const manager = yield* Manager.PreviewManager;
        yield* Effect.yieldNow;

        const initialUrl = "https://preview.example.test/ok";
        const slowUrl = "https://preview.example.test/port/9999/";
        const opened = yield* manager.open({ threadId, url: initialUrl, runtime: "server" });
        const viewer = yield* browser.attachViewer({
          threadId,
          tabId: opened.tabId,
          canOperate: true,
          maxWidth: 1280,
          maxHeight: 800,
          quality: 70,
        });
        yield* flush;

        nextGotoBehavior = async (url, page) => {
          page.startPendingRequest(url);
          throw timeoutError(url);
        };

        yield* viewer.input({ type: "navigate", url: slowUrl });
        yield* flush;

        const timedOut = (yield* manager.list({ threadId })).sessions.find(
          (candidate) => candidate.tabId === opened.tabId,
        );
        expect(timedOut?.navStatus).toEqual({
          _tag: "LoadFailed",
          url: slowUrl,
          title: "",
          code: -7,
          description: "ERR_TIMED_OUT",
        });

        yield* viewer.input({ type: "reload" });
        yield* flush;

        const recovered = (yield* manager.list({ threadId })).sessions.find(
          (candidate) => candidate.tabId === opened.tabId,
        );
        expect(recovered?.navStatus).toEqual({
          _tag: "Success",
          url: slowUrl,
          title: "Loaded page",
        });
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect("does not overwrite a user-stopped navigation with ERR_TIMED_OUT", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;

      const targetUrl = "https://preview.example.test/port/3000/";
      const opened = yield* manager.open({ threadId, url: targetUrl, runtime: "server" });
      const pendingGoto = Promise.withResolvers<void>();

      nextGotoBehavior = async (url, page) => {
        page.startPendingRequest(url);
        await pendingGoto.promise;
      };

      const viewer = yield* browser.attachViewer({
        threadId,
        tabId: opened.tabId,
        canOperate: true,
        maxWidth: 1280,
        maxHeight: 800,
        quality: 70,
      });
      yield* flush;

      yield* viewer.input({ type: "stopLoading" });
      yield* flush;

      pendingGoto.reject(timeoutError(targetUrl));
      yield* flush;

      const session = (yield* manager.list({ threadId })).sessions.find(
        (candidate) => candidate.tabId === opened.tabId,
      );
      expect(session?.navStatus).toEqual({ _tag: "Idle" });
    }),
  ).pipe(Effect.provide(layer)),
);
