// oxlint-disable-next-line effecttsgo/node-builtin-import -- Subscriber IDs use NodeCrypto.
import * as NodeCrypto from "node:crypto";

import type { MirrorClientMessage } from "@t3tools/contracts/fork/previewDomMirror";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { Page } from "playwright-core";

import * as ServerConfig from "../../config.ts";
import { parseBlockedPorts } from "../builtinProxy/proxyPolicy.ts";
import type { LoopbackRouter } from "../previewLoopbackRouting.ts";
import { createAssetProxy, type MirrorAssetResult } from "./assetProxy.ts";
import {
  executeMirrorInput,
  mergeCoalescedMirrorMessage,
  mirrorCoalesceKey,
  parseMirrorInput,
} from "./mirrorInput.ts";
import { createTabMirror, type MirrorSubscriberOutput, type TabMirrorHandle } from "./TabMirror.ts";

export class PreviewDomMirrorUnsupportedError extends Schema.TaggedError<PreviewDomMirrorUnsupportedError>()(
  "PreviewDomMirrorUnsupportedError",
  {
    threadId: Schema.String,
    tabId: Schema.String,
  },
) {}

export class PreviewDomMirrorTabGoneError extends Schema.TaggedError<PreviewDomMirrorTabGoneError>()(
  "PreviewDomMirrorTabGoneError",
  {
    threadId: Schema.String,
    tabId: Schema.String,
  },
) {}

export interface MirrorSubscription {
  readonly output: Queue.Dequeue<MirrorSubscriberOutput>;
  readonly receive: (message: MirrorClientMessage) => Effect.Effect<void>;
}

export type PageLookupOutcome =
  | { readonly _tag: "page"; readonly page: Page; readonly profileScope: string }
  | { readonly _tag: "unsupported" }
  | { readonly _tag: "gone" };

export interface Api {
  readonly attach: (input: {
    readonly threadId: string;
    readonly tabId: string;
    readonly sessionId: string;
    readonly clientId?: string;
  }) => Effect.Effect<
    MirrorSubscription,
    PreviewDomMirrorUnsupportedError | PreviewDomMirrorTabGoneError,
    Scope.Scope
  >;
  readonly coalesceKey: (message: Record<string, unknown>) => string | null;
  readonly mergeCoalesced: (
    waiting: Record<string, unknown>,
    next: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly input: (
    page: Page,
    viewerId: string,
    message: Record<string, unknown>,
    dispatch: (standard: Record<string, unknown>) => Promise<unknown>,
  ) => Promise<boolean>;
  readonly watching: (page: Page) => boolean;
  readonly pointer: (
    page: Page,
    pointer: {
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    },
  ) => void;
  readonly asset: (key: string, url: string, acceptHeader?: string) => Promise<MirrorAssetResult>;
  readonly revokeSession: (sessionId: string) => void;
  readonly hasSessionGrants: (sessionId: string) => boolean;
  readonly onSessionGrantsEmpty: (sessionId: string, listener: () => void) => () => void;
  readonly clearProfileCache: (profileScope?: string) => void;
}

export const make = Effect.fn("PreviewDomMirror.make")(function* (deps: {
  readonly findPage: (threadId: string, tabId: string) => Effect.Effect<PageLookupOutcome>;
  readonly loopbackRouter: LoopbackRouter;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const env = yield* HostProcess.Environment;
  const blockedPorts = parseBlockedPorts(env.T3CODE_PORT_PROXY_BLOCKED_PORTS);

  const assetProxy = createAssetProxy({
    loopbackRouter: deps.loopbackRouter,
    serverPort: config.port,
    blockedPorts,
  });

  const mirrors = new Map<Page, TabMirrorHandle>();

  const getOrCreateMirror = (page: Page): TabMirrorHandle => {
    const existing = mirrors.get(page);
    if (existing) return existing;
    const created = createTabMirror({
      page,
      onIdleCleanup: () => {
        if (mirrors.get(page) === created) mirrors.delete(page);
      },
      onPageClosed: () => {
        if (mirrors.get(page) === created) mirrors.delete(page);
        assetProxy.revokePage(page);
      },
    });
    mirrors.set(page, created);
    return created;
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const handles = [...mirrors.values()];
      mirrors.clear();
      assetProxy.dispose();
      yield* Effect.forEach(
        handles,
        (handle) => Effect.promise(() => handle.dispose().catch(() => undefined)),
        { concurrency: "unbounded" },
      );
    }),
  );

  const attach: Api["attach"] = Effect.fn("PreviewDomMirror.attach")(function* (input) {
    const found = yield* deps.findPage(input.threadId, input.tabId);
    if (found._tag === "gone") {
      return yield* new PreviewDomMirrorTabGoneError({
        threadId: input.threadId,
        tabId: input.tabId,
      });
    }
    if (found._tag === "unsupported") {
      return yield* new PreviewDomMirrorUnsupportedError({
        threadId: input.threadId,
        tabId: input.tabId,
      });
    }
    if (found.page.isClosed()) {
      return yield* new PreviewDomMirrorTabGoneError({
        threadId: input.threadId,
        tabId: input.tabId,
      });
    }

    const mirror = getOrCreateMirror(found.page);
    const assetKey = assetProxy.acquireGrant(input.sessionId, found.page, found.profileScope);
    const subId = NodeCrypto.randomUUID();
    const queue = yield* Queue.unbounded<MirrorSubscriberOutput>();
    const subscription = mirror.addSubscriber({
      id: subId,
      clientId: input.clientId && input.clientId.length > 0 ? input.clientId : subId,
      sessionId: input.sessionId,
      assetKey,
      queue,
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscription.detach();
        assetProxy.releaseSocket(assetKey);
      }),
    );

    return {
      output: subscription.output,
      receive: subscription.receive,
    };
  });

  const handleInput: Api["input"] = async (page, viewerId, message, dispatch) => {
    const op = parseMirrorInput(message);
    if (!op) return false;
    const mirror = mirrors.get(page);
    if (!mirror) return true;
    await executeMirrorInput({
      tabMirror: mirror,
      viewerId,
      op,
      dispatch,
    });
    return true;
  };

  const watching: Api["watching"] = (page) => mirrors.get(page)?.watching() ?? false;

  const pointer: Api["pointer"] = (page, next) => {
    mirrors.get(page)?.pushPointer(next);
  };

  return {
    attach,
    coalesceKey: mirrorCoalesceKey,
    mergeCoalesced: mergeCoalescedMirrorMessage,
    input: handleInput,
    watching,
    pointer,
    asset: (key, url, acceptHeader) => assetProxy.fetchAsset(key, url, acceptHeader),
    revokeSession: (sessionId) => assetProxy.revokeSession(sessionId),
    hasSessionGrants: (sessionId) => assetProxy.hasSessionGrants(sessionId),
    onSessionGrantsEmpty: (sessionId, listener) =>
      assetProxy.onSessionGrantsEmpty(sessionId, listener),
    clearProfileCache: (profileScope) => assetProxy.clearProfileCache(profileScope),
  } satisfies Api;
});
