import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { rewriteRedirectLocation } from "./proxyPolicy.ts";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "x-forwarded-proto",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "set-cookie",
  "clear-site-data",
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const connectionHeaderTokens = (headerValue: string | undefined): ReadonlySet<string> => {
  if (!headerValue) return new Set();
  const tokens = new Set<string>();
  for (const token of headerValue.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized.length > 0) tokens.add(normalized);
  }
  return tokens;
};

export const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.headers.upgrade?.toLowerCase() === "websocket";

export const servedPortOf = (request: HttpServerRequest.HttpServerRequest): number | undefined => {
  const source = request.source;
  if (typeof source !== "object" || source === null || !("socket" in source)) return undefined;
  const socket = source.socket;
  if (typeof socket !== "object" || socket === null || !("localPort" in socket)) return undefined;
  return typeof socket.localPort === "number" && socket.localPort > 0
    ? socket.localPort
    : undefined;
};

const destroyRequestTransport = (request: HttpServerRequest.HttpServerRequest): void => {
  const source = request.source;
  if (typeof source !== "object" || source === null || !("socket" in source)) return;
  const socket = source.socket;
  if (
    typeof socket === "object" &&
    socket !== null &&
    "destroy" in socket &&
    typeof socket.destroy === "function"
  ) {
    socket.destroy();
  }
};

const forwardRequestHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  upstreamOrigin: string,
): Record<string, string> => {
  const dynamicHopByHop = connectionHeaderTokens(request.headers.connection);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower) || dynamicHopByHop.has(lower) || value === undefined) {
      continue;
    }
    headers[lower] = value;
  }
  if (request.headers.origin !== undefined) {
    headers.origin = upstreamOrigin;
  }
  return headers;
};

const requestedWebSocketProtocols = (
  request: HttpServerRequest.HttpServerRequest,
): ReadonlyArray<string> => {
  const header = request.headers["sec-websocket-protocol"];
  if (!header) return [];
  return header
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
};

const openUpstreamWebSocket = (
  url: string,
  protocols: ReadonlyArray<string>,
  headers: Record<string, string>,
) => {
  let nativeSocket: (Socket.WebSocketLike & { readonly protocol?: string }) | undefined;
  const capturingConstructor = Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const make = yield* Socket.WebSocketConstructor;
      return (socketUrl, options) => {
        const created = make(socketUrl, options);
        nativeSocket = created;
        // Effect drops its listeners before closing a socket that is still connecting, and `ws`
        // then emits an `error` nobody handles, which exits the server.
        created.addEventListener("error", () => undefined);
        return created;
      };
    }),
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));
  return Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(url, {
      openTimeout: "10 seconds",
      ...(protocols.length > 0 ? { protocols: [...protocols] } : {}),
      headers,
    });
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    return { reader, writer, protocol: nativeSocket?.protocol ?? "" };
  }).pipe(Effect.provide(capturingConstructor));
};

/** The server accepts the first protocol the client offered, so leave only the upstream's choice. */
const selectClientProtocol = (request: HttpServerRequest.HttpServerRequest, protocol: string) => {
  const { headers } = NodeHttpServerRequest.toIncomingMessage(request);
  if (protocol === "") delete headers["sec-websocket-protocol"];
  else headers["sec-websocket-protocol"] = protocol;
};

const pumpFrames =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Reader, sink: Socket.Writer) {
    while (true) {
      yield* sink.writeAll(yield* source.pull);
    }
  });

