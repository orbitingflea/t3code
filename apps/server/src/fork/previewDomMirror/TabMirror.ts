// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Playwright/CDP event handlers and idle linger timer run outside Effect fibers.
import {
  PREVIEW_MIRROR_BASE_PATH,
  PREVIEW_MIRROR_PROTOCOL_VERSION,
  type MirrorClientMessage,
  type MirrorVerdictReason,
} from "@t3tools/contracts/fork/previewDomMirror";
import {
  COLLECTOR_BINDING_NAME,
  COLLECTOR_GLOBAL_API,
  COLLECTOR_WORLD_NAME,
  DEFAULT_SNAPSHOT_CHUNK_BYTES,
  buildCollectorInjectionScript,
  parseCollectorEnvelope,
  type CollectorResolvePointResult,
  type CollectorValueSyncPayload,
} from "@t3tools/shared/fork/previewDomMirror/collector";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { CDPSession, Page } from "playwright-core";

const MAX_UNACKED_BYTES = 4 * 1024 * 1024;
const MAX_UNACKED_AGE_MS = 5_000;
const DEFAULT_IDLE_LINGER_MS = 10_000;

type SubscriberState = "syncing" | "following" | "lagging" | "holding";

interface UnackedBatch {
  readonly seq: number;
  readonly bytes: number;
  readonly sentAt: number;
}

interface MirrorSubscriber {
  readonly id: string;
  readonly clientId: string;
  readonly sessionId: string;
  readonly assetKey: string;
  readonly queue: Queue.Queue<MirrorSubscriberOutput>;
  wantDom: boolean;
  state: SubscriberState;
  pendingReqId: string | null;
  minSeq: number;
  unackedBytes: number;
  readonly unackedBatches: Array<UnackedBatch>;
}

export type MirrorSubscriberOutput =
  | { readonly _tag: "message"; readonly text: string }
  | { readonly _tag: "gone" };

export interface TabMirrorOptions {
  readonly page: Page;
  readonly idleLingerMs?: number;
  readonly onIdleCleanup: () => void;
  readonly onPageClosed: () => void;
}

interface StoredVerdict {
  readonly mode: "dom" | "stream";
  readonly reason?: MirrorVerdictReason;
  readonly nav?: boolean;
}

export interface TabMirrorHandle {
  readonly addSubscriber: (input: {
    readonly id: string;
    readonly clientId: string;
    readonly sessionId: string;
    readonly assetKey: string;
    readonly queue?: Queue.Queue<MirrorSubscriberOutput>;
  }) => {
    readonly output: Queue.Dequeue<MirrorSubscriberOutput>;
    readonly receive: (message: MirrorClientMessage) => Effect.Effect<void>;
    readonly detach: () => void;
  };
  readonly watching: () => boolean;
  readonly pushPointer: (pointer: {
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
    readonly sequence: number;
  }) => void;
  readonly resolvePoint: (
    nodeId: number,
    rectIndex: number | null,
    fx: number,
    fy: number,
    scrollIfOffscreen: boolean,
  ) => Promise<CollectorResolvePointResult | null>;
  readonly setScroll: (
    nodeId: number,
    left: number,
    top: number,
    viewerId?: string,
  ) => Promise<boolean>;
  readonly syncValue: (nodeId: number, payload: CollectorValueSyncPayload) => Promise<boolean>;
  readonly focusNode: (nodeId: number) => Promise<boolean>;
  readonly dispose: () => Promise<void>;
}

const INJECTION_SCRIPT = buildCollectorInjectionScript({
  bindingName: COLLECTOR_BINDING_NAME,
  apiKey: COLLECTOR_GLOBAL_API,
  chunkMaxBytes: DEFAULT_SNAPSHOT_CHUNK_BYTES,
});

