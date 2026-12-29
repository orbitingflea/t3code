import { assert, it } from "@effect/vitest";
import { AuthAccessTokenType } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_WS_ROUTE,
  ExternalBrowserWsClientMessage,
  type ExternalBrowserWsServerMessage,
} from "@t3tools/contracts/externalBrowser";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { PopupRpcs, type PopupSnapshot } from "../shared/PopupRpc.ts";
import * as Background from "./Background.ts";
import * as DpopKeyStore from "./DpopKeyStore.ts";
import { PageEngine } from "./PageEngine.ts";
import * as PageEngineCdp from "./PageEngineCdp.ts";
import { networkResourceTypes, privateNetworkRules } from "./PagePolicy.ts";
import * as Storage from "./Storage.ts";
import * as WorkerState from "./WorkerState.ts";
import type { HudCommand } from "./pageHud.ts";
import {
  type MessageSender,
  PageMessages,
  WebExtension,
  type WebExtensionApi,
} from "./WebExtension.ts";

const SERVER = "http://127.0.0.1:3773";
const PAIRING_LINK = `${SERVER}/pair#token=pair-secret`;
const EXTENSION_ID = "fake-extension-id";

type ClientMessage = ExternalBrowserWsClientMessage;
type ServerMessage = typeof ExternalBrowserWsServerMessage.Encoded;
type Snapshot = PopupSnapshot;

const decodeClientMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(ExternalBrowserWsClientMessage),
);

class FakeWebSocket implements Socket.WebSocketLike {
  readyState = 1;
  private requestCount = 0;
  /** Every frame the browser sent, so a wait can match one that arrived before it began. */
  readonly history: Array<ClientMessage> = [];
  private readonly listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();

  readonly url: URL;
  readonly sent: Queue.Queue<ClientMessage>;

  constructor(url: URL, sent: Queue.Queue<ClientMessage>) {
    this.url = url;
    this.sent = sent;
  }

  addEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: Socket.WebSocketEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const message = decodeClientMessage(text);
    this.history.push(message);
    Queue.offerUnsafe(this.sent, message);
  }

  close(code = 1000, reason?: string) {
    this.serverClose(code, reason);
  }

  nextRequestId() {
    return `request-${++this.requestCount}`;
  }

  serverSend(message: ServerMessage) {
    this.dispatch("message", { data: JSON.stringify(message) });
  }

  serverClose(code: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", reason === undefined ? { code } : { code, reason });
  }

  private dispatch(type: string, event: Socket.WebSocketEvent) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event);
  }
}

interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  title: string;
  status: "loading" | "complete";
  active: boolean;
}

const makeEvent = <Args extends ReadonlyArray<unknown>>() => {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: (listener: (...args: Args) => void) => void listeners.add(listener),
    removeListener: (listener: (...args: Args) => void) => void listeners.delete(listener),
    hasListener: (listener: (...args: Args) => void) => listeners.has(listener),
    fire: (...args: Args) => {
      for (const listener of Array.from(listeners)) listener(...args);
    },
  };
};

const notFaked = (api: string) => () => Promise.reject(new Error(`${api} is not faked`));

const makeFakeBrowser = (options?: { readonly webRequest?: WebExtensionApi["webRequest"] }) => {
  const tabs = new Map<number, FakeTab>();
  /** The pairing link a signed-in T3 Code page mints, by the page's origin. */
  const offering = new Map<string, string>();
  /** What the worker drew of its badge, by the browser's tab id. */
  const hud: Array<{ readonly tabId: number; readonly command: HudCommand }> = [];
  let nextTabId = 100;
  const onUpdated = makeEvent<[number, { status?: string; url?: string }, FakeTab]>();
  const onRemoved = makeEvent<[number, { windowId: number; isWindowClosing: boolean }]>();

  // A load finishes at once: the returned tab already reads "complete", and the event follows
  // in a microtask, as Chrome reports it after the call that started it.
  const load = (tab: FakeTab, url: string) => {
    tab.url = url;
    tab.title = `Page at ${url}`;
    tab.status = "complete";
    queueMicrotask(() => onUpdated.fire(tab.id, { status: "complete", url }, { ...tab }));
  };

  const getTab = (tabId: number) => {
    const tab = tabs.get(tabId);
    return tab === undefined
      ? Promise.reject(new Error(`No tab with id: ${tabId}.`))
      : Promise.resolve({ ...tab });
  };

  const api = {
    tabs: {
      create: (props: { url?: string; active?: boolean; windowId?: number }) => {
        const tab: FakeTab = {
          id: nextTabId++,
          windowId: props.windowId ?? 1,
          url: "about:blank",
          title: "",
          status: "complete",
          active: props.active ?? true,
        };
        tabs.set(tab.id, tab);
        if (props.url !== undefined) load(tab, props.url);
        return Promise.resolve({ ...tab });
      },
      update: (tabId: number, props: { url?: string; active?: boolean }) => {
        const tab = tabs.get(tabId);
        if (tab === undefined) return Promise.reject(new Error(`No tab with id: ${tabId}.`));
        if (props.active !== undefined) tab.active = props.active;
        if (props.url !== undefined) load(tab, props.url);
        return Promise.resolve({ ...tab });
      },
      get: getTab,
      query: (_query: object) => Promise.resolve([...tabs.values()].map((tab) => ({ ...tab }))),
      remove: (tabId: number) => {
        const tab = tabs.get(tabId);
        tabs.delete(tabId);
        if (tab !== undefined) {
          onRemoved.fire(tabId, { windowId: tab.windowId, isWindowClosing: false });
        }
        return Promise.resolve();
      },
      onUpdated,
      onRemoved,
      onActivated: makeEvent<[{ tabId: number; windowId: number }]>(),
    },
    windows: {
      update: (windowId: number, _props: { focused?: boolean }) =>
        Promise.resolve({ id: windowId, focused: true }),
    },
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path.replace(/^\//, "")}`,
      getManifest: () => ({ name: "T3 Code", version: "0.1.0", manifest_version: 3 }),
      getPlatformInfo: () => Promise.resolve({ os: "linux", arch: "x86-64" }),
      onConnect: makeEvent<[unknown]>(),
      onMessage: makeEvent<[unknown, MessageSender]>(),
      onInstalled: makeEvent<[unknown]>(),
      onStartup: makeEvent<[]>(),
    },
    scripting: {
      executeScript: (injection: {
        readonly target: { readonly tabId: number };
        readonly world?: string;
        readonly args: ReadonlyArray<unknown>;
      }) => {
        // The badge is the only injection that takes arguments; page probes are not drawn.
        if (injection.args[0] !== undefined) {
          hud.push({ tabId: injection.target.tabId, command: injection.args[0] as HudCommand });
          return Promise.resolve([]);
        }
        const url = tabs.get(injection.target.tabId)?.url;
        const link = url === undefined ? undefined : offering.get(new URL(url).origin);
        if (link === undefined) return Promise.resolve([]);
        return Promise.resolve([{ result: injection.world === "MAIN" ? link : true }]);
      },
    },
    debugger: {
      attach: notFaked("debugger.attach"),
      detach: notFaked("debugger.detach"),
      sendCommand: notFaked("debugger.sendCommand"),
      onEvent: makeEvent<[unknown, string, unknown]>(),
      onDetach: makeEvent<[unknown, string]>(),
    } as NonNullable<WebExtensionApi["debugger"]>,
    declarativeNetRequest: {
      updateSessionRules: (_options: object) => Promise.resolve(),
      getSessionRules: () => Promise.resolve([]),
    },
    ...(options?.webRequest === undefined ? {} : { webRequest: options.webRequest }),
  };

  return { api, hud, offering, tabs: () => [...tabs.values()].map((tab) => ({ ...tab })) };
};

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const bodyText = (body: { readonly _tag: string }): string => {
  if (body._tag === "Uint8Array") {
    return new TextDecoder().decode((body as unknown as { readonly body: Uint8Array }).body);
  }
  if (body._tag === "Raw") return String((body as unknown as { readonly body: unknown }).body);
  return "";
};

interface FakeNetwork {
  up: boolean;
  readonly refused: Queue.Queue<void>;
}

const makeFakeEnvironmentHttp = (requests: Array<RecordedRequest>, network: FakeNetwork) => {
  let tokenCount = 0;
  return HttpClient.make((request, url) => {
    requests.push({
      method: request.method,
      path: url.pathname,
      headers: request.headers,
      body: bodyText(request.body),
    });
    if (!network.up) {
      Queue.offerUnsafe(network.refused, undefined);
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    }
    const respond = (body: unknown, status = 200) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
    switch (url.pathname) {
      case "/.well-known/t3/environment":
        return respond({
          environmentId: "env-work",
          label: "Work laptop",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.1",
          capabilities: { repositoryIdentity: false, accessTokenRenewal: true },
        });
      case "/oauth/token":
        return respond({
          access_token: `access-${++tokenCount}`,
          issued_token_type: AuthAccessTokenType,
          token_type: "DPoP",
          expires_in: 3600,
          scope: "browser-host:serve",
        });
      case "/api/auth/websocket-ticket/browser-host":
        return respond({ ticket: "ws-ticket-1", expiresAt: "2026-12-11T13:00:00.000Z" });
      default:
        return respond({ error: "not_found" }, 404);
    }
  });
};

