import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { claimVoiceMicrophone, type VoiceMicrophoneOwner } from "../../speech/voiceInputSession";
import { readBoundThreadSelectedText } from "./liveVoiceDelivery";
import {
  LiveVoiceSessionController,
  liveVoiceSession,
  type LiveVoiceSessionDeps,
  type LiveVoiceTarget,
} from "./liveVoiceSession";
import type { SileroVadFrame } from "./sileroVadClient";

const FRAME_SAMPLES = 512;

function frame(probability: number, value = 0.25): SileroVadFrame {
  const pcm = new Float32Array(FRAME_SAMPLES);
  pcm.fill(value);
  return { pcm, speechProbability: probability };
}

function makeTarget(id = "thread-1"): LiveVoiceTarget {
  const environmentId = EnvironmentId.make("env-1");
  const threadId = ThreadId.make(id);
  return {
    environmentId,
    threadId,
    ownerKey: `${environmentId}:${threadId}`,
    label: `Thread ${id}`,
    draftTarget: { environmentId, threadId },
    open: () => {},
    readSendOptions: () => null,
  };
}

function createHarness(overrides?: Partial<LiveVoiceSessionDeps>) {
  let emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null = null;
  let emitLevel: ((level: number) => void) | null = null;
  let emitCaptureError: ((message: string) => void) | null = null;
  let captureStarts = 0;
  let capturePauses = 0;
  let captureStops = 0;
  let vadFlushes = 0;

  const sent: Array<{
    target: LiveVoiceTarget;
    wav: Uint8Array;
    selectedText: string | undefined;
  }> = [];
  const drafted: Array<{ target: LiveVoiceTarget; wav: Uint8Array }> = [];
  const detectResults: Array<{ complete: boolean } | Error> = [];

  const controller = new LiveVoiceSessionController({
    prepareEndpoint: async () => {},
    fetchVadModel: async () => Uint8Array.from([1, 2, 3]),
    detectTurnEndpoint: async () => {
      const next = detectResults.shift() ?? { complete: true };
      if (next instanceof Error) throw next;
      return next;
    },
    createVadClient: async (options) => {
      emitFrames = options.onFrames;
      return {
        feedPcm: () => {},
        flush: async () => {
          vadFlushes += 1;
        },
        reset: () => {},
        dispose: () => {},
      };
    },
    startCapture: async (options) => {
      emitLevel = options.onLevel;
      emitCaptureError = (message) => options.onError({ message, code: "microphone-disconnected" });
      captureStarts += 1;
      return {
        start: () => {
          captureStarts += 1;
        },
        pause: () => {
          capturePauses += 1;
        },
        stop: async () => {
          captureStops += 1;
        },
        dispose: () => {},
      };
    },
    dispatchVoiceTurn: async (input) => {
      sent.push(input);
    },
    attachUtteranceToDraft: (target, wav) => {
      drafted.push({ target, wav });
    },
    readSelectedText: () => undefined,
    claimMicrophone: claimVoiceMicrophone,
    notifyError: () => {},
    ...overrides,
  });

  const emitSpeech = (frameCount: number, probability = 0.9) => {
    emitFrames?.(Array.from({ length: frameCount }, () => frame(probability)));
  };

  return {
    controller,
    sent,
    drafted,
    detectResults,
    emitSpeech,
    emitLevel: (v: number) => emitLevel?.(v),
    emitCaptureError: (message: string) => emitCaptureError?.(message),
    captureStarts: () => captureStarts,
    capturePauses: () => capturePauses,
    captureStops: () => captureStops,
    vadFlushes: () => vadFlushes,
  };
}

