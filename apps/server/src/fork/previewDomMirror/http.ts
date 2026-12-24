import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  MirrorClientMessageSchema,
  PREVIEW_MIRROR_BASE_PATH,
  PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE,
  PREVIEW_MIRROR_UNAUTHORIZED_CLOSE_CODE,
  PREVIEW_MIRROR_UNSUPPORTED_CLOSE_CODE,
  type MirrorClientMessage,
} from "@t3tools/contracts/fork/previewDomMirror";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../../auth/http.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerBrowser from "../../preview/ServerBrowser.ts";
import { requestUrl } from "../../requestUrl.ts";

const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const ASSET_PREFIX = `${PREVIEW_MIRROR_BASE_PATH}/asset/`;
const textDecoder = new TextDecoder();
const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(MirrorClientMessageSchema),
);

function parseClientMessage(chunk: Uint8Array | string): MirrorClientMessage | null {
  const raw = typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
  const decoded = decodeClientMessage(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

const makeHandler = Effect.fnUntraced(function* (
  browser: ServerBrowser.ServerBrowser["Service"],
  sessions: SessionStore.SessionStore["Service"],
  routeScope: Scope.Scope,
  sessionWatchers: Map<AuthSessionId, object>,
) {
  const domMirror = browser.domMirror;
  if (!domMirror) return HttpServerResponse.text("Not Found", { status: 404 });

  const ensureSessionGrantWatcher = Effect.fn("PreviewDomMirrorHttp.ensureSessionGrantWatcher")(
    function* (sessionId: AuthSessionId, proofKeyThumbprint?: string) {
      if (sessionWatchers.has(sessionId) || !domMirror.hasSessionGrants(sessionId)) return;
      const token = {};
      sessionWatchers.set(sessionId, token);
      const drained = yield* Deferred.make<void>();
      const unsubscribe = domMirror.onSessionGrantsEmpty(sessionId, () => {
        Deferred.doneUnsafe(drained, Exit.void);
      });
      if (!domMirror.hasSessionGrants(sessionId)) {
        unsubscribe();
        if (sessionWatchers.get(sessionId) === token) sessionWatchers.delete(sessionId);
        return;
      }
      const watchEffect = Effect.raceFirst(
        sessions.awaitInvalidation(sessionId, proofKeyThumbprint).pipe(
          Effect.tap(() => Effect.sync(() => domMirror.revokeSession(sessionId))),
          Effect.ignore,
        ),
        Deferred.await(drained),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            unsubscribe();
            if (sessionWatchers.get(sessionId) === token) {
              sessionWatchers.delete(sessionId);
            }
          }),
        ),
      );
      yield* Effect.forkIn(watchEffect, routeScope);
    },
  );

  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });

  const { pathname, searchParams } = url.value;

  if (pathname.startsWith(ASSET_PREFIX)) {
    const rest = pathname.slice(ASSET_PREFIX.length);
    const key = rest.endsWith("/") ? rest.slice(0, -1) : rest;
    if (key.length === 0 || key.includes("/")) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const targetUrl = searchParams.get("u") ?? "";
    if (targetUrl.length === 0) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const acceptHeader =
      typeof request.headers.accept === "string" ? request.headers.accept : undefined;
    const result = yield* Effect.promise(() => domMirror.asset(key, targetUrl, acceptHeader));
    if (!result.ok) {
      return HttpServerResponse.text(result.error.message, {
        status: result.error.status,
        headers: {
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    }
    return HttpServerResponse.uint8Array(result.asset.body, {
      status: result.asset.status,
      headers: result.asset.headers,
    });
  }

  if (
    pathname !== `${PREVIEW_MIRROR_BASE_PATH}/ws` ||
    request.headers.upgrade?.toLowerCase() !== "websocket"
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const session = yield* authenticateMediaRequest(AuthPreviewOperateScope);
  const threadId = searchParams.get("threadId") ?? "";
  const tabId = searchParams.get("tabId") ?? "";
  const clientId = searchParams.get("clientId") ?? undefined;
  if (threadId.length === 0 || tabId.length === 0) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const mirrorLoop = Effect.scoped(
    Effect.gen(function* () {
      const attached = yield* domMirror
        .attach({
          threadId,
          tabId,
          sessionId: session.sessionId,
          ...(clientId ? { clientId } : {}),
        })
        .pipe(
          Effect.map((subscription) => ({ _tag: "attached" as const, subscription })),
          Effect.catchTags({
            PreviewDomMirrorTabGoneError: () => Effect.succeed({ _tag: "gone" as const }),
            PreviewDomMirrorUnsupportedError: () =>
              Effect.succeed({ _tag: "unsupported" as const }),
          }),
        );

      if (attached._tag === "attached") {
        yield* ensureSessionGrantWatcher(session.sessionId, session.proofKeyThumbprint);
      }

      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // Keep sec-websocket-extensions intact so NodeHttpServer's perMessageDeflate compresses JSON snapshots.
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;

      if (attached._tag === "gone") {
        yield* writer.write(
          new Socket.CloseEvent(PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE, "tab closed"),
        );
        return HttpServerResponse.empty();
      }
      if (attached._tag === "unsupported") {
        yield* writer.write(
          new Socket.CloseEvent(PREVIEW_MIRROR_UNSUPPORTED_CLOSE_CODE, "mirror unsupported"),
        );
        return HttpServerResponse.empty();
      }

      const { subscription } = attached;

      const writeText = (text: string) =>
        Effect.suspend(() => {
          const bytes = Buffer.byteLength(text) + 14;
          if (transport.writableLength + bytes > MAX_SOCKET_BUFFER_BYTES) {
            return Effect.sync(() => transport.destroy()).pipe(Effect.andThen(Effect.interrupt));
          }
          return writer.write(text);
        });

      const sendOutput = Queue.take(subscription.output).pipe(
        Effect.flatMap((item) => {
          if (item._tag === "gone") {
            return writer
              .write(new Socket.CloseEvent(PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE, "tab closed"))
              .pipe(Effect.andThen(Effect.interrupt));
          }
          return writeText(item.text);
        }),
      );

      const receiveInput = reader.pull.pipe(
        Effect.flatMap((chunks) =>
          Effect.forEach(
            chunks,
            (chunk) => {
              const message = parseClientMessage(chunk);
              return message ? subscription.receive(message) : Effect.void;
            },
            { discard: true },
          ),
        ),
      );

      const invalidationWatcher = sessions
        .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
        .pipe(
          Effect.tap(() => Effect.sync(() => domMirror.revokeSession(session.sessionId))),
          Effect.andThen(
            writer
              .write(
                new Socket.CloseEvent(
                  PREVIEW_MIRROR_UNAUTHORIZED_CLOSE_CODE,
                  "session invalidated",
                ),
              )
              .pipe(Effect.ignore),
          ),
          Effect.as(HttpServerResponse.empty()),
          Effect.catchTags({
            SessionCredentialVerificationError: (error) =>
              failEnvironmentInternal("internal_error", error),
          }),
        );

      return yield* Effect.raceFirst(
        Effect.raceFirst(Effect.forever(sendOutput), Effect.forever(receiveInput)),
        invalidationWatcher,
      ).pipe(Effect.onInterrupt(() => Effect.sync(() => transport.destroy())));
    }),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));

  return yield* mirrorLoop;
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const sessions = yield* SessionStore.SessionStore;
    const routeScope = yield* Effect.scope;
    const sessionWatchers = new Map<AuthSessionId, object>();
    yield* router.add(
      "GET",
      `${PREVIEW_MIRROR_BASE_PATH}/*`,
      makeHandler(browser, sessions, routeScope, sessionWatchers),
    );
  }),
);