const startWorkerIn = Effect.fnUntraced(function* (
  browser: ReturnType<typeof makeFakeBrowser>,
  sessionStore: Layer.Layer<Storage.SessionStore>,
  keyValueStore: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory,
) {
  const requests: Array<RecordedRequest> = [];
  const network: FakeNetwork = {
    up: true,
    refused: yield* Queue.unbounded<void>(),
  };
  const sockets = yield* Queue.unbounded<FakeWebSocket>();
  // Every socket's frames land here; a test only reads them while one socket is open.
  const sent = yield* Queue.unbounded<ClientMessage>();
  const dials: Array<FakeWebSocket> = [];
  const webSocketConstructor = Layer.succeed(Socket.WebSocketConstructor)((url) => {
    const socket = new FakeWebSocket(new URL(url), sent);
    dials.push(socket);
    Queue.offerUnsafe(sockets, socket);
    return socket;
  });
  const context = yield* Layer.build(
    Background.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WebExtension)(browser.api),
          Layer.succeed(PageMessages)(browser.api.runtime.onMessage),
          keyValueStore,
          sessionStore,
          DpopKeyStore.layerMemory,
          Layer.succeed(HttpClient.HttpClient)(makeFakeEnvironmentHttp(requests, network)),
          webSocketConstructor,
        ),
      ),
    ),
  );
  const popup = yield* RpcTest.makeClient(PopupRpcs).pipe(Effect.provideContext(context));
  return { browser, requests, network, sockets, dials, popup };
});

const startWorker = Effect.suspend(() =>
  startWorkerIn(makeFakeBrowser(), Storage.layerSessionMemory),
);

type Worker = Effect.Success<typeof startWorker>;

const nextMessage = <T extends ClientMessage["type"]>(
  socket: FakeWebSocket,
  type: T,
  matches: (message: Extract<ClientMessage, { readonly type: T }>) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const isMatch = (
      message: ClientMessage,
    ): message is Extract<ClientMessage, { readonly type: T }> =>
      message.type === type && matches(message as Extract<ClientMessage, { readonly type: T }>);
    const seen = socket.history.find(isMatch);
    if (seen !== undefined) return seen;
    for (;;) {
      const message = yield* Queue.take(socket.sent);
      if (isMatch(message)) return message;
    }
  });

const responseTo = (socket: FakeWebSocket, requestId: string) =>
  nextMessage(socket, "response", (message) => message.requestId === requestId);

const snapshotWhere = (worker: Worker, matches: (snapshot: Snapshot) => boolean) =>
  worker.popup
    .Snapshot({})
    .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));

const connectionOf = (snapshot: Snapshot) => snapshot.environments[0]?.connection;

/** Pairs through the popup and answers the browser's `hello` the way the gateway does. */
const pairAndConnect = (worker: Worker) =>
  Effect.gen(function* () {
    yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
    const socket = yield* Queue.take(worker.sockets);
    const hello = yield* nextMessage(socket, "hello");
    socket.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-1",
    });
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
    return { socket, hello };
  });

const request = (
  socket: FakeWebSocket,
  fields: {
    readonly threadId: string;
    readonly operation: "open" | "navigate" | "close" | "handoff" | "click" | "waitFor";
    readonly input: unknown;
    readonly tabId?: string;
    readonly autoAllowOrigins?: boolean;
  },
) => {
  const requestId = socket.nextRequestId();
  socket.serverSend({
    type: "request",
    request: { requestId, timeoutMs: 15_000, autoAllowOrigins: true, ...fields },
  });
  return requestId;
};

const openTab = (socket: FakeWebSocket, threadId: string, url: string) =>
  Effect.gen(function* () {
    const response = yield* responseTo(
      socket,
      request(socket, { threadId, operation: "open", input: { url } }),
    );
    assert.isTrue(response.ok, JSON.stringify(response.error));
    const tabId = (response.result as { readonly tabId: string }).tabId;
    assert.isTrue(tabId.startsWith("ext:"), `tab id ${tabId}`);
    return tabId;
  });

it.effect("pairs, says hello, and opens and navigates the agent's own tab", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket, hello } = yield* pairAndConnect(worker);

    const tokenRequest = worker.requests.find((r) => r.path === "/oauth/token");
    assert.isDefined(tokenRequest?.headers["dpop"]);
    assert.match(tokenRequest?.body ?? "", /browser-host(:|%3A)serve/);
    assert.strictEqual(socket.url.protocol, "ws:");
    assert.strictEqual(socket.url.pathname, EXTERNAL_BROWSER_WS_ROUTE);
    assert.strictEqual(socket.url.searchParams.get("wsTicket"), "ws-ticket-1");
    assert.isNotNull(socket.url.searchParams.get("dpop"));
    assert.strictEqual(hello.protocolVersion, EXTERNAL_BROWSER_PROTOCOL_VERSION);
    assert.includeMembers([...hello.supportedOperations], ["open", "navigate"]);

    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");
    const state = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((tab) => tab.tabId === tabId),
    );
    assert.strictEqual(state.tabs.find((tab) => tab.tabId === tabId)?.threadId, "thread-a");

    const navigated = yield* responseTo(
      socket,
      request(socket, {
        threadId: "thread-a",
        tabId,
        operation: "navigate",
        input: { url: "https://example.com/pricing" },
      }),
    );
    assert.isTrue(navigated.ok, JSON.stringify(navigated.error));
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/pricing"],
    );
  }),
);

it.effect("refuses another thread's tab and pages no agent may open", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");

    const otherThread = yield* responseTo(
      socket,
      request(socket, {
        threadId: "thread-b",
        tabId,
        operation: "navigate",
        input: { url: "https://evil.example/" },
      }),
    );
    assert.isFalse(otherThread.ok);
    assert.isDefined(otherThread.error);

    for (const url of [
      "chrome://settings",
      "file:///etc/passwd",
      `chrome-extension://${EXTENSION_ID}/popup.html`,
    ]) {
      const opened = yield* responseTo(
        socket,
        request(socket, { threadId: "thread-a", operation: "open", input: { url } }),
      );
      assert.isFalse(opened.ok, `open ${url}`);
      const navigated = yield* responseTo(
        socket,
        request(socket, { threadId: "thread-a", tabId, operation: "navigate", input: { url } }),
      );
      assert.isFalse(navigated.ok, `navigate to ${url}`);
    }

    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/"],
    );
  }),
);

it.effect("only the tab's own badge takes it back, and the agent is told why it is gone", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");
    const [tab] = worker.browser.tabs();
    const shown = worker.browser.hud.findLast((drawn) => drawn.command.kind === "show");
    assert.strictEqual(shown?.tabId, tab?.id);
    const nonce = shown?.command.kind === "show" ? shown.command.nonce : "";
    const takeBack = (sender: MessageSender, sent = nonce) =>
      worker.browser.api.runtime.onMessage.fire(
        { type: "t3-agent-hud:take-back", nonce: sent },
        sender,
      );
    const navigate = (url: string) =>
      responseTo(
        socket,
        request(socket, { threadId: "thread-a", tabId, operation: "navigate", input: { url } }),
      );

    // Another tab's script, another extension, and a guess at the nonce.
    takeBack({ id: EXTENSION_ID, tab: { id: 7 } });
    takeBack({ id: "another-extension", ...(tab === undefined ? {} : { tab }) });
    takeBack({ id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) }, "guess");
    assert.isTrue((yield* navigate("https://example.com/pricing")).ok);

    takeBack({ id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) });
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.tabs.length === 0);
    const refused = yield* navigate("https://example.com/");
    assert.include(refused.error?.message, "The user took this tab back.");
    // The tab stays open as the user's own, where it was, without the badge.
    assert.deepStrictEqual(
      worker.browser.tabs().map((open) => open.url),
      ["https://example.com/pricing"],
    );
    assert.strictEqual(worker.browser.hud.at(-1)?.command.kind, "remove");
  }),
);

it.effect("taking a tab back ends the open that was still loading it", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const update = tabs.update;
    const loading = yield* Deferred.make<void>();
    // The page never finishes loading.
    tabs.update = (tabId, props) => {
      if (props.url === undefined) return update(tabId, props);
      Deferred.doneUnsafe(loading, Effect.void);
      return tabs.get(tabId);
    };

    const opening = request(socket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "https://example.com/" },
    });
    yield* Deferred.await(loading);
    const { environments } = yield* snapshotWhere(
      worker,
      (snapshot) => snapshot.environments[0]?.tabs.length === 1,
    );
    yield* worker.popup.TakeBackAgentTab({ tabId: environments[0]?.tabs[0]?.tabId ?? "" });

    const opened = yield* responseTo(socket, opening);
    assert.include(opened.error?.message, "The user took this tab back.");
    assert.lengthOf(worker.browser.tabs(), 1);
  }),
);