export const proxyWebSocket = Effect.fn("BuiltinProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  options: {
    readonly upstreamUrl: string;
    readonly invalidated: Effect.Effect<void>;
  },
) {
  const wsUrl = options.upstreamUrl.replace(/^http/i, "ws");
  const upstreamOrigin = new URL(options.upstreamUrl).origin;
  const protocols = requestedWebSocketProtocols(request);
  const headers = forwardRequestHeaders(request, upstreamOrigin);

  const runBridge = Effect.scoped(
    Effect.gen(function* () {
      const upstream = yield* openUpstreamWebSocket(wsUrl, protocols, headers).pipe(
        Effect.catch((cause) =>
          Effect.logDebug("Builtin proxy WebSocket upstream failed", { wsUrl, cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (upstream === null) {
        return HttpServerResponse.text("Bad Gateway", { status: 502, headers: NO_STORE_HEADERS });
      }
      return yield* Effect.gen(function* () {
        selectClientProtocol(request, upstream.protocol);
        const client = yield* request.upgrade;
        const clientReader = yield* client.reader;
        const clientWriter = yield* client.writer;
        yield* Effect.raceFirst(
          pumpFrames(upstream.reader, clientWriter),
          pumpFrames(clientReader, upstream.writer),
        ).pipe(Effect.ignoreCause);
        return HttpServerResponse.empty();
      }).pipe(
        Effect.catch((cause) =>
          Effect.logDebug("Builtin proxy WebSocket client upgrade failed", { wsUrl, cause }).pipe(
            Effect.as(HttpServerResponse.empty()),
          ),
        ),
      );
    }),
  ).pipe(Effect.onInterrupt(() => Effect.sync(() => destroyRequestTransport(request))));

  return yield* Effect.raceFirst(
    runBridge,
    options.invalidated.pipe(Effect.as(HttpServerResponse.empty())),
  );
});

const shouldStreamRequestBody = (
  request: HttpServerRequest.HttpServerRequest,
  method: HttpMethod.HttpMethod,
): boolean => {
  if (method === "GET" || method === "HEAD") return false;
  if (method === "OPTIONS") {
    return (
      request.headers["content-length"] !== undefined ||
      request.headers["transfer-encoding"] !== undefined ||
      request.headers["content-type"] !== undefined
    );
  }
  return true;
};

export const proxyHttp = Effect.fn("BuiltinProxy.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  options: {
    readonly upstreamUrl: string;
    readonly mountPrefix: string;
    readonly invalidated: Effect.Effect<void>;
  },
) {
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", {
      status: 405,
      headers: NO_STORE_HEADERS,
    });
  }
  const upstreamOrigin = new URL(options.upstreamUrl).origin;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamRequest = HttpClientRequest.make(method)(options.upstreamUrl).pipe(
    HttpClientRequest.setHeaders(forwardRequestHeaders(request, upstreamOrigin)),
    shouldStreamRequestBody(request, method)
      ? HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        })
      : (self) => self,
  );
  const response = yield* Effect.raceFirst(
    httpClient.execute(upstreamRequest).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.catch((cause) =>
        Effect.logDebug("Builtin proxy HTTP upstream failed", {
          upstreamUrl: options.upstreamUrl,
          cause,
        }).pipe(Effect.as("bad_gateway" as const)),
      ),
    ),
    options.invalidated.pipe(Effect.as("invalidated" as const)),
  );
  if (response === "bad_gateway") {
    return HttpServerResponse.text("Bad Gateway", { status: 502, headers: NO_STORE_HEADERS });
  }
  if (response === "invalidated") {
    return HttpServerResponse.empty({ status: 401, headers: NO_STORE_HEADERS });
  }

  const dynamicHopByHop = connectionHeaderTokens(response.headers.connection);
  const hadContentEncoding = response.headers["content-encoding"] !== undefined;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const lower = name.toLowerCase();
    if (
      DROPPED_RESPONSE_HEADERS.has(lower) ||
      dynamicHopByHop.has(lower) ||
      (hadContentEncoding && lower === "content-length") ||
      value === undefined
    ) {
      continue;
    }
    headers[lower] = value;
  }
  if (response.status >= 300 && response.status < 400 && headers.location !== undefined) {
    headers.location = rewriteRedirectLocation(
      headers.location,
      upstreamOrigin,
      options.mountPrefix,
    );
  }
  if (method === "HEAD" || NULL_BODY_STATUSES.has(response.status)) {
    return HttpServerResponse.empty({ status: response.status, headers });
  }
  return HttpServerResponse.stream(
    response.stream.pipe(Stream.interruptWhen(options.invalidated)),
    {
      status: response.status,
      headers,
      ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
    },
  );
});
