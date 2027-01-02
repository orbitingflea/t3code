import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  LiveVoiceSessionController,
  type LiveVoiceFrame,
  type LiveVoiceSessionDeps,
  type LiveVoiceTarget,
} from "./liveVoiceSession.ts";

const FRAME_SAMPLES = 512;

function makeTarget(threadId: string, environmentId = "env-1"): LiveVoiceTarget {
  return {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
    ownerKey: `${environmentId}:${threadId}`,
    label: threadId,
  };
}

function createHarness(overrides?: Partial<LiveVoiceSessionDeps<LiveVoiceTarget>>) {
  let onFrames: ((frames: ReadonlyArray<LiveVoiceFrame>) => void) | null = null;
  let seq = 0;
  const sent: Array<Parameters<LiveVoiceSessionDeps<LiveVoiceTarget>["dispatchVoiceTurn"]>[0]> = [];

  const deps: LiveVoiceSessionDeps<LiveVoiceTarget> = {
    randomUUID: () => `id-${++seq}`,
    prepareEndpoint: async () => ({ earlyChunkSupported: true }),
    fetchVadModel: async () => new Uint8Array([1, 2, 3]),
    detectTurnEndpoint: async () => ({ complete: true }),
    createVadClient: async (options) => {
      onFrames = options.onFrames;
      return {
        feedPcm: () => {},
        flush: async () => {},
        reset: () => {},
        dispose: () => {},
      };
    },
    startCapture: async () => ({
      start: () => {},
      pause: () => {},
      stop: async () => {},
      dispose: () => {},
    }),
    claimMicrophone: () => () => {},
    notifyError: () => {},
    dispatchVoiceTurn: async (input) => {
      sent.push(input);
    },
    attachUtteranceToDraft: () => {},
    ...overrides,
  };

  const controller = new LiveVoiceSessionController(deps);
  const emitFrames = (count: number, probability: number) => {
    const frames = Array.from({ length: count }, () => ({
      pcm: new Float32Array(FRAME_SAMPLES),
      speechProbability: probability,
    }));
    onFrames?.(frames);
  };

  return { controller, sent, emitFrames };
}

describe("LiveVoiceSessionController on-screen boundaries", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("omits silence-captured selections and screen views from an empty final chunk", async () => {
    vi.useFakeTimers();
    let clockMs = 10_000;
    vi.setSystemTime(clockMs);
    const advance = (ms: number) => {
      clockMs += ms;
      vi.advanceTimersByTime(ms);
    };
    const source = {};
    let recordSelection: ((source: object, text: string, atMs: number) => void) | null = null;
    let visibleText = "during speech";

    const h = createHarness({
      observeSelection: (record) => {
        recordSelection = record;
        return { flush: () => {}, stop: () => {} };
      },
      readScreen: () => ({
        shows: "latest",
        visibleText,
      }),
    });

    await h.controller.start(makeTarget("thread-1"));
    recordSelection!(source, "spoken selection", clockMs);

    for (let i = 0; i < 400; i += 1) {
      advance(32);
      h.emitFrames(1, 0.9);
    }
    for (let i = 0; i < 8; i += 1) {
      advance(32);
      h.emitFrames(1, 0.05);
    }
    advance(32);
    h.emitFrames(1, 0.9);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.chunkRole).toBe("preliminary");

    advance(200);
    recordSelection!(source, "silence selection", clockMs);
    visibleText = "during silence";
    for (let i = 0; i < 20; i += 1) {
      advance(32);
      h.emitFrames(1, 0.05);
    }

    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.sent[1]!.chunkRole).toBe("final");
    expect(h.sent[1]!.wav).toBeNull();
    expect(h.sent[1]!.selections).toEqual([]);
    expect(h.sent[1]!.screen).toEqual([]);

    for (let i = 0; i < 20; i += 1) {
      advance(32);
      h.emitFrames(1, 0.9);
    }
    for (let i = 0; i < 20; i += 1) {
      advance(32);
      h.emitFrames(1, 0.05);
    }
    await vi.waitFor(() => expect(h.sent).toHaveLength(3));
    expect(h.sent[2]!.selections.map(({ text }) => text)).toContain("silence selection");

    await h.controller.hangUp();
  });

  it("drops a selection cleared during an environment switch when speech starts immediately", async () => {
    vi.useFakeTimers();
    let clockMs = 10_000;
    vi.setSystemTime(clockMs);
    const advance = (ms: number) => {
      clockMs += ms;
      vi.advanceTimersByTime(ms);
    };
    const source = {};
    let recordSelection: ((source: object, text: string, atMs: number) => void) | null = null;

    const h = createHarness({
      observeSelection: (record) => {
        recordSelection = record;
        return {
          flush: () => {},
          setTarget: () => {
            advance(1);
            recordSelection?.(source, "", clockMs);
          },
          stop: () => {},
        };
      },
    });

    await h.controller.start(makeTarget("thread-a", "env-1"));
    recordSelection!(source, "env-1 secret", clockMs);
    advance(1_000);

    await h.controller.retarget(makeTarget("thread-b", "env-2"));
    for (let i = 0; i < 5; i += 1) {
      advance(32);
      h.emitFrames(1, 0.05);
    }
    for (let i = 0; i < 20; i += 1) {
      advance(32);
      h.emitFrames(1, 0.9);
    }
    for (let i = 0; i < 20; i += 1) {
      advance(32);
      h.emitFrames(1, 0.05);
    }

    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.target.environmentId).toBe(EnvironmentId.make("env-2"));
    expect(h.sent[0]!.selections).toEqual([]);

    await h.controller.hangUp();
  });
});