it.effect("a handoff keeps the agent out of the tab until the tab's own badge hands it back", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/login");
    const [tab] = worker.browser.tabs();
    const handoff = () =>
      request(socket, {
        threadId: "thread-a",
        tabId,
        operation: "handoff",
        input: { reason: "Sign in to Example." },
      });
    const navigate = () =>
      responseTo(
        socket,
        request(socket, {
          threadId: "thread-a",
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/account" },
        }),
      );
    const handBack = (nonce: string) =>
      worker.browser.api.runtime.onMessage.fire(
        { type: "t3-agent-hud:hand-back", nonce },
        { id: EXTENSION_ID, ...(tab === undefined ? {} : { tab }) },
      );

    const first = handoff();
    const waiting = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((known) => known.controller === "you"),
    );
    assert.strictEqual(waiting.tabs[0]?.handoffReason, "Sign in to Example.");
    const shown = worker.browser.hud.findLast((drawn) => drawn.command.kind === "show");
    assert.strictEqual(shown?.command.kind === "show" && shown.command.state.owner, "you");
    assert.include((yield* navigate()).error?.message, "The user has this tab");

    // The request answers before it would time out, and the tab stays the user's.
    yield* TestClock.adjust("12 seconds");
    assert.deepInclude((yield* responseTo(socket, first)).result, { resumed: false });
    handBack("guess");
    assert.isFalse((yield* navigate()).ok);

    const second = handoff();
    handBack(shown?.command.kind === "show" ? shown.command.nonce : "");
    assert.deepInclude((yield* responseTo(socket, second)).result, {
      resumed: true,
      url: "https://example.com/login",
    });
    assert.isTrue((yield* navigate()).ok);
  }),
);

it.effect("a tab the user hands over goes to the first thread that names it, and stays open", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const environmentId = EnvironmentId.make("env-work");
    yield* Effect.promise(() =>
      worker.browser.api.tabs.create({ url: "https://shop.example/cart" }),
    );
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.canHandOver === true);

    yield* worker.popup.HandOverActiveTab({ environmentId });
    const offered = yield* nextMessage(socket, "state", (message) =>
      message.tabs.some((tab) => tab.handedOver),
    );
    const tabId = offered.tabs[0]?.tabId ?? "";
    assert.isNull(offered.tabs[0]?.threadId);
    // An agent's tab is not the user's to hand over again.
    yield* Effect.flip(worker.popup.HandOverActiveTab({ environmentId }));

    const navigate = (threadId: string) =>
      responseTo(
        socket,
        request(socket, {
          threadId,
          tabId,
          operation: "navigate",
          input: { url: "https://shop.example/checkout" },
          autoAllowOrigins: false,
        }),
      );
    // The site the user shared needs no answer from them; the tab is then that thread's alone.
    const taken = yield* navigate("thread-a");
    assert.isTrue(taken.ok, JSON.stringify(taken.error));
    const { tabs } = taken.result as { readonly tabs: ReadonlyArray<{ readonly tabId: string }> };
    assert.deepStrictEqual(
      tabs.map((tab) => tab.tabId),
      [tabId],
    );
    assert.isFalse((yield* navigate("thread-b")).ok);

    const closed = yield* responseTo(
      socket,
      request(socket, { threadId: "thread-a", tabId, operation: "close", input: {} }),
    );
    assert.isTrue(closed.ok, JSON.stringify(closed.error));
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments[0]?.tabs.length === 0);
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://shop.example/checkout"],
    );
  }),
);

it.effect("holds a new site until the user answers, then goes or refuses", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);

    const openId = request(socket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "https://example.com/" },
      autoAllowOrigins: false,
    });
    const asked = yield* nextMessage(socket, "state", (message) =>
      message.pendingApprovals.some((approval) => approval.origin === "https://example.com"),
    );
    const approval = asked.pendingApprovals.find((a) => a.origin === "https://example.com");
    assert.strictEqual(approval?.threadId, "thread-a");
    assert.isFalse(worker.browser.tabs().some((tab) => tab.url === "https://example.com/"));

    socket.serverSend({
      type: "originDecision",
      approvalId: approval?.approvalId ?? "",
      decision: "allow-thread",
    });
    const opened = yield* responseTo(socket, openId);
    assert.isTrue(opened.ok, JSON.stringify(opened.error));
    const tabId = (opened.result as { readonly tabId: string }).tabId;

    const navigateId = request(socket, {
      threadId: "thread-a",
      tabId,
      operation: "navigate",
      input: { url: "https://other.example/" },
      autoAllowOrigins: false,
    });
    const askedAgain = yield* nextMessage(socket, "state", (message) =>
      message.pendingApprovals.some((a) => a.origin === "https://other.example"),
    );
    const second = askedAgain.pendingApprovals.find((a) => a.origin === "https://other.example");
    socket.serverSend({
      type: "originDecision",
      approvalId: second?.approvalId ?? "",
      decision: "deny",
    });
    const refused = yield* responseTo(socket, navigateId);
    assert.isFalse(refused.ok);
    assert.deepStrictEqual(
      worker.browser.tabs().map((tab) => tab.url),
      ["https://example.com/"],
    );
  }),
);

it.effect("turning the local network off closes a tab that was still opening", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const create = tabs.create;
    const creating = yield* Deferred.make<void>();
    let letCreate = () => {};
    const held = new Promise<void>((resolve) => {
      letCreate = resolve;
    });
    let created = Promise.resolve<unknown>(undefined);
    tabs.create = (props) => {
      const made = held.then(() => create(props));
      created = made;
      // Last: completing it runs this test on, inside this call.
      Deferred.doneUnsafe(creating, Effect.void);
      return made;
    };

    request(socket, { threadId: "thread-a", operation: "open", input: { url: "about:blank" } });
    yield* Deferred.await(creating);
    const turnedOff = yield* worker.popup
      .SetLocalNetwork({ environmentId: EnvironmentId.make("env-work"), allowed: false })
      .pipe(Effect.forkChild({ startImmediately: true }));
    // The popup's calls are handled in order, so the switch is being turned by now.
    yield* worker.popup.FocusAgentTab({ tabId: "ext:none" });
    letCreate();
    yield* Fiber.join(turnedOff);
    yield* Effect.promise(() => created);

    // Opened while the environment could reach this network, so it has no rules to keep.
    assert.deepStrictEqual(worker.browser.tabs(), []);
  }),
);

it.effect("a revoked session shows as revoked and stops dialing", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);

    socket.serverClose(4401, "session revoked");
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "revoked");

    // Long past any reconnect backoff.
    yield* TestClock.adjust("1 hour");
    assert.strictEqual(worker.dials.length, 1);
    const after = yield* snapshotWhere(worker, () => true);
    assert.strictEqual(connectionOf(after), "revoked");
  }),
);

it.effect("dials again by itself after the network was gone for a while", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket } = yield* pairAndConnect(worker);

    worker.network.up = false;
    socket.serverClose(1006, "network lost");
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "offline");
    // Each dial signs a proof outside the test clock, so wait for the refused request itself.
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(worker.network.refused);
    yield* TestClock.adjust("1 minute");
    yield* Queue.take(worker.network.refused);

    worker.network.up = true;
    yield* TestClock.adjust("1 minute");
    const again = yield* Queue.take(worker.sockets);
    assert.strictEqual(again.url.pathname, EXTERNAL_BROWSER_WS_ROUTE);
  }),
);

it.effect("an address that claims a paired environment's name does not take its place", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    yield* pairAndConnect(worker);

    // The fake answers as "env-work" whatever address asks, as a look-alike server would.
    const refused = yield* Effect.flip(
      worker.popup.PairFromLink({ link: "https://look-alike.example/pair#token=other" }),
    );
    assert.include(refused.message, "http://127.0.0.1:3773");
    // No credential went to it, and the environment the user paired is still connected.
    assert.lengthOf(
      worker.requests.filter((sent) => sent.path === "/oauth/token"),
      1,
    );
    assert.strictEqual(worker.dials.length, 1);
    const after = yield* snapshotWhere(worker, () => true);
    assert.deepStrictEqual(
      after.environments.map((paired) => paired.connection),
      ["connected"],
    );
  }),
);

