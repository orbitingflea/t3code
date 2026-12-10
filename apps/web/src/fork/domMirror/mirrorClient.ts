import {
  type DeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { PreviewStreamPointer } from "@t3tools/client-runtime/preview/server-browser-stream";
import {
  PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE,
  PREVIEW_MIRROR_UNAUTHORIZED_CLOSE_CODE,
  PREVIEW_MIRROR_UNSUPPORTED_CLOSE_CODE,
  type MirrorAddOp,
  type MirrorClientMessage,
  type MirrorOps,
  type MirrorServerMessage,
  type MirrorSnapshotMeta,
  type MirrorVerdictReason,
} from "@t3tools/contracts/fork/previewDomMirror";

const ACK_INTERVAL_MS = 100;
const RESYNC_STORM_WINDOW_MS = 30_000;
const RESYNC_STORM_LIMIT = 3;
const MAX_BACKOFF_MS = 10_000;

export interface MirrorClientTarget {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  readonly clientId: string;
  readonly wantDom: boolean;
}

export interface MirrorClientEvents {
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onHello: (info: { readonly assetBase: string; readonly assetKey: string }) => void;
  readonly onDoc: (epoch: number) => void;
  readonly onVerdict: (verdict: {
    readonly epoch: number;
    readonly mode: "dom" | "stream";
    readonly reason?: MirrorVerdictReason;
    readonly nav?: boolean;
  }) => void;
  readonly onSnapshot: (snapshot: {
    readonly epoch: number;
    readonly asOf: number;
    readonly meta: MirrorSnapshotMeta;
    readonly adds: ReadonlyArray<MirrorAddOp>;
  }) => boolean;
  readonly onOps: (ops: {
    readonly epoch: number;
    readonly seq: number;
    readonly d: MirrorOps;
  }) => boolean;
  readonly onScroll: (scroll: {
    readonly epoch: number;
    readonly node: number;
    readonly left: number;
    readonly top: number;
  }) => void;
  readonly onPointer: (pointer: PreviewStreamPointer) => void;
  readonly onResyncStorm: () => void;
  readonly onUnsupported: () => void;
  readonly onGone: () => void;
  readonly onUnauthorized: () => void;
}

export interface MirrorClient {
  readonly setWantDom: (wantDom: boolean) => void;
  readonly requestResync: (reason: string) => void;
  readonly stop: () => void;
}

interface PendingSnapshotAssembly {
  readonly epoch: number;
  readonly asOf: number;
  readonly reqId: string | undefined;
  readonly meta: MirrorSnapshotMeta;
  readonly adds: Array<MirrorAddOp>;
  nextPart: number;
}

export function createMirrorClient(
  target: MirrorClientTarget,
  events: MirrorClientEvents,
): MirrorClient {
  let wantDom = target.wantDom;
  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;

  let currentEpoch = 0;
  let expectedSeq = 0;
  let hasAppliedSnapshot = false;
  let lastAppliedSeq = 0;
  let lastAckedSeq = 0;
  let pendingReqId: string | null = null;
  let reqSeq = 0;
  let assembly: PendingSnapshotAssembly | null = null;
  const resyncTimestamps: number[] = [];

  const resetConnectionState = () => {
    currentEpoch = 0;
    expectedSeq = 0;
    hasAppliedSnapshot = false;
    lastAppliedSeq = 0;
    lastAckedSeq = 0;
    pendingReqId = null;
    assembly = null;
  };

  const wsUrl = () => {
    const query = new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      clientId: target.clientId,
    });
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };

  const sendMsg = (msg: MirrorClientMessage) => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(msg));
    }
  };

  const flushAck = () => {
    if (ackTimer !== null) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (currentEpoch > 0 && lastAppliedSeq > lastAckedSeq) {
      lastAckedSeq = lastAppliedSeq;
      sendMsg({ t: "ack", e: currentEpoch, s: lastAckedSeq });
    }
  };

  const scheduleAck = () => {
    if (ackTimer !== null) return;
    ackTimer = setTimeout(flushAck, ACK_INTERVAL_MS);
  };

  const requestResync = (reason: string) => {
    if (stopped || !wantDom) return;
    const now = Date.now();
    while (resyncTimestamps.length > 0 && now - resyncTimestamps[0]! > RESYNC_STORM_WINDOW_MS) {
      resyncTimestamps.shift();
    }
    resyncTimestamps.push(now);
    if (resyncTimestamps.length > RESYNC_STORM_LIMIT) {
      events.onResyncStorm();
      return;
    }
    reqSeq += 1;
    const reqId = `c-${target.clientId.slice(0, 8)}-${reqSeq}`;
    pendingReqId = reqId;
    assembly = null;
    hasAppliedSnapshot = false;
    sendMsg({ t: "resync", e: currentEpoch, reason, reqId });
  };

  const handleServerMessage = (raw: string) => {
    let msg: MirrorServerMessage;
    try {
      msg = JSON.parse(raw) as MirrorServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;

    switch (msg.t) {
      case "hello": {
        failures = 0;
        const resolvedAssetBase = `${target.access.httpBase}/asset/${encodeURIComponent(msg.assetKey)}/`;
        events.onHello({ assetBase: resolvedAssetBase, assetKey: msg.assetKey });
        if (!wantDom) {
          sendMsg({ t: "want", dom: false });
        }
        return;
      }

      case "doc": {
        if (msg.e <= currentEpoch) return;
        currentEpoch = msg.e;
        expectedSeq = 0;
        hasAppliedSnapshot = false;
        lastAppliedSeq = 0;
        lastAckedSeq = 0;
        pendingReqId = null;
        assembly = null;
        events.onDoc(msg.e);
        return;
      }

      case "verdict": {
        if (msg.e !== currentEpoch) return;
        events.onVerdict({
          epoch: msg.e,
          mode: msg.mode,
          ...(msg.reason ? { reason: msg.reason } : {}),
          ...(msg.nav ? { nav: true } : {}),
        });
        return;
      }

      case "snap": {
        if (msg.e !== currentEpoch) return;
        if (msg.reqId !== undefined && pendingReqId !== null && msg.reqId !== pendingReqId) {
          return;
        }
        if (msg.part === 0) {
          if (!msg.meta) {
            requestResync("missing-snapshot-meta");
            return;
          }
          assembly = {
            epoch: msg.e,
            asOf: msg.asOf,
            reqId: msg.reqId,
            meta: msg.meta,
            adds: [...msg.add],
            nextPart: 1,
          };
        } else {
          if (!assembly || assembly.epoch !== msg.e || msg.part !== assembly.nextPart) {
            requestResync("snapshot-part-mismatch");
            return;
          }
          for (let i = 0; i < msg.add.length; i += 1) {
            assembly.adds.push(msg.add[i]!);
          }
          assembly.nextPart += 1;
        }
        if (msg.last && assembly) {
          const completed = assembly;
          assembly = null;
          pendingReqId = null;
          const ok = events.onSnapshot({
            epoch: completed.epoch,
            asOf: completed.asOf,
            meta: completed.meta,
            adds: completed.adds,
          });
          if (!ok) {
            requestResync("snapshot-apply-failed");
            return;
          }
          hasAppliedSnapshot = true;
          expectedSeq = completed.asOf + 1;
          lastAppliedSeq = completed.asOf;
          lastAckedSeq = completed.asOf;
          sendMsg({ t: "ack", e: completed.epoch, s: completed.asOf });
        }
        return;
      }

      case "ops": {
        if (msg.e !== currentEpoch) return;
        if (!hasAppliedSnapshot) return;
        if (msg.s < expectedSeq) return;
        if (msg.s !== expectedSeq) {
          requestResync(`seq-gap:${expectedSeq}:${msg.s}`);
          return;
        }
        const ok = events.onOps({ epoch: msg.e, seq: msg.s, d: msg.d });
        if (!ok) {
          requestResync("ops-apply-failed");
          return;
        }
        expectedSeq = msg.s + 1;
        lastAppliedSeq = msg.s;
        scheduleAck();
        return;
      }

      case "scroll": {
        if (msg.e !== currentEpoch || !hasAppliedSnapshot) return;
        events.onScroll({
          epoch: msg.e,
          node: msg.node,
          left: msg.left,
          top: msg.top,
        });
        return;
      }

      case "pointer": {
        events.onPointer({
          phase: msg.phase,
          x: msg.x,
          y: msg.y,
          sequence: msg.sequence,
        });
        return;
      }

      case "focus":
        return;
    }
  };

  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(wsUrl());
    socket = ws;
    let opened = false;

    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      opened = true;
      events.onOpen();
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") return;
      handleServerMessage(event.data);
    });

    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      socket = null;
      resetConnectionState();
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      if (opened) events.onClose();
      if (stopped) return;

      if (event.code === PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE) {
        stopped = true;
        events.onGone();
        return;
      }
      if (event.code === PREVIEW_MIRROR_UNSUPPORTED_CLOSE_CODE) {
        stopped = true;
        events.onUnsupported();
        return;
      }
      if (
        event.code === PREVIEW_MIRROR_UNAUTHORIZED_CLOSE_CODE ||
        event.code === 1008 ||
        (!opened && event.code === 1006)
      ) {
        stopped = true;
        events.onUnauthorized();
        return;
      }

      const delay = Math.min(500 * 2 ** failures, MAX_BACKOFF_MS);
      failures += 1;
      retryTimer = setTimeout(connect, delay);
    });

    ws.addEventListener("error", () => {
      ws.close();
    });
  };

  connect();

  return {
    setWantDom: (nextWant) => {
      if (wantDom === nextWant) return;
      wantDom = nextWant;
      if (!nextWant) {
        assembly = null;
        hasAppliedSnapshot = false;
      }
      sendMsg({ t: "want", dom: nextWant });
    },
    requestResync,
    stop: () => {
      stopped = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      const ws = socket;
      socket = null;
      ws?.close();
    },
  };
}
