import type { MirrorSnapshotMeta } from "@t3tools/contracts/fork/previewDomMirror";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMirrorClient } from "./mirrorClient";
import {
  computeEffectiveMode,
  INITIAL_RENDER_MODE_STATE,
  reduceRenderMode,
  shouldPauseStream,
  shouldShowMirrorLayer,
  type RenderModeAction,
  type RenderModeState,
} from "./renderMode";

function applyAll(
  initial: RenderModeState,
  actions: ReadonlyArray<RenderModeAction>,
): RenderModeState {
  return actions.reduce(reduceRenderMode, initial);
}

describe("renderMode state machine", () => {
  it("starts in stream, upgrades to dom on snapshot+verdict, and hands off flash-free back to stream", () => {
    let state = applyAll(INITIAL_RENDER_MODE_STATE, [
      { type: "syncConfig", requested: "auto", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
    ]);
    expect(computeEffectiveMode(state)).toBe("stream");
    expect(shouldShowMirrorLayer(state)).toBe(false);
    expect(shouldPauseStream(state)).toBe(false);

    state = applyAll(state, [
      { type: "snapshotReady", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "dom" },
    ]);
    expect(computeEffectiveMode(state)).toBe("dom");
    expect(shouldShowMirrorLayer(state)).toBe(true);
    expect(shouldPauseStream(state)).toBe(true);

    // Switching to stream verdict resumes stream immediately while holding mirror visible until first pixel frame
    state = reduceRenderMode(state, {
      type: "verdict",
      epoch: 1,
      mode: "stream",
      reason: "video",
    });
    expect(computeEffectiveMode(state)).toBe("stream");
    expect(shouldPauseStream(state)).toBe(false);
    expect(shouldShowMirrorLayer(state)).toBe(true);

    state = reduceRenderMode(state, { type: "streamFramePainted" });
    expect(shouldShowMirrorLayer(state)).toBe(false);
  });

  it("holds previous mirror paint across document navigation until snapshot arrives or hold expires", () => {
    let state = applyAll(INITIAL_RENDER_MODE_STATE, [
      { type: "syncConfig", requested: "auto", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
      { type: "snapshotReady", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "dom" },
    ]);

    state = reduceRenderMode(state, { type: "doc", epoch: 2 });
    expect(state.holding).toBe(true);
    expect(computeEffectiveMode(state)).toBe("dom");

    state = reduceRenderMode(state, { type: "holdExpired" });
    expect(computeEffectiveMode(state)).toBe("stream");
    expect(shouldPauseStream(state)).toBe(false);
    expect(shouldShowMirrorLayer(state)).toBe(true);

    state = applyAll(state, [
      { type: "snapshotReady", epoch: 2 },
      { type: "verdict", epoch: 2, mode: "dom" },
    ]);
    expect(computeEffectiveMode(state)).toBe("dom");
    expect(shouldPauseStream(state)).toBe(true);
  });

  it("overrides soft verdicts in explicit dom mode but falls back on hard failures", () => {
    let state = applyAll(INITIAL_RENDER_MODE_STATE, [
      { type: "syncConfig", requested: "dom", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
      { type: "snapshotReady", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "stream", reason: "canvas" },
    ]);
    expect(computeEffectiveMode(state)).toBe("dom");

    state = reduceRenderMode(state, {
      type: "verdict",
      epoch: 1,
      mode: "stream",
      reason: "too-large",
    });
    expect(computeEffectiveMode(state)).toBe("stream");
  });

  it("recovers from soft placeholder click and rich-editor focus on same-document navigation or blur", () => {
    let state = applyAll(INITIAL_RENDER_MODE_STATE, [
      { type: "syncConfig", requested: "auto", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
      { type: "snapshotReady", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "dom" },
      { type: "broken", reason: "placeholder-click", hard: false },
    ]);
    expect(computeEffectiveMode(state)).toBe("stream");

    state = reduceRenderMode(state, {
      type: "verdict",
      epoch: 1,
      mode: "dom",
      nav: true,
    });
    expect(computeEffectiveMode(state)).toBe("dom");

    // Rich editor focus -> stream; focus out -> dom
    state = reduceRenderMode(state, {
      type: "verdict",
      epoch: 1,
      mode: "stream",
      reason: "rich-editor",
    });
    expect(computeEffectiveMode(state)).toBe("stream");

    state = reduceRenderMode(state, { type: "verdict", epoch: 1, mode: "dom" });
    expect(computeEffectiveMode(state)).toBe("dom");
  });

  it("re-enters dom cleanly after stream -> auto reconnect at the same epoch", () => {
    let state = applyAll(INITIAL_RENDER_MODE_STATE, [
      { type: "syncConfig", requested: "auto", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
      { type: "snapshotReady", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "dom" },
    ]);
    expect(computeEffectiveMode(state)).toBe("dom");

    // User switches to Video stream -> socket closes and clears per-connection epoch
    state = applyAll(state, [
      { type: "syncConfig", requested: "stream", eligible: true },
      { type: "socketClose" },
    ]);
    expect(computeEffectiveMode(state)).toBe("stream");

    // User switches back to Auto -> reconnect receives doc epoch 1 again
    state = applyAll(state, [
      { type: "syncConfig", requested: "auto", eligible: true },
      { type: "socketOpen" },
      { type: "doc", epoch: 1 },
      { type: "verdict", epoch: 1, mode: "dom" },
      { type: "snapshotReady", epoch: 1 },
    ]);
    expect(computeEffectiveMode(state)).toBe("dom");
  });
});

class FakeMirrorWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: Array<FakeMirrorWebSocket> = [];

  readonly url: string;
  readyState = FakeMirrorWebSocket.CONNECTING;
  readonly sent: Array<string> = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeMirrorWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.readyState === FakeMirrorWebSocket.CLOSED) return;
    this.readyState = FakeMirrorWebSocket.CLOSED;
    this.emit("close", { code });
  }

  open(): void {
    this.readyState = FakeMirrorWebSocket.OPEN;
    this.emit("open", {});
  }

  receive(msg: unknown): void {
    this.emit("message", { data: JSON.stringify(msg) });
  }

  drop(code = 1006): void {
    this.readyState = FakeMirrorWebSocket.CLOSED;
    this.emit("close", { code });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const SAMPLE_META: MirrorSnapshotMeta = {
  url: "https://site.example.test/demo",
  baseURI: "https://site.example.test/demo",
  title: "Demo",
  rootId: 1,
  rootAttrs: {},
  adoptedCss: [],
  scroll: [0, 0],
  viewport: { width: 800, height: 600 },
};

describe("createMirrorClient reconnect recovery", () => {
  afterEach(() => {
    FakeMirrorWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("resets epoch and sequence state on transient close so reconnect recovers at same or lower epoch", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeMirrorWebSocket);

    let modeState = reduceRenderMode(INITIAL_RENDER_MODE_STATE, {
      type: "syncConfig",
      requested: "auto",
      eligible: true,
    });
    const docs: number[] = [];
    const appliedOps: Array<{ epoch: number; seq: number }> = [];

    const client = createMirrorClient(
      {
        access: {
          httpBase: "https://env.example.test/api/preview-mirror",
          wsBase: "wss://env.example.test/api/preview-mirror",
          query: {},
          credentials: false,
        },
        threadId: "thread-1",
        tabId: "tab-1",
        clientId: "client-1",
        wantDom: true,
      },
      {
        onOpen: () => {
          modeState = reduceRenderMode(modeState, { type: "socketOpen" });
        },
        onClose: () => {
          modeState = reduceRenderMode(modeState, { type: "socketClose" });
        },
        onHello: () => undefined,
        onDoc: (epoch) => {
          docs.push(epoch);
          modeState = reduceRenderMode(modeState, { type: "doc", epoch });
        },
        onVerdict: (verdict) => {
          modeState = reduceRenderMode(modeState, {
            type: "verdict",
            epoch: verdict.epoch,
            mode: verdict.mode,
            ...(verdict.reason ? { reason: verdict.reason } : {}),
            ...(verdict.nav ? { nav: true } : {}),
          });
        },
        onSnapshot: ({ epoch }) => {
          modeState = reduceRenderMode(modeState, { type: "snapshotReady", epoch });
          return true;
        },
        onOps: ({ epoch, seq }) => {
          appliedOps.push({ epoch, seq });
          return true;
        },
        onScroll: () => undefined,
        onPointer: () => undefined,
        onResyncStorm: () => undefined,
        onUnsupported: () => undefined,
        onGone: () => undefined,
        onUnauthorized: () => undefined,
      },
    );

    try {
      expect(FakeMirrorWebSocket.instances).toHaveLength(1);
      const ws1 = FakeMirrorWebSocket.instances[0]!;
      ws1.open();
      ws1.receive({ t: "hello", v: 1, assetBase: "/asset/k1/", assetKey: "k1" });
      ws1.receive({ t: "doc", e: 2 });
      ws1.receive({ t: "verdict", e: 2, mode: "dom" });
      ws1.receive({ t: "snap", e: 2, asOf: 0, part: 0, last: true, meta: SAMPLE_META, add: [] });
      ws1.receive({ t: "ops", e: 2, s: 1, d: { text: [[2, "v1"]] } });

      expect(computeEffectiveMode(modeState)).toBe("dom");
      expect(docs).toEqual([2]);
      expect(appliedOps).toEqual([{ epoch: 2, seq: 1 }]);

      // Transient network drop after socket was open
      ws1.drop(1006);
      expect(computeEffectiveMode(modeState)).toBe("stream");

      vi.advanceTimersByTime(500);
      expect(FakeMirrorWebSocket.instances).toHaveLength(2);
      const ws2 = FakeMirrorWebSocket.instances[1]!;
      ws2.open();
      ws2.receive({ t: "hello", v: 1, assetBase: "/asset/k2/", assetKey: "k2" });
      // Server replays the same epoch (2) with a targeted join snapshot
      ws2.receive({ t: "doc", e: 2 });
      ws2.receive({ t: "verdict", e: 2, mode: "dom" });
      ws2.receive({
        t: "snap",
        e: 2,
        asOf: 3,
        part: 0,
        last: true,
        reqId: "join-sub-2",
        meta: SAMPLE_META,
        add: [],
      });
      ws2.receive({ t: "ops", e: 2, s: 4, d: { text: [[2, "v2"]] } });

      expect(computeEffectiveMode(modeState)).toBe("dom");
      expect(docs).toEqual([2, 2]);
      expect(appliedOps).toEqual([
        { epoch: 2, seq: 1 },
        { epoch: 2, seq: 4 },
      ]);
      expect(ws2.sent.map((raw) => JSON.parse(raw))).toContainEqual({ t: "ack", e: 2, s: 3 });

      // Second drop followed by server restart / idle-linger reset back to epoch 1
      ws2.drop(1001);
      expect(computeEffectiveMode(modeState)).toBe("stream");

      vi.advanceTimersByTime(500);
      expect(FakeMirrorWebSocket.instances).toHaveLength(3);
      const ws3 = FakeMirrorWebSocket.instances[2]!;
      ws3.open();
      ws3.receive({ t: "hello", v: 1, assetBase: "/asset/k3/", assetKey: "k3" });
      ws3.receive({ t: "doc", e: 1 });
      ws3.receive({ t: "verdict", e: 1, mode: "dom" });
      ws3.receive({ t: "snap", e: 1, asOf: 0, part: 0, last: true, meta: SAMPLE_META, add: [] });
      ws3.receive({ t: "ops", e: 1, s: 1, d: { text: [[2, "v3"]] } });

      expect(computeEffectiveMode(modeState)).toBe("dom");
      expect(docs).toEqual([2, 2, 1]);
      expect(appliedOps).toEqual([
        { epoch: 2, seq: 1 },
        { epoch: 2, seq: 4 },
        { epoch: 1, seq: 1 },
      ]);
    } finally {
      client.stop();
    }
  });
});