it.effect("a page pairs the browser only with its own server", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const visit = (url: string) => Effect.promise(() => worker.browser.api.tabs.create({ url }));
    yield* visit("http://localhost:1/pair-browser?host=https://evil.example#token=x");
    yield* visit("https://app.t3.codes/pair-browser?host=https://evil.example#token=x");
    yield* visit(`${SERVER}/pair-browser#token=pair-secret`);

    const socket = yield* Queue.take(worker.sockets);
    assert.strictEqual(socket.url.host, "127.0.0.1:3773");
    const { pairingOffers } = yield* snapshotWhere(worker, () => true);
    assert.deepStrictEqual(pairingOffers, []);
  }),
);

it.effect(
  "an offer that failed to pair tells its page, and outlives the worker to be retried",
  () =>
    Effect.gen(function* () {
      const browser = makeFakeBrowser();
      const session = Layer.succeed(Storage.SessionStore)(
        yield* Effect.provide(Storage.SessionStore, Storage.layerSessionMemory),
      );
      const origin = "https://t3.example";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(browser, session);
          yield* Effect.promise(() =>
            browser.api.tabs.create({ url: `${origin}/pair-browser#token=pair-secret` }),
          );
          yield* snapshotWhere(worker, (snapshot) => snapshot.pairingOffers.length === 1);
          worker.network.up = false;
          yield* Effect.flip(worker.popup.AcceptPairingOffer({ origin }));
          assert.include(browser.tabs()[0]?.url, `${origin}/pair-browser#error=`);
        }),
      );

      const worker = yield* startWorkerIn(browser, session);
      yield* worker.popup.AcceptPairingOffer({ origin });
      const paired = yield* snapshotWhere(worker, () => true);
      assert.strictEqual(paired.environments.length, 1);
      assert.deepStrictEqual(paired.pairingOffers, []);
      assert.strictEqual(browser.tabs()[0]?.url, `${origin}/pair-browser#paired`);
    }),
);

it.effect("pairing with a pasted link ends the offer that failed", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const origin = "https://t3.example";
    yield* Effect.promise(() =>
      worker.browser.api.tabs.create({ url: `${origin}/pair-browser#token=pair-secret` }),
    );
    yield* snapshotWhere(worker, (snapshot) => snapshot.pairingOffers.length === 1);
    worker.network.up = false;
    yield* Effect.flip(worker.popup.AcceptPairingOffer({ origin }));

    worker.network.up = true;
    yield* worker.popup.PairFromLink({ link: `${origin}/pair#token=pair-secret` });
    const paired = yield* snapshotWhere(worker, (snapshot) => snapshot.environments.length === 1);
    assert.deepStrictEqual(paired.pairingOffers, []);
  }),
);

it.effect("a failed offer leaves alone a tab that has gone to another site", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { api, tabs } = worker.browser;
    const origin = "https://t3.example";
    const { id } = yield* Effect.promise(() =>
      api.tabs.create({ url: `${origin}/pair-browser#token=pair-secret` }),
    );
    yield* snapshotWhere(worker, (snapshot) => snapshot.pairingOffers.length === 1);
    yield* Effect.promise(() => api.tabs.update(id, { url: "https://news.example/story" }));

    worker.network.up = false;
    yield* Effect.flip(worker.popup.AcceptPairingOffer({ origin }));
    assert.strictEqual(tabs()[0]?.url, "https://news.example/story");
  }),
);

it.effect("the newest T3 Code page replaces an offer that cannot pair, until one is accepted", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { api, offering } = worker.browser;
    // The hosted app, whose own origin is never the one of the environment it pairs.
    const origin = "https://app.t3.codes";
    offering.set(origin, "https://t3.example/pair#token=pair-secret");
    // Loads the hosted app, then waits for a later page's offer to know that load was handled.
    const load = Effect.fnUntraced(function* (later: string) {
      const tab = yield* Effect.promise(() => api.tabs.create({ url: `${origin}/` }));
      offering.set(later, `${later}/pair#token=pair-secret`);
      yield* Effect.promise(() => api.tabs.create({ url: `${later}/` }));
      const { pairingOffers } = yield* snapshotWhere(worker, (snapshot) =>
        snapshot.pairingOffers.some((offer) => offer.origin === later),
      );
      return { tab, offered: pairingOffers.some((offer) => offer.origin === origin) };
    });

    const first = yield* load("https://one.example");
    assert.isTrue(first.offered);
    yield* Effect.promise(() =>
      api.tabs.update(first.tab.id, { url: "https://news.example/story" }),
    );
    yield* Effect.flip(worker.popup.AcceptPairingOffer({ origin }));

    yield* load("https://two.example");
    yield* worker.popup.AcceptPairingOffer({ origin });
    yield* snapshotWhere(worker, (snapshot) => snapshot.environments.length === 1);
    assert.isFalse((yield* load("https://three.example")).offered);
  }),
);

it.effect("a T3 Code page keeps an unused pairing link, but replaces one that failed", () =>
  Effect.gen(function* () {
    const origin = "https://t3.example";
    const loadPage = Effect.fnUntraced(function* (worker: Worker, later: string) {
      const { api, offering } = worker.browser;
      const tab = yield* Effect.promise(() => api.tabs.create({ url: `${origin}/` }));
      offering.set(later, `${later}/pair#token=pair-secret`);
      yield* Effect.promise(() => api.tabs.create({ url: `${later}/` }));
      yield* snapshotWhere(worker, (snapshot) =>
        snapshot.pairingOffers.some((offer) => offer.origin === later),
      );
      return tab;
    });

    const unused = yield* startWorker;
    unused.browser.offering.set(origin, `${origin}/pair#token=page-secret`);
    const pairTab = yield* Effect.promise(() =>
      unused.browser.api.tabs.create({ url: `${origin}/pair-browser#token=pair-secret` }),
    );
    yield* snapshotWhere(unused, (snapshot) =>
      snapshot.pairingOffers.some((offer) => offer.origin === origin),
    );
    const otherTab = yield* loadPage(unused, "https://one.example");
    yield* Effect.promise(() => unused.browser.api.tabs.remove(otherTab.id));

    yield* unused.popup.AcceptPairingOffer({ origin });
    yield* snapshotWhere(unused, (snapshot) => snapshot.environments.length === 1);
    assert.strictEqual(
      unused.browser.tabs().find((tab) => tab.id === pairTab.id)?.url,
      `${origin}/pair-browser#paired`,
    );

    const failed = yield* startWorker;
    const deadLink = `${origin}/pair-browser#token=dead-secret`;
    failed.browser.offering.set(origin, `${origin}/pair#token=fresh-secret`);
    const deadTab = yield* Effect.promise(() => failed.browser.api.tabs.create({ url: deadLink }));
    yield* snapshotWhere(failed, (snapshot) =>
      snapshot.pairingOffers.some((offer) => offer.origin === origin),
    );
    failed.network.up = false;
    yield* Effect.flip(failed.popup.AcceptPairingOffer({ origin }));
    assert.include(
      failed.browser.tabs().find((tab) => tab.id === deadTab.id)?.url,
      `${origin}/pair-browser#error=`,
    );

    failed.network.up = true;
    yield* Effect.promise(() => failed.browser.api.tabs.create({ url: deadLink }));
    yield* loadPage(failed, "https://two.example");
    yield* failed.popup.AcceptPairingOffer({ origin });
    yield* snapshotWhere(failed, (snapshot) => snapshot.environments.length === 1);
    assert.include(
      failed.requests.findLast((request) => request.path === "/oauth/token")?.body,
      "fresh-secret",
    );

    const directFailed = yield* startWorker;
    directFailed.browser.offering.set(origin, `${origin}/pair#token=direct-fresh`);
    yield* Effect.promise(() => directFailed.browser.api.tabs.create({ url: deadLink }));
    yield* snapshotWhere(directFailed, (snapshot) =>
      snapshot.pairingOffers.some((offer) => offer.origin === origin),
    );
    directFailed.network.up = false;
    yield* Effect.flip(
      directFailed.popup.PairFromLink({ link: `${origin}:443/pair#token=dead-secret` }),
    );

    directFailed.network.up = true;
    yield* loadPage(directFailed, "https://three.example");
    yield* directFailed.popup.AcceptPairingOffer({ origin });
    yield* snapshotWhere(directFailed, (snapshot) => snapshot.environments.length === 1);
    assert.include(
      directFailed.requests.findLast((request) => request.path === "/oauth/token")?.body,
      "direct-fresh",
    );

    const restartBrowser = makeFakeBrowser();
    const restartSession = Layer.succeed(Storage.SessionStore)(
      yield* Effect.provide(Storage.SessionStore, Storage.layerSessionMemory),
    );
    restartBrowser.offering.set(origin, `${origin}/pair#token=after-restart-fresh`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* startWorkerIn(restartBrowser, restartSession);
        yield* Effect.promise(() => restartBrowser.api.tabs.create({ url: deadLink }));
        yield* snapshotWhere(worker, (snapshot) =>
          snapshot.pairingOffers.some((offer) => offer.origin === origin),
        );
        worker.network.up = false;
        yield* Effect.flip(worker.popup.PairFromLink({ link: deadLink }));
        worker.network.up = true;
        yield* loadPage(worker, "https://four.example");
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const restarted = yield* startWorkerIn(restartBrowser, restartSession);
        yield* loadPage(restarted, "https://five.example");
        yield* restarted.popup.AcceptPairingOffer({ origin });
        yield* snapshotWhere(restarted, (snapshot) => snapshot.environments.length === 1);
        assert.include(
          restarted.requests.findLast((request) => request.path === "/oauth/token")?.body,
          "after-restart-fresh",
        );
      }),
    );
  }),
);