export function createTabMirror(options: TabMirrorOptions): TabMirrorHandle {
  const { page } = options;
  const idleLingerMs = options.idleLingerMs ?? DEFAULT_IDLE_LINGER_MS;

  const subscribers = new Map<string, MirrorSubscriber>();
  let cdp: CDPSession | null = null;
  let armPromise: Promise<void> | null = null;
  let scriptIdentifier: string | null = null;
  let mainFrameId: string | null = null;
  let isolatedContextId: number | null = null;
  let lingerTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  let epoch = 0;
  let currentDocToken: string | null = null;
  let lastVerdict: StoredVerdict | null = null;
  let reqCounter = 0;
  let lastObserving = true;

  const offerText = (sub: MirrorSubscriber, text: string) => {
    Queue.offerUnsafe(sub.queue, { _tag: "message", text });
  };

  const evaluateInCollector = async <T>(expression: string): Promise<T | null> => {
    if (disposed || !cdp || isolatedContextId === null) return null;
    try {
      const res = await cdp.send("Runtime.evaluate", {
        contextId: isolatedContextId,
        expression,
        returnByValue: true,
      });
      if (res.exceptionDetails) return null;
      return (res.result.value as T | undefined) ?? null;
    } catch {
      return null;
    }
  };

  const requestCollectorSnapshot = (reqId?: string) => {
    const arg = reqId ? JSON.stringify(reqId) : "undefined";
    void evaluateInCollector<boolean>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.requestSnapshot(${arg})`,
    );
  };

  const syncObservingState = (force = false) => {
    const anyWant = [...subscribers.values()].some((sub) => sub.wantDom);
    if (!force && anyWant === lastObserving) return;
    lastObserving = anyWant;
    void evaluateInCollector<void>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.setObserving(${anyWant ? "true" : "false"})`,
    );
  };

  const handleCollectorBinding = (ev: {
    name: string;
    payload: string;
    executionContextId: number;
  }) => {
    if (disposed || ev.name !== COLLECTOR_BINDING_NAME) return;
    const parsed = parseCollectorEnvelope(ev.payload);
    if (!parsed) return;
    const { header, body } = parsed;

    // Update isolated context ID when collector emits from its isolated world.
    if (isolatedContextId === null || ev.executionContextId !== isolatedContextId) {
      if (header.k === "doc" || header.tok === currentDocToken) {
        isolatedContextId = ev.executionContextId;
      }
    }

    switch (header.k) {
      case "doc": {
        if (header.tok === currentDocToken) return;
        currentDocToken = header.tok;
        epoch += 1;
        lastVerdict = null;
        const wire = JSON.stringify({ t: "doc", e: epoch });
        for (const sub of subscribers.values()) {
          sub.unackedBytes = 0;
          sub.unackedBatches.length = 0;
          sub.pendingReqId = null;
          sub.minSeq = 0;
          sub.state = sub.wantDom ? "syncing" : "holding";
          offerText(sub, wire);
        }
        syncObservingState(true);
        return;
      }

      case "verdict": {
        if (header.tok !== currentDocToken) return;
        lastVerdict = {
          mode: header.mode,
          ...(header.reason ? { reason: header.reason } : {}),
          ...(header.nav ? { nav: true } : {}),
        };
        const wire = JSON.stringify({
          t: "verdict",
          e: epoch,
          mode: header.mode,
          ...(header.reason ? { reason: header.reason } : {}),
          ...(header.nav ? { nav: true } : {}),
        });
        for (const sub of subscribers.values()) {
          offerText(sub, wire);
        }
        return;
      }

      case "snap": {
        if (header.tok !== currentDocToken || !body || !body.startsWith("{")) return;
        const reqPart = header.reqId ? `,"reqId":${JSON.stringify(header.reqId)}` : "";
        const wire = `{"t":"snap","e":${epoch},"asOf":${header.asOf},"part":${header.part},"last":${header.last ? "true" : "false"}${reqPart},${body.slice(1)}`;
        for (const sub of subscribers.values()) {
          if (!sub.wantDom) continue;
          const matchesTarget = header.reqId
            ? sub.pendingReqId === header.reqId
            : sub.state === "syncing" && sub.pendingReqId === null;
          if (!matchesTarget) continue;
          offerText(sub, wire);
          if (header.last) {
            sub.pendingReqId = null;
            sub.state = "following";
            sub.minSeq = header.asOf + 1;
            sub.unackedBytes = 0;
            sub.unackedBatches.length = 0;
          }
        }
        return;
      }

      case "ops": {
        if (header.tok !== currentDocToken || !body) return;
        const wire = `{"t":"ops","e":${epoch},"s":${header.s},"d":${body}}`;
        const byteLen = Buffer.byteLength(wire);
        const now = Date.now();
        for (const sub of subscribers.values()) {
          if (!sub.wantDom || sub.state !== "following" || header.s < sub.minSeq) continue;
          const oldest = sub.unackedBatches[0];
          const tooOld = oldest !== undefined && now - oldest.sentAt > MAX_UNACKED_AGE_MS;
          if (sub.unackedBytes + byteLen > MAX_UNACKED_BYTES || tooOld) {
            sub.state = "lagging";
            continue;
          }
          sub.unackedBytes += byteLen;
          sub.unackedBatches.push({ seq: header.s, bytes: byteLen, sentAt: now });
          offerText(sub, wire);
        }
        return;
      }

      case "scroll": {
        if (header.tok !== currentDocToken) return;
        const wire = JSON.stringify({
          t: "scroll",
          e: epoch,
          node: header.node,
          left: header.left,
          top: header.top,
        });
        for (const sub of subscribers.values()) {
          if (!sub.wantDom || sub.state !== "following") continue;
          if (header.origin !== null && header.origin === sub.clientId) continue;
          offerText(sub, wire);
        }
        return;
      }

      case "focus": {
        if (header.tok !== currentDocToken) return;
        const wire = JSON.stringify({
          t: "focus",
          e: epoch,
          node: header.node,
          kind: header.kind,
        });
        for (const sub of subscribers.values()) {
          offerText(sub, wire);
        }
      }
    }
  };

  const ensureArmed = async (): Promise<void> => {
    if (disposed || page.isClosed()) return;
    if (cdp) return;
    if (armPromise) return armPromise;
    armPromise = (async () => {
      let session: CDPSession | null = null;
      let addedScriptId: string | null = null;
      let committed = false;

      const rollback = async () => {
        const targetSession = session;
        const targetScriptId = addedScriptId;
        session = null;
        addedScriptId = null;
        if (committed) {
          if (cdp === targetSession) {
            await teardownCdp();
          }
          return;
        }
        isolatedContextId = null;
        mainFrameId = null;
        if (!targetSession) return;
        if (targetScriptId) {
          await targetSession
            .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: targetScriptId })
            .catch(() => undefined);
        }
        await targetSession.detach().catch(() => undefined);
      };

      try {
        session = await page.context().newCDPSession(page);
        if (disposed || page.isClosed()) {
          await rollback();
          return;
        }

        session.on("Runtime.executionContextCreated", (ev) => {
          const ctx = ev.context;
          const aux = ctx.auxData as { isDefault?: boolean; frameId?: string } | undefined;
          if (
            ctx.name === COLLECTOR_WORLD_NAME &&
            aux?.isDefault === false &&
            (mainFrameId === null || aux.frameId === mainFrameId)
          ) {
            isolatedContextId = ctx.id;
          }
        });
        session.on("Runtime.executionContextDestroyed", (ev) => {
          if (ev.executionContextId === isolatedContextId) {
            isolatedContextId = null;
          }
        });
        session.on("Runtime.executionContextsCleared", () => {
          isolatedContextId = null;
        });
        session.on("Runtime.bindingCalled", handleCollectorBinding);

        await session.send("Runtime.enable");
        await session.send("Page.enable");
        await session.send("Runtime.addBinding", {
          name: COLLECTOR_BINDING_NAME,
          executionContextName: COLLECTOR_WORLD_NAME,
        });

        const added = await session.send("Page.addScriptToEvaluateOnNewDocument", {
          source: INJECTION_SCRIPT,
          worldName: COLLECTOR_WORLD_NAME,
        });
        addedScriptId = added.identifier;
        if (disposed || page.isClosed()) {
          await rollback();
          return;
        }

        const frameTree = await session.send("Page.getFrameTree");
        mainFrameId = frameTree.frameTree.frame.id;
        const world = await session.send("Page.createIsolatedWorld", {
          frameId: mainFrameId,
          worldName: COLLECTOR_WORLD_NAME,
        });
        isolatedContextId = world.executionContextId;
        if (disposed || page.isClosed()) {
          await rollback();
          return;
        }

        cdp = session;
        scriptIdentifier = addedScriptId;
        committed = true;

        await session.send("Runtime.evaluate", {
          contextId: isolatedContextId,
          expression: INJECTION_SCRIPT,
        });
      } catch {
        // Page may be closing or mid-navigation; roll back partial CDP state so later retries can re-arm.
        await rollback();
      } finally {
        armPromise = null;
      }
    })();
    return armPromise;
  };

  const teardownCdp = async () => {
    const session = cdp;
    cdp = null;
    isolatedContextId = null;
    mainFrameId = null;
    currentDocToken = null;
    lastVerdict = null;
    lastObserving = true;
    const id = scriptIdentifier;
    scriptIdentifier = null;
    if (!session) return;
    if (id) {
      await session
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: id })
        .catch(() => undefined);
    }
    await session.detach().catch(() => undefined);
  };

  const onPageClose = () => {
    if (disposed) return;
    disposed = true;
    if (lingerTimer !== null) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }
    for (const sub of subscribers.values()) {
      Queue.offerUnsafe(sub.queue, { _tag: "gone" });
    }
    subscribers.clear();
    void teardownCdp();
    options.onPageClosed();
  };

  page.on("close", onPageClose);

  const scheduleLingerIfIdle = () => {
    if (disposed || subscribers.size > 0 || lingerTimer !== null) return;
    lingerTimer = setTimeout(() => {
      lingerTimer = null;
      if (disposed || subscribers.size > 0) return;
      void dispose().then(() => options.onIdleCleanup());
    }, idleLingerMs);
  };

  const requestTargetedResync = (sub: MirrorSubscriber, explicitReqId?: string) => {
    const reqId = explicitReqId ?? `r-${sub.id}-${++reqCounter}`;
    sub.state = "syncing";
    sub.pendingReqId = reqId;
    sub.unackedBytes = 0;
    sub.unackedBatches.length = 0;
    requestCollectorSnapshot(reqId);
  };

  const addSubscriber: TabMirrorHandle["addSubscriber"] = (input) => {
    if (lingerTimer !== null) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }

    const queue = input.queue ?? Effect.runSync(Queue.unbounded<MirrorSubscriberOutput>());
    const sub: MirrorSubscriber = {
      id: input.id,
      clientId: input.clientId,
      sessionId: input.sessionId,
      assetKey: input.assetKey,
      queue,
      wantDom: true,
      state: "syncing",
      pendingReqId: null,
      minSeq: 0,
      unackedBytes: 0,
      unackedBatches: [],
    };
    subscribers.set(sub.id, sub);

    offerText(
      sub,
      JSON.stringify({
        t: "hello",
        v: PREVIEW_MIRROR_PROTOCOL_VERSION,
        assetBase: `${PREVIEW_MIRROR_BASE_PATH}/asset/${input.assetKey}/`,
        assetKey: input.assetKey,
      }),
    );

    if (cdp && epoch > 0 && currentDocToken !== null) {
      offerText(sub, JSON.stringify({ t: "doc", e: epoch }));
      if (lastVerdict) {
        offerText(
          sub,
          JSON.stringify({
            t: "verdict",
            e: epoch,
            mode: lastVerdict.mode,
            ...(lastVerdict.reason ? { reason: lastVerdict.reason } : {}),
            ...(lastVerdict.nav ? { nav: true } : {}),
          }),
        );
      }
      syncObservingState();
      requestTargetedResync(sub, `join-${sub.id}`);
    } else {
      lastObserving = true;
      void ensureArmed();
    }

    const receive = (message: MirrorClientMessage) =>
      Effect.sync(() => {
        if (disposed || !subscribers.has(sub.id)) return;
        switch (message.t) {
          case "ack": {
            if (message.e !== epoch) return;
            while (sub.unackedBatches.length > 0 && sub.unackedBatches[0]!.seq <= message.s) {
              const removed = sub.unackedBatches.shift()!;
              sub.unackedBytes = Math.max(0, sub.unackedBytes - removed.bytes);
            }
            if (sub.state === "lagging" && sub.wantDom && sub.unackedBatches.length === 0) {
              requestTargetedResync(sub);
            }
            return;
          }
          case "want": {
            const wasWant = sub.wantDom;
            sub.wantDom = message.dom;
            if (!message.dom) {
              sub.state = "holding";
              sub.pendingReqId = null;
              sub.unackedBytes = 0;
              sub.unackedBatches.length = 0;
            } else if (!wasWant) {
              syncObservingState();
              if (cdp && epoch > 0) {
                requestTargetedResync(sub);
              }
            }
            syncObservingState();
            return;
          }
          case "resync": {
            if (!sub.wantDom) return;
            if (cdp && isolatedContextId !== null) {
              requestTargetedResync(sub, message.reqId);
            } else {
              void ensureArmed();
            }
          }
        }
      });

    const detach = () => {
      if (!subscribers.delete(sub.id)) return;
      syncObservingState();
      scheduleLingerIfIdle();
    };

    return { output: queue, receive, detach };
  };

  const watching = () => [...subscribers.values()].some((sub) => sub.wantDom);

  const pushPointer: TabMirrorHandle["pushPointer"] = (pointer) => {
    if (disposed || subscribers.size === 0) return;
    const wire = JSON.stringify({ t: "pointer", ...pointer });
    for (const sub of subscribers.values()) {
      offerText(sub, wire);
    }
  };

  const resolvePoint: TabMirrorHandle["resolvePoint"] = async (
    nodeId,
    rectIndex,
    fx,
    fy,
    scrollIfOffscreen,
  ) =>
    evaluateInCollector<CollectorResolvePointResult | null>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.resolvePoint(${JSON.stringify(nodeId)}, ${JSON.stringify(rectIndex)}, ${JSON.stringify(fx)}, ${JSON.stringify(fy)}, ${scrollIfOffscreen ? "true" : "false"}) ?? null`,
    );

  const setScroll: TabMirrorHandle["setScroll"] = async (nodeId, left, top, viewerId) =>
    (await evaluateInCollector<boolean>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.setScroll(${JSON.stringify(nodeId)}, ${JSON.stringify(left)}, ${JSON.stringify(top)}, ${viewerId ? JSON.stringify(viewerId) : "undefined"}) ?? false`,
    )) ?? false;

  const syncValue: TabMirrorHandle["syncValue"] = async (nodeId, payload) =>
    (await evaluateInCollector<boolean>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.syncValue(${JSON.stringify(nodeId)}, ${JSON.stringify(payload)}) ?? false`,
    )) ?? false;

  const focusNode: TabMirrorHandle["focusNode"] = async (nodeId) =>
    (await evaluateInCollector<boolean>(
      `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.focusNode(${JSON.stringify(nodeId)}) ?? false`,
    )) ?? false;

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    if (lingerTimer !== null) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }
    page.off("close", onPageClose);
    if (cdp && isolatedContextId !== null) {
      await evaluateInCollector<void>(
        `globalThis[${JSON.stringify(COLLECTOR_GLOBAL_API)}]?.dispose()`,
      ).catch(() => undefined);
    }
    subscribers.clear();
    await teardownCdp();
  };

  return {
    addSubscriber,
    watching,
    pushPointer,
    resolvePoint,
    setScroll,
    syncValue,
    focusNode,
    dispose,
  };
}