describe("LiveVoiceSessionController", () => {
  it("completes a turn on Smart Turn completion, attaches optional selected text, and handles Esc to draft", async () => {
    let selected: string | undefined = "  selected code line  ";
    const h = createHarness({ readSelectedText: () => selected });
    const target = makeTarget("thread-a");

    await h.controller.start(target);
    expect(h.controller.getSnapshot().phase).toBe("listening");

    h.detectResults.push({ complete: true });
    h.emitSpeech(20, 0.9);
    expect(h.controller.getSnapshot().phase).toBe("speaking");
    expect(h.controller.getSnapshot().hasBufferedSpeech).toBe(true);

    h.emitSpeech(20, 0.05);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.target.threadId).toBe(target.threadId);
    expect(h.sent[0]!.selectedText).toBe("  selected code line  ");
    expect(h.sent[0]!.wav.byteLength).toBeGreaterThan(44);

    selected = undefined;
    h.emitSpeech(20, 0.9);
    expect(h.controller.cancelUtteranceToDraft()).toBe(true);
    expect(h.drafted).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.controller.getSnapshot().phase).toBe("listening");
    expect(h.controller.cancelUtteranceToDraft()).toBe(false);

    // Esc while speaking before reaching minSpeechMs still cancels active speech and resets capture/VAD so nothing auto-sends.
    h.emitSpeech(5, 0.9);
    expect(h.controller.getSnapshot().phase).toBe("speaking");
    expect(h.controller.getSnapshot().hasBufferedSpeech).toBe(false);
    expect(h.controller.cancelUtteranceToDraft()).toBe(true);
    expect(h.drafted).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.controller.getSnapshot().phase).toBe("listening");
    expect(h.controller.cancelUtteranceToDraft()).toBe(false);

    await h.controller.hangUp();
    expect(h.controller.getSnapshot().phase).toBe("idle");
  });

  it("flushes buffered speech on mute, hangUp, thread switch, and microphone handoff", async () => {
    const h = createHarness();
    const targetA = makeTarget("thread-a");
    const targetB = makeTarget("thread-b");

    // Existing microphone owner is stopped cleanly before live voice starts.
    let priorStopped = 0;
    const priorOwner: VoiceMicrophoneOwner = {
      stop: () => {
        priorStopped += 1;
      },
    };
    const priorRelease = claimVoiceMicrophone(priorOwner);
    expect(typeof priorRelease).toBe("function");

    await h.controller.start(targetA);
    expect(priorStopped).toBe(1);
    h.emitLevel(0.8);
    expect(h.controller.getLevelHistory().at(-1)).toBeCloseTo(0.8, 5);

    // Muting pauses capture and sends buffered speech instead of discarding it.
    h.emitSpeech(20, 0.9);
    h.controller.toggleMute();
    expect(h.controller.getSnapshot().phase).toBe("muted");
    expect(h.capturePauses()).toBe(1);
    expect(h.controller.getLevelHistory().at(-1)).toBe(0);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.target.threadId).toBe(targetA.threadId);

    // Unmute restarts capture, speak again, then switch to thread B -> flushes thread A first.
    h.controller.toggleMute();
    expect(h.captureStarts()).toBe(2);
    h.emitSpeech(20, 0.9);
    await h.controller.start(targetB);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(2);
    });
    expect(h.sent[1]!.target.threadId).toBe(targetA.threadId);
    expect(h.controller.getSnapshot().target?.threadId).toBe(targetB.threadId);

    // Another microphone claimant (e.g. push-to-talk) hangs up live voice and flushes thread B.
    h.emitSpeech(20, 0.9);
    const nextRelease = await claimVoiceMicrophone({ stop: () => {} });
    expect(nextRelease).not.toBeNull();
    nextRelease?.();
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(3);
    });
    expect(h.sent[2]!.target.threadId).toBe(targetB.threadId);
    expect(h.controller.getSnapshot().phase).toBe("idle");
    expect(h.captureStops()).toBe(2);
    expect(h.vadFlushes()).toBe(3);
  });

  it("drains final audio on hangUp, keeps speech when draft attach fails, and isolates claim tokens", async () => {
    let failDraft = true;
    const h = createHarness({
      attachUtteranceToDraft: (target, wav) => {
        if (failDraft) throw new Error("Draft attachment limit reached.");
        h.drafted.push({ target, wav });
      },
      createVadClient: async (options) => {
        const queued: Float32Array[] = [];
        return {
          feedPcm: (pcm) => {
            queued.push(pcm);
          },
          flush: async () => {
            const frames = queued.splice(0).map((pcm) => ({ pcm, speechProbability: 0.9 }));
            if (frames.length > 0) options.onFrames(frames);
          },
          reset: () => {
            queued.length = 0;
          },
          dispose: () => {},
        };
      },
      startCapture: async (options) => ({
        start: () => {},
        pause: () => {},
        stop: async () => {
          for (let i = 0; i < 20; i += 1) {
            options.onPcm(new Float32Array(FRAME_SAMPLES).fill(0.2));
          }
        },
        dispose: () => {},
      }),
    });

    await h.controller.start(makeTarget("thread-drain"));
    await h.controller.hangUp();
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });

    // If Esc draft attachment fails, cancel the utterance anyway so speech can never auto-send.
    const h2 = createHarness({
      attachUtteranceToDraft: (target, wav) => {
        if (failDraft) throw new Error("Draft attachment limit reached.");
        h2.drafted.push({ target, wav });
      },
    });
    await h2.controller.start(makeTarget("thread-draft-fail"));
    h2.emitSpeech(20, 0.9);
    expect(h2.controller.cancelUtteranceToDraft()).toBe(true);
    expect(h2.controller.getSnapshot().hasBufferedSpeech).toBe(false);
    expect(h2.controller.getSnapshot().error).toContain("Draft attachment limit reached.");
    expect(h2.sent).toHaveLength(0);
    failDraft = false;
    h2.emitSpeech(20, 0.9);
    expect(h2.controller.cancelUtteranceToDraft()).toBe(true);
    expect(h2.drafted).toHaveLength(1);
    await h2.controller.hangUp();

    // A stale release from an earlier claim on the same owner must not clear a newer claim.
    let stopped = 0;
    const owner: VoiceMicrophoneOwner = {
      stop: () => {
        stopped += 1;
      },
    };
    const staleRelease = claimVoiceMicrophone(owner);
    const activeRelease = claimVoiceMicrophone(owner);
    expect(typeof staleRelease).toBe("function");
    expect(typeof activeRelease).toBe("function");
    if (typeof staleRelease === "function") staleRelease();
    const takeoverRelease = await claimVoiceMicrophone({ stop: () => {} });
    expect(stopped).toBe(1);
    takeoverRelease?.();
  });

  it("falls back to draft attachment on send error and preserves singleton exports", async () => {
    const h = createHarness({
      dispatchVoiceTurn: async () => {
        throw new Error("Upload failed");
      },
    });
    const target = makeTarget("thread-err");

    await h.controller.start(target);
    h.emitSpeech(20, 0.9);
    h.controller.toggleMute();

    await vi.waitFor(() => {
      expect(h.drafted).toHaveLength(1);
    });
    expect(h.controller.getSnapshot().error).toContain("Upload failed");
    expect(h.controller.getSnapshot().error).toContain("draft attachment");

    h.emitCaptureError("The microphone disconnected.");
    expect(h.controller.getSnapshot().phase).toBe("error");
    h.controller.dismissError();
    expect(h.controller.getSnapshot().phase).toBe("idle");

    expect(liveVoiceSession.getSnapshot().phase).toBe("idle");
    expect(readBoundThreadSelectedText("not-presented")).toBeUndefined();
  });
});