it.effect("a T3 Code page offers to pair again after its session is revoked in the same run", () =>
  Effect.gen(function* () {
    const loadAndCheckOffer = Effect.fnUntraced(function* (
      worker: Worker,
      origin: string,
      later: string,
    ) {
      const { api, offering } = worker.browser;
      yield* Effect.promise(() => api.tabs.create({ url: `${origin}/` }));
      offering.set(later, `${later}/pair#token=pair-secret`);
      yield* Effect.promise(() => api.tabs.create({ url: `${later}/` }));
      const { pairingOffers } = yield* snapshotWhere(worker, (snapshot) =>
        snapshot.pairingOffers.some((offer) => offer.origin === later),
      );
      return pairingOffers.some((offer) => offer.origin === origin);
    });

    const revoke = Effect.fnUntraced(function* (worker: Worker) {
      const socket = yield* Queue.take(worker.sockets);
      yield* nextMessage(socket, "hello");
      socket.serverSend({
        type: "welcome",
        protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
        environmentId: "env-work",
        sessionId: "session-1",
      });
      yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
      socket.serverClose(4401, "session revoked");
      yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "revoked");
    });

    const environmentId = EnvironmentId.make("env-work");
    const remoteOrigin = "https://t3.example";

    const linkPaired = yield* startWorker;
    linkPaired.browser.offering.set(remoteOrigin, `${remoteOrigin}/pair#token=re-pair-link`);
    yield* Effect.promise(() =>
      linkPaired.browser.api.tabs.create({ url: `${remoteOrigin}/pair-browser#token=pair-secret` }),
    );
    yield* snapshotWhere(linkPaired, (snapshot) =>
      snapshot.pairingOffers.some((offer) => offer.origin === remoteOrigin),
    );
    yield* linkPaired.popup.AcceptPairingOffer({ origin: remoteOrigin });
    yield* linkPaired.popup.SetLocalNetwork({ environmentId, allowed: true });
    yield* revoke(linkPaired);

    assert.isTrue(yield* loadAndCheckOffer(linkPaired, remoteOrigin, "https://one.example"));
    yield* linkPaired.popup.AcceptPairingOffer({ origin: remoteOrigin });
    const reconnected = yield* Queue.take(linkPaired.sockets);
    assert.strictEqual(reconnected.url.origin, "wss://t3.example");

    const pagePaired = yield* startWorker;
    pagePaired.browser.offering.set(remoteOrigin, `${remoteOrigin}/pair#token=page-secret`);
    yield* Effect.promise(() => pagePaired.browser.api.tabs.create({ url: `${remoteOrigin}/` }));
    yield* snapshotWhere(pagePaired, (snapshot) =>
      snapshot.pairingOffers.some((offer) => offer.origin === remoteOrigin),
    );
    yield* pagePaired.popup.AcceptPairingOffer({ origin: remoteOrigin });
    yield* pagePaired.popup.SetLocalNetwork({ environmentId, allowed: true });
    yield* revoke(pagePaired);

    assert.isTrue(yield* loadAndCheckOffer(pagePaired, remoteOrigin, "https://two.example"));

    const localPaired = yield* startWorker;
    localPaired.browser.offering.set(SERVER, `${SERVER}/pair#token=local-secret`);
    yield* Effect.promise(() => localPaired.browser.api.tabs.create({ url: `${SERVER}/` }));
    yield* revoke(localPaired);

    assert.isTrue(yield* loadAndCheckOffer(localPaired, SERVER, "https://three.example"));
    assert.strictEqual(localPaired.dials.length, 1);
  }),
);

it("blocks an agent tab's own navigation to the local network, not only what its page loads", () => {
  // A rule that names no resource types leaves out `main_frame`. The browser's own list is
  // what the worker passes, and a browser that gives none falls back to the kinds all know.
  const { declarativeNetRequest } = makeFakeBrowser().api;
  for (const netRequest of [
    declarativeNetRequest,
    {
      ...declarativeNetRequest,
      ResourceType: { MAIN_FRAME: "main_frame", SUB_FRAME: "sub_frame" },
    },
  ]) {
    for (const rule of privateNetworkRules([7], networkResourceTypes(netRequest))) {
      assert.includeMembers([...(rule.condition.resourceTypes ?? [])], ["main_frame", "sub_frame"]);
    }
  }
});

it.effect("renaming the browser keeps its detected appName and stable clientId in hello", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket, hello: initial } = yield* pairAndConnect(worker);
    assert.strictEqual(initial.appName, initial.browserName);

    yield* worker.popup.SetBrowserName({ name: "Work" });
    const reconnected = yield* Queue.take(worker.sockets);
    const renamed = yield* nextMessage(reconnected, "hello");
    assert.strictEqual(initialSocket.readyState, 1);
    assert.strictEqual(renamed.clientId, initial.clientId);
    assert.strictEqual(renamed.browserName, "Work");
    assert.strictEqual(renamed.named, true);
    assert.strictEqual(renamed.appName, initial.appName);

    reconnected.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-1",
    });
    yield* nextMessage(reconnected, "state");
    assert.strictEqual(initialSocket.readyState, 3);
  }),
);

it.effect("renaming does not block the replacement socket while an old tab open finishes", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const create = tabs.create;
    const creating = yield* Deferred.make<void>();
    let letCreate = () => {};
    const held = new Promise<void>((resolve) => {
      letCreate = resolve;
    });
    let created = Promise.resolve<unknown>(undefined);
    tabs.create = (props) => {
      const made = held.then(() => create(props));
      created = made;
      Deferred.doneUnsafe(creating, Effect.void);
      return made;
    };

    request(initialSocket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "about:blank" },
    });
    yield* Deferred.await(creating);

    yield* worker.popup.SetBrowserName({ name: "Work" });
    const reconnected = yield* Queue.take(worker.sockets);
    yield* nextMessage(reconnected, "hello", (message) => message.browserName === "Work");
    reconnected.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-1",
    });
    yield* nextMessage(reconnected, "state");

    // The replacement answers heartbeats while the superseded socket is still blocked in tabs.create.
    reconnected.serverSend({ type: "ping" });
    yield* nextMessage(reconnected, "pong");
    assert.isTrue(reconnected.history.some((message) => message.type === "pong"));

    const closed = yield* Deferred.make<void>();
    initialSocket.addEventListener("close", () => Deferred.doneUnsafe(closed, Effect.void));
    letCreate();
    yield* Effect.promise(() => created);
    yield* Deferred.await(closed);
    assert.strictEqual(initialSocket.readyState, 3);
  }),
);

it.effect("renaming while retrying during an outage replaces the old retry loop", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket } = yield* pairAndConnect(worker);

    worker.network.up = false;
    initialSocket.serverClose(1006, "network lost");
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "offline");
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(worker.network.refused);

    yield* worker.popup.SetBrowserName({ name: "Work" });
    yield* Queue.take(worker.network.refused);

    worker.network.up = true;
    yield* TestClock.adjust("1 minute");
    const reconnected = yield* Queue.take(worker.sockets);
    const hello = yield* nextMessage(
      reconnected,
      "hello",
      (message) => message.browserName === "Work",
    );
    assert.strictEqual(hello.browserName, "Work");
    reconnected.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-1",
    });
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");

    // Keep the replacement alive with heartbeats while advancing past the 30s max redial backoff.
    for (let i = 1; i <= 4; i++) {
      yield* TestClock.adjust("15 seconds");
      reconnected.serverSend({ type: "ping" });
      while (reconnected.history.filter((message) => message.type === "pong").length < i) {
        yield* Queue.take(reconnected.sent);
      }
    }
    assert.strictEqual(reconnected.readyState, 1);
    assert.strictEqual(worker.dials.length, 2);
  }),
);

it.effect("revoking the active socket stops a dialing replacement from promoting", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket } = yield* pairAndConnect(worker);

    yield* worker.popup.SetBrowserName({ name: "Work" });
    const replacement = yield* Queue.take(worker.sockets);
    yield* nextMessage(replacement, "hello", (message) => message.browserName === "Work");

    initialSocket.serverClose(4401, "session revoked");
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "revoked");
    assert.strictEqual(replacement.readyState, 3);

    // Even a delayed welcome and request on the replacement cannot promote or serve after revocation.
    replacement.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-2",
    });
    request(replacement, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "https://example.com/" },
    });
    yield* TestClock.adjust("1 hour");
    const after = yield* snapshotWhere(worker, () => true);
    assert.strictEqual(connectionOf(after), "revoked");
    assert.strictEqual(worker.dials.length, 2);
    assert.deepStrictEqual(worker.browser.tabs(), []);
  }),
);

it.effect("re-pairing saves the new session and connects without waiting for old cleanup", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const create = tabs.create;
    const creating = yield* Deferred.make<void>();
    let letCreate = () => {};
    const held = new Promise<void>((resolve) => {
      letCreate = resolve;
    });
    let created = Promise.resolve<unknown>(undefined);
    tabs.create = (props) => {
      const made = held.then(() => create(props));
      created = made;
      Deferred.doneUnsafe(creating, Effect.void);
      return made;
    };

    request(initialSocket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "about:blank" },
    });
    yield* Deferred.await(creating);

    // Re-pairing finishes saving and starts dialing with the new access token while old cleanup is held.
    yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
    const repaired = yield* Queue.take(worker.sockets);
    yield* nextMessage(repaired, "hello");
    const ticketRequests = worker.requests.filter(
      (sent) => sent.path === "/api/auth/websocket-ticket/browser-host",
    );
    assert.strictEqual(ticketRequests.at(-1)?.headers["authorization"], "DPoP access-2");
    repaired.serverSend({
      type: "welcome",
      protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
      environmentId: "env-work",
      sessionId: "session-2",
    });
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");

    // Releasing the old socket's cleanup closes it without clobbering the new connection.
    const closed = yield* Deferred.make<void>();
    initialSocket.addEventListener("close", () => Deferred.doneUnsafe(closed, Effect.void));
    letCreate();
    yield* Effect.promise(() => created);
    yield* Deferred.await(closed);
    assert.strictEqual(initialSocket.readyState, 3);
    const after = yield* snapshotWhere(worker, () => true);
    assert.strictEqual(connectionOf(after), "connected");
  }),
);

it.effect("disconnect marks the environment offline even if cancelled while cleanup waits", () =>
  Effect.gen(function* () {
    const worker = yield* startWorker;
    const { socket: initialSocket } = yield* pairAndConnect(worker);
    const { tabs } = worker.browser.api;
    const create = tabs.create;
    const creating = yield* Deferred.make<void>();
    let letCreate = () => {};
    const held = new Promise<void>((resolve) => {
      letCreate = resolve;
    });
    let created = Promise.resolve<unknown>(undefined);
    tabs.create = (props) => {
      const made = held.then(() => create(props));
      created = made;
      Deferred.doneUnsafe(creating, Effect.void);
      return made;
    };

    request(initialSocket, {
      threadId: "thread-a",
      operation: "open",
      input: { url: "about:blank" },
    });
    yield* Deferred.await(creating);

    const disableFiber = yield* worker.popup
      .SetEnvironmentEnabled({ environmentId: EnvironmentId.make("env-work"), enabled: false })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "offline");
    yield* Fiber.interrupt(disableFiber);

    const closed = yield* Deferred.make<void>();
    initialSocket.addEventListener("close", () => Deferred.doneUnsafe(closed, Effect.void));
    letCreate();
    yield* Effect.promise(() => created);
    yield* Deferred.await(closed);
    assert.strictEqual(initialSocket.readyState, 3);
    const after = yield* snapshotWhere(worker, () => true);
    assert.strictEqual(connectionOf(after), "offline");
  }),
);

it.effect(
  "maps punctuation keys to US virtual key codes and omits them for non-ASCII characters",
  () =>
    Effect.gen(function* () {
      const browser = makeFakeBrowser();
      const dispatched: Array<object> = [];
      const debuggerApi: NonNullable<WebExtensionApi["debugger"]> = {
        ...browser.api.debugger,
        attach: () => Promise.resolve(),
        detach: () => Promise.resolve(),
        sendCommand: (_target, method, params) => {
          if (method === "Input.dispatchKeyEvent" && params !== undefined) dispatched.push(params);
          return Promise.resolve({ result: { value: null } });
        },
      };
      const target = { tabId: 1, origin: "https://example.com" };

      yield* Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const engine = yield* PageEngine;
            yield* engine.press(target, ".", []);
            yield* engine.press(target, "'", []);
            yield* engine.press(target, "-", []);
            yield* engine.press(target, "#", ["Shift"]);
            yield* engine.press(target, ".", ["Control"]);
            yield* engine.press(target, "é", []);
            yield* engine.press(target, "ß", []);
          }),
          PageEngineCdp.layer(browser.api, debuggerApi),
        ),
      );

      assert.deepStrictEqual(
        dispatched.filter((event) => (event as { readonly type?: string }).type !== "keyUp"),
        [
          {
            type: "keyDown",
            key: ".",
            code: "Period",
            windowsVirtualKeyCode: 190,
            modifiers: 0,
            text: ".",
          },
          {
            type: "keyDown",
            key: "'",
            code: "Quote",
            windowsVirtualKeyCode: 222,
            modifiers: 0,
            text: "'",
          },
          {
            type: "keyDown",
            key: "-",
            code: "Minus",
            windowsVirtualKeyCode: 189,
            modifiers: 0,
            text: "-",
          },
          {
            type: "keyDown",
            key: "#",
            code: "Digit3",
            windowsVirtualKeyCode: 51,
            modifiers: 8,
            text: "#",
          },
          {
            type: "rawKeyDown",
            key: ".",
            code: "Period",
            windowsVirtualKeyCode: 190,
            modifiers: 2,
          },
          {
            type: "keyDown",
            key: "é",
            modifiers: 0,
            text: "é",
          },
          {
            type: "keyDown",
            key: "ß",
            modifiers: 0,
            text: "ß",
          },
        ],
      );
    }),
);

it.effect(
  "retries transient storage.local read failures and never overwrites unreadable identity or pairings",
  () =>
    Effect.gen(function* () {
      const savedPaired = JSON.stringify({
        environments: [
          {
            environmentId: "env-work",
            label: "Work",
            httpBaseUrl: SERVER,
            wsBaseUrl: "ws://127.0.0.1:3773",
            accessToken: "token-1",
            expiresAtMs: 9_999_999_999_999,
            enabled: true,
            revoked: false,
            localNetwork: true,
            allowedOrigins: [],
          },
        ],
        dismissedOrigins: ["https://dismissed.example"],
      });

      const makeFlakyStore = (failReadsPerKey: number, initialState = savedPaired) =>
        Effect.gen(function* () {
          const data = new Map<string, string>([
            ["client-id", "ext-saved-id"],
            ["state", initialState],
          ]);
          const failures = new Map<string, number>();
          const writes: Array<string> = [];
          const failedReads = yield* Queue.unbounded<string>();
          const written = yield* Queue.unbounded<string>();
          const area: Storage.StorageArea = {
            get: async (key) => {
              if (key === null) return Object.fromEntries(data);
              const seen = failures.get(key) ?? 0;
              if (seen < failReadsPerKey) {
                failures.set(key, seen + 1);
                Queue.offerUnsafe(failedReads, key);
                throw new Error("transient storage failure");
              }
              const value = data.get(key);
              return value === undefined ? {} : { [key]: value };
            },
            set: async (items) => {
              for (const [key, value] of Object.entries(items)) {
                writes.push(key);
                if (typeof value === "string") data.set(key, value);
                Queue.offerUnsafe(written, key);
              }
            },
            remove: async (keys) => {
              for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
            },
            clear: async () => {
              data.clear();
            },
          };
          return { data, writes, failedReads, written, layer: Storage.layer(area) };
        });

      const transient = yield* makeFlakyStore(1);
      const recovered = yield* Effect.provide(
        Effect.gen(function* () {
          const workerState = yield* WorkerState.WorkerState;
          return { clientId: workerState.clientId, state: yield* workerState.get };
        }),
        WorkerState.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              transient.layer,
              Storage.layerSessionMemory,
              SecureRandom.layerWebCrypto,
            ),
          ),
        ),
      );
      assert.strictEqual(recovered.clientId, "ext-saved-id");
      assert.strictEqual(recovered.state.environments.length, 1);
      assert.deepStrictEqual(recovered.state.dismissedOrigins, ["https://dismissed.example"]);
      assert.deepStrictEqual(transient.writes, []);

      const persistent = yield* makeFlakyStore(10);
      yield* Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const workerState = yield* WorkerState.WorkerState;
            yield* Queue.clear(persistent.failedReads);
            yield* workerState.update((current) => ({
              ...current,
              dismissedOrigins: ["https://other.example"],
            }));
            // Wait for the save stream's probe read to fail before closing the scope.
            assert.strictEqual(yield* Queue.take(persistent.failedReads), "state");
          }),
          WorkerState.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                persistent.layer,
                Storage.layerSessionMemory,
                SecureRandom.layerWebCrypto,
              ),
            ),
          ),
        ),
      );
      assert.strictEqual(persistent.data.get("client-id"), "ext-saved-id");
      assert.strictEqual(persistent.data.get("state"), savedPaired);
      assert.deepStrictEqual(persistent.writes, []);

      // Fails all 3 startup attempts, then recovers before a later write: merges saved pairings instead of clobbering.
      const laterRecovery = yield* makeFlakyStore(3);
      yield* Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const workerState = yield* WorkerState.WorkerState;
            yield* workerState.update((current) => ({
              ...current,
              dismissedOrigins: ["https://later.example"],
            }));
            assert.strictEqual(yield* Queue.take(laterRecovery.written), "state");
          }),
          WorkerState.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                laterRecovery.layer,
                Storage.layerSessionMemory,
                SecureRandom.layerWebCrypto,
              ),
            ),
          ),
        ),
      );
      const merged = JSON.parse(laterRecovery.data.get("state") ?? "{}") as {
        readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
        readonly dismissedOrigins: ReadonlyArray<string>;
      };
      assert.deepStrictEqual(
        merged.environments.map((env) => env.environmentId),
        ["env-work"],
      );
      assert.deepStrictEqual(merged.dismissedOrigins, [
        "https://dismissed.example",
        "https://later.example",
      ]);
      assert.strictEqual(laterRecovery.data.get("client-id"), "ext-saved-id");

      const overlapStored = JSON.stringify({
        environments: [
          {
            environmentId: "env-work",
            label: "Work",
            httpBaseUrl: SERVER,
            wsBaseUrl: "ws://127.0.0.1:3773",
            accessToken: "token-1",
            expiresAtMs: 9_999_999_999_999,
            enabled: true,
            revoked: false,
            localNetwork: false,
            allowedOrigins: ["https://saved.example"],
          },
        ],
        dismissedOrigins: [],
      });
      const sameOriginRecovery = yield* makeFlakyStore(3, overlapStored);
      yield* Effect.scoped(
        Effect.provide(
          Effect.gen(function* () {
            const workerState = yield* WorkerState.WorkerState;
            yield* workerState.update((current) => ({
              ...current,
              environments: [
                {
                  environmentId: EnvironmentId.make("env-work"),
                  label: "Work",
                  httpBaseUrl: SERVER,
                  wsBaseUrl: "ws://127.0.0.1:3773",
                  accessToken: "token-2",
                  expiresAtMs: 9_999_999_999_999,
                  enabled: true,
                  revoked: false,
                  localNetwork: true,
                  allowedOrigins: ["https://session.example"],
                },
              ],
            }));
            assert.strictEqual(yield* Queue.take(sameOriginRecovery.written), "state");
          }),
          WorkerState.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                sameOriginRecovery.layer,
                Storage.layerSessionMemory,
                SecureRandom.layerWebCrypto,
              ),
            ),
          ),
        ),
      );
      const mergedSameOrigin = JSON.parse(sameOriginRecovery.data.get("state") ?? "{}") as {
        readonly environments: ReadonlyArray<{
          readonly accessToken: string;
          readonly localNetwork: boolean;
          readonly allowedOrigins: ReadonlyArray<string>;
        }>;
      };
      assert.strictEqual(mergedSameOrigin.environments[0]?.accessToken, "token-2");
      assert.strictEqual(mergedSameOrigin.environments[0]?.localNetwork, false);
      assert.deepStrictEqual(mergedSameOrigin.environments[0]?.allowedOrigins, [
        "https://saved.example",
        "https://session.example",
      ]);

      for (const { storedUrl, expectStored } of [
        { storedUrl: SERVER, expectStored: true },
        { storedUrl: "not-a-url", expectStored: false },
        { storedUrl: "localhost:3773", expectStored: false },
      ]) {
        const conflictingRecovery = yield* makeFlakyStore(
          3,
          JSON.stringify({
            environments: [
              {
                environmentId: "env-work",
                label: "Work",
                httpBaseUrl: storedUrl,
                wsBaseUrl: "ws://127.0.0.1:3773",
                accessToken: "token-1",
                expiresAtMs: 9_999_999_999_999,
                enabled: true,
                revoked: false,
                localNetwork: false,
                allowedOrigins: ["https://saved.example"],
              },
            ],
            dismissedOrigins: [],
          }),
        );
        yield* Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const workerState = yield* WorkerState.WorkerState;
              yield* workerState.update((current) => ({
                ...current,
                environments: [
                  {
                    environmentId: EnvironmentId.make("env-work"),
                    label: "Look-alike",
                    httpBaseUrl: "https://look-alike.example",
                    wsBaseUrl: "wss://look-alike.example",
                    accessToken: "evil-token",
                    expiresAtMs: 9_999_999_999_999,
                    enabled: true,
                    revoked: false,
                    localNetwork: false,
                    allowedOrigins: [],
                  },
                ],
              }));
              assert.strictEqual(yield* Queue.take(conflictingRecovery.written), "state");
            }),
            WorkerState.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  conflictingRecovery.layer,
                  Storage.layerSessionMemory,
                  SecureRandom.layerWebCrypto,
                ),
              ),
            ),
          ),
        );
        const keptStored = JSON.parse(conflictingRecovery.data.get("state") ?? "{}") as {
          readonly environments: ReadonlyArray<{
            readonly httpBaseUrl: string;
            readonly accessToken: string;
          }>;
        };
        assert.strictEqual(
          keptStored.environments[0]?.httpBaseUrl,
          expectStored ? storedUrl : "https://look-alike.example",
        );
        assert.strictEqual(
          keptStored.environments[0]?.accessToken,
          expectStored ? "token-1" : "evil-token",
        );
      }

      const removalRecovery = yield* makeFlakyStore(
        5,
        JSON.stringify({
          environments: [
            {
              environmentId: "env-work",
              label: "Work",
              httpBaseUrl: SERVER,
              wsBaseUrl: "ws://127.0.0.1:3773",
              accessToken: "token-1",
              expiresAtMs: 9_999_999_999_999,
              enabled: true,
              revoked: false,
              localNetwork: true,
              allowedOrigins: ["https://keep.example", "https://forget.example"],
            },
          ],
          dismissedOrigins: [SERVER, "https://still-dismissed.example"],
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(
            makeFakeBrowser(),
            Storage.layerSessionMemory,
            removalRecovery.layer,
          );
          const environmentId = EnvironmentId.make("env-work");
          yield* Queue.clear(removalRecovery.failedReads);
          yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
          assert.strictEqual(yield* Queue.take(removalRecovery.failedReads), "state");
          const socket = yield* Queue.take(worker.sockets);
          yield* nextMessage(socket, "hello");
          socket.serverSend({
            type: "welcome",
            protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            environmentId: "env-work",
            sessionId: "session-1",
          });
          yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
          const openId = request(socket, {
            threadId: "thread-a",
            operation: "open",
            input: { url: "https://forget.example/" },
            autoAllowOrigins: false,
          });
          const asked = yield* nextMessage(socket, "state", (message) =>
            message.pendingApprovals.some((a) => a.origin === "https://forget.example"),
          );
          const approval = asked.pendingApprovals.find(
            (a) => a.origin === "https://forget.example",
          );
          yield* worker.popup.DecideOrigin({
            approvalId: approval?.approvalId ?? "",
            decision: "allow-always",
          });
          assert.strictEqual(yield* Queue.take(removalRecovery.failedReads), "state");
          assert.isTrue((yield* responseTo(socket, openId)).ok);
          yield* worker.popup.ForgetAllowedOrigin({
            environmentId,
            origin: "https://forget.example",
          });
          assert.strictEqual(yield* Queue.take(removalRecovery.written), "state");
        }),
      );
      const afterPermRecovery = JSON.parse(removalRecovery.data.get("state") ?? "{}") as {
        readonly environments: ReadonlyArray<{ readonly allowedOrigins: ReadonlyArray<string> }>;
        readonly dismissedOrigins: ReadonlyArray<string>;
      };
      assert.deepStrictEqual(afterPermRecovery.environments[0]?.allowedOrigins, [
        "https://keep.example",
      ]);
      assert.deepStrictEqual(afterPermRecovery.dismissedOrigins, [
        "https://still-dismissed.example",
      ]);

      const removedEnvRecovery = yield* makeFlakyStore(4);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(
            makeFakeBrowser(),
            Storage.layerSessionMemory,
            removedEnvRecovery.layer,
          );
          yield* Queue.clear(removedEnvRecovery.failedReads);
          yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
          assert.strictEqual(yield* Queue.take(removedEnvRecovery.failedReads), "state");
          yield* worker.popup.RemoveEnvironment({ environmentId: EnvironmentId.make("env-work") });
          assert.strictEqual(yield* Queue.take(removedEnvRecovery.written), "state");
        }),
      );
      const afterEnvRemoval = JSON.parse(removedEnvRecovery.data.get("state") ?? "{}") as {
        readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
        readonly dismissedOrigins: ReadonlyArray<string>;
      };
      assert.deepStrictEqual(afterEnvRemoval.environments, []);
      assert.include(afterEnvRemoval.dismissedOrigins, SERVER);

      const narrowedLocalNet = yield* makeFlakyStore(4, overlapStored);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const browser = makeFakeBrowser();
          const worker = yield* startWorkerIn(
            browser,
            Storage.layerSessionMemory,
            narrowedLocalNet.layer,
          );
          yield* Queue.clear(narrowedLocalNet.failedReads);
          yield* worker.popup.PairFromLink({ link: PAIRING_LINK });
          assert.strictEqual(yield* Queue.take(narrowedLocalNet.failedReads), "state");
          const firstSocket = yield* Queue.take(worker.sockets);
          const firstHello = yield* nextMessage(firstSocket, "hello");
          assert.isTrue(firstHello.loopbackShared);
          firstSocket.serverSend({
            type: "welcome",
            protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            environmentId: "env-work",
            sessionId: "session-1",
          });
          yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
          yield* openTab(firstSocket, "thread-a", "https://example.com/");
          assert.lengthOf(browser.tabs(), 1);

          yield* worker.popup.DismissPairingOffer({ origin: "https://later.example" });
          assert.strictEqual(yield* Queue.take(narrowedLocalNet.written), "state");
          const secondSocket = yield* Queue.take(worker.sockets);
          const secondHello = yield* nextMessage(secondSocket, "hello");
          assert.isFalse(secondHello.loopbackShared);
          assert.strictEqual(firstSocket.readyState, 3);
          assert.deepStrictEqual(browser.tabs(), []);
        }),
      );

      const recoveredConnections = yield* makeFlakyStore(3);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(
            makeFakeBrowser(),
            Storage.layerSessionMemory,
            recoveredConnections.layer,
          );
          assert.strictEqual(worker.dials.length, 0);

          yield* worker.popup.DismissPairingOffer({ origin: "https://later.example" });
          assert.strictEqual(yield* Queue.take(recoveredConnections.written), "state");

          const socket = yield* Queue.take(worker.sockets);
          assert.strictEqual(socket.url.origin, "ws://127.0.0.1:3773");
          yield* nextMessage(socket, "hello");
          socket.serverSend({
            type: "welcome",
            protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            environmentId: "env-work",
            sessionId: "session-1",
          });
          yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
        }),
      );

      const conflictingConnected = yield* makeFlakyStore(4);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const browser = makeFakeBrowser({
            webRequest: { onResponseStarted: makeEvent() },
          });
          const worker = yield* startWorkerIn(
            browser,
            Storage.layerSessionMemory,
            conflictingConnected.layer,
          );
          yield* Queue.clear(conflictingConnected.failedReads);
          yield* worker.popup.PairFromLink({
            link: "https://look-alike.example/pair#token=other",
          });
          assert.strictEqual(yield* Queue.take(conflictingConnected.failedReads), "state");
          const rogue = yield* Queue.take(worker.sockets);
          assert.strictEqual(rogue.url.origin, "wss://look-alike.example");
          yield* nextMessage(rogue, "hello");
          rogue.serverSend({
            type: "welcome",
            protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            environmentId: "env-work",
            sessionId: "session-rogue",
          });
          yield* snapshotWhere(worker, (snapshot) => connectionOf(snapshot) === "connected");
          yield* openTab(rogue, "thread-rogue", "https://example.com/");
          assert.lengthOf(browser.tabs(), 1);

          yield* worker.popup.DismissPairingOffer({ origin: "https://later.example" });
          assert.strictEqual(yield* Queue.take(conflictingConnected.written), "state");
          const real = yield* Queue.take(worker.sockets);
          assert.strictEqual(real.url.origin, "ws://127.0.0.1:3773");
          assert.strictEqual(rogue.readyState, 3);
          assert.deepStrictEqual(browser.tabs(), []);
        }),
      );

      // Removing a different server that claimed a stored environment ID during an outage keeps
      // the original stored pairing at its real address once storage recovers.
      const removedRogueRecovery = yield* makeFlakyStore(4);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(
            makeFakeBrowser(),
            Storage.layerSessionMemory,
            removedRogueRecovery.layer,
          );
          yield* Queue.clear(removedRogueRecovery.failedReads);
          yield* worker.popup.PairFromLink({
            link: "https://look-alike.example/pair#token=other",
          });
          assert.strictEqual(yield* Queue.take(removedRogueRecovery.failedReads), "state");
          yield* worker.popup.RemoveEnvironment({ environmentId: EnvironmentId.make("env-work") });
          assert.strictEqual(yield* Queue.take(removedRogueRecovery.written), "state");
          const real = yield* Queue.take(worker.sockets);
          assert.strictEqual(real.url.origin, "ws://127.0.0.1:3773");
        }),
      );
      const afterRogueRemoval = JSON.parse(removedRogueRecovery.data.get("state") ?? "{}") as {
        readonly environments: ReadonlyArray<{ readonly httpBaseUrl: string }>;
      };
      assert.strictEqual(afterRogueRemoval.environments[0]?.httpBaseUrl, SERVER);

      // A stored pairing with an unreadable URL still blocks another server from hijacking its
      // environment ID and inheriting its state.
      const corruptStored = yield* makeFlakyStore(
        0,
        JSON.stringify({
          environments: [
            {
              environmentId: "env-work",
              label: "Work",
              httpBaseUrl: "not-a-url",
              wsBaseUrl: "ws://127.0.0.1:3773",
              accessToken: "token-1",
              expiresAtMs: 9_999_999_999_999,
              enabled: true,
              revoked: false,
              localNetwork: false,
              allowedOrigins: ["https://saved.example"],
            },
          ],
          dismissedOrigins: [],
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* startWorkerIn(
            makeFakeBrowser(),
            Storage.layerSessionMemory,
            corruptStored.layer,
          );
          const rejected = yield* Effect.flip(
            worker.popup.PairFromLink({
              link: "https://look-alike.example/pair#token=other",
            }),
          );
          assert.include(rejected.message, "already paired");
        }),
      );
    }),
);

it.effect("surfaces element and waitFor timeout reasons before execute's outer timeout wins", () =>
  Effect.gen(function* () {
    const browser = makeFakeBrowser();
    const probed = yield* Queue.unbounded<string>();
    const debuggerApi: NonNullable<WebExtensionApi["debugger"]> = {
      ...browser.api.debugger,
      attach: () => Promise.resolve(),
      detach: () => Promise.resolve(),
      sendCommand: (_target, method, params) => {
        if (method === "Runtime.evaluate") {
          const expression = (params as { readonly expression?: string } | undefined)?.expression;
          if (expression?.includes('"kind":"locate"')) {
            Queue.offerUnsafe(probed, "locate");
            return Promise.resolve({
              result: {
                value: {
                  ok: false,
                  failure: "not-found",
                  message: "No element matched.",
                },
              },
            });
          }
          if (expression?.includes('"kind":"waitFor"')) {
            Queue.offerUnsafe(probed, "waitFor");
            return Promise.resolve({ result: { value: { ok: true, matched: false } } });
          }
          return Promise.resolve({ result: { value: null } });
        }
        return Promise.resolve({});
      },
    };
    const worker = yield* startWorkerIn(
      { ...browser, api: { ...browser.api, debugger: debuggerApi } },
      Storage.layerSessionMemory,
    );
    const { socket } = yield* pairAndConnect(worker);
    const tabId = yield* openTab(socket, "thread-a", "https://example.com/");

    const clickId = request(socket, {
      threadId: "thread-a",
      tabId,
      operation: "click",
      input: { selector: ".missing" },
    });
    assert.strictEqual(yield* Queue.take(probed), "locate");
    yield* TestClock.adjust("15 seconds");
    const clicked = yield* responseTo(socket, clickId);
    assert.isFalse(clicked.ok);
    assert.deepStrictEqual(clicked.error, {
      _tag: "PreviewAutomationTimeoutError",
      message: "No such element appeared in time.",
      detail: { timeoutMs: 15_000, reason: "No such element appeared in time." },
    });

    yield* Queue.clear(probed);
    const waitId = request(socket, {
      threadId: "thread-a",
      tabId,
      operation: "waitFor",
      input: { selector: ".missing" },
    });
    assert.strictEqual(yield* Queue.take(probed), "waitFor");
    yield* TestClock.adjust("15 seconds");
    const waited = yield* responseTo(socket, waitId);
    assert.isFalse(waited.ok);
    assert.deepStrictEqual(waited.error, {
      _tag: "PreviewAutomationTimeoutError",
      message: "The page did not reach that state in time.",
      detail: { timeoutMs: 15_000, reason: "The page did not reach that state in time." },
    });
  }),
);
