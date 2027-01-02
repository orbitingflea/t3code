import {
  LiveVoiceSessionController,
  type LiveVoiceSessionDeps,
} from "@t3tools/client-runtime/fork/live-voice-session";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SpokenCallUtteranceId,
  type SpokenCallInterruptReason,
  type SpokenCallPlaybackOutcome,
} from "@t3tools/contracts/fork/spokenCall";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  DraftId,
  clearComposerDraftsEnvironment,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { claimVoiceMicrophone, type VoiceMicrophoneOwner } from "../voiceMicrophone";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
  threadEnvironment,
} from "../../state/threads";
import { createDefaultLiveVoiceSessionDeps } from "./liveVoiceDelivery";
import { liveVoiceSession, type LiveVoiceTarget } from "./liveVoiceSession";
import { createLiveVoiceTarget } from "./liveVoiceTarget";
import type { SileroVadFrame } from "./sileroVadClient";

const FRAME_SAMPLES = 512;

function frame(probability: number, value = 0.25): SileroVadFrame {
  const pcm = new Float32Array(FRAME_SAMPLES);
  pcm.fill(value);
  return { pcm, speechProbability: probability };
}

function makeTarget(id = "thread-1", env = "env-1"): LiveVoiceTarget {
  const environmentId = EnvironmentId.make(env);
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

function createHarness(overrides?: Partial<LiveVoiceSessionDeps<LiveVoiceTarget>>) {
  let emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null = null;
  let emitLevel: ((level: number) => void) | null = null;
  let emitCaptureError: ((message: string) => void) | null = null;
  let captureStarts = 0;
  let capturePauses = 0;
  let captureStops = 0;
  let vadFlushes = 0;
  let captureMode: LiveVoiceReplyMode | undefined;

  const sent: Array<Parameters<LiveVoiceSessionDeps<LiveVoiceTarget>["dispatchVoiceTurn"]>[0]> = [];
  const drafted: Array<{ target: LiveVoiceTarget; wav: Uint8Array }> = [];
  const detectResults: Array<{ complete: boolean } | Error> = [];

  const controller = new LiveVoiceSessionController<LiveVoiceTarget>({
    ...createDefaultLiveVoiceSessionDeps(),
    prepareEndpoint: async () => ({ earlyChunkSupported: true }),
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
      emitCaptureError = (message) => options.onError({ message });
      captureMode = options.mode;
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
    observeSelection: () => ({ flush: () => {}, stop: () => {} }),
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
    captureMode: () => captureMode,
  };
}

describe("LiveVoiceSessionController", () => {
  it("completes a turn on Smart Turn completion, attaches optional selected text, and handles Esc to draft", async () => {
    const h = createHarness({
      observeSelection: (record) => {
        record({}, "  selected code line  ", 0);
        return { flush: () => {}, stop: () => {} };
      },
    });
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
    expect(h.sent[0]!.selections).toMatchObject([{ text: "selected code line" }]);
    expect(h.sent[0]!.wav?.byteLength).toBeGreaterThan(44);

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
    const releasePrior = await claimVoiceMicrophone({
      stop: () => {
        priorStopped += 1;
        releasePrior?.();
      },
    });
    expect(releasePrior).not.toBeNull();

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

  it("moves live voice to another thread with its open microphone", async () => {
    const h = createHarness();
    const [a, b, c] = [makeTarget("a"), makeTarget("b"), makeTarget("c")];
    const sentTo = () => h.sent.map((turn) => turn.target.threadId);
    const shownThread = () => h.controller.getSnapshot().target?.threadId;

    await h.controller.start(a);
    h.emitSpeech(20, 0.9);
    const moved = h.controller.retarget(b);
    expect(shownThread()).toBe(b.threadId);
    await moved;
    await vi.waitFor(() => expect(sentTo()).toEqual([a.threadId]));

    // Passing through a thread sends nothing there, and coming straight back splits nothing.
    h.emitSpeech(20, 0.9);
    await Promise.all([h.controller.retarget(c), h.controller.retarget(b)]);
    expect(h.sent).toHaveLength(1);
    await Promise.all([h.controller.retarget(a), h.controller.retarget(c)]);
    await vi.waitFor(() => expect(sentTo()).toEqual([a.threadId, b.threadId]));

    h.controller.toggleMute();
    await h.controller.retarget(a);
    expect(h.controller.getSnapshot().phase).toBe("muted");
    expect(shownThread()).toBe(a.threadId);
    expect(h.captureStops()).toBe(0);

    h.controller.toggleMute();
    const ended = h.controller.hangUp();
    expect(h.controller.getSnapshot().hangingUp).toBe(true);
    await ended;
    expect(h.controller.getSnapshot()).toMatchObject({ phase: "idle", hangingUp: false });
  });

  it("moves back to the previous thread once when a followed environment fails to prepare", async () => {
    const state: {
      rejectBroken: ((error: Error) => void) | null;
      failPrimary: boolean;
      finishStartVad: ((bytes: Uint8Array) => void) | null;
    } = {
      rejectBroken: null,
      failPrimary: false,
      finishStartVad: null,
    };
    const h = createHarness({
      prepareEndpoint: async (environmentId) => {
        if (environmentId === EnvironmentId.make("env-broken")) {
          if (state.rejectBroken === null) {
            await new Promise<void>((_, reject) => {
              state.rejectBroken = reject;
            });
          }
          throw new Error("The environment is not connected.");
        }
        if (environmentId === EnvironmentId.make("env-1") && state.failPrimary) {
          throw new Error("Primary environment disconnected.");
        }
        return { earlyChunkSupported: true };
      },
      dispatchVoiceTurn: async (input) => {
        if (input.target.environmentId === EnvironmentId.make("env-broken")) {
          throw new Error("The environment is not connected.");
        }
        h.sent.push(input);
      },
    });

    const a = makeTarget("a", "env-1");
    const broken = makeTarget("broken", "env-broken");

    await h.controller.start(a);
    await h.controller.retarget(broken);
    await vi.waitFor(() => expect(state.rejectBroken).not.toBeNull());

    h.emitSpeech(20, 0.9);
    state.rejectBroken?.(new Error("The environment is not connected."));

    await vi.waitFor(() => {
      expect(h.controller.getSnapshot()).toMatchObject({
        phase: "listening",
        target: a,
        error: null,
      });
      expect(h.drafted).toHaveLength(1);
    });
    expect(h.drafted[0]?.target.threadId).toBe(broken.threadId);
    expect(h.captureStops()).toBe(0);

    state.failPrimary = true;
    await h.controller.retarget(broken);
    await vi.waitFor(() => {
      expect(h.controller.getSnapshot()).toMatchObject({
        phase: "error",
        target: a,
        error: "Primary environment disconnected.",
      });
    });

    const h2 = createHarness({
      prepareEndpoint: async (environmentId) => {
        if (environmentId === EnvironmentId.make("env-broken")) {
          throw new Error("The environment is not connected.");
        }
        return { earlyChunkSupported: true };
      },
      fetchVadModel: () =>
        new Promise<Uint8Array>((resolve) => {
          state.finishStartVad = resolve;
        }),
    });
    const starting = h2.controller.start(a);
    await vi.waitFor(() => expect(h2.controller.getSnapshot().phase).toBe("preparing"));
    await h2.controller.retarget(broken);
    state.finishStartVad?.(Uint8Array.from([1, 2, 3]));
    await starting;
    await vi.waitFor(() => {
      expect(h2.controller.getSnapshot()).toMatchObject({
        phase: "listening",
        target: a,
        error: null,
      });
    });
    await h2.controller.hangUp();

    const revisit: { rejectFirst: ((error: Error) => void) | null } = { rejectFirst: null };
    let revisitCalls = 0;
    const h3 = createHarness({
      prepareEndpoint: async (environmentId) => {
        if (environmentId === EnvironmentId.make("env-revisit")) {
          revisitCalls += 1;
          if (revisitCalls === 1) {
            await new Promise<void>((_, reject) => {
              revisit.rejectFirst = reject;
            });
          }
        }
        return { earlyChunkSupported: true };
      },
    });
    const a2 = makeTarget("a2", "env-1");
    const b1 = makeTarget("b1", "env-revisit");
    const b2 = makeTarget("b2", "env-revisit");
    await h3.controller.start(a);
    await h3.controller.retarget(b1);
    await vi.waitFor(() => expect(revisit.rejectFirst).not.toBeNull());
    await h3.controller.retarget(a2);
    await h3.controller.retarget(b2);
    revisit.rejectFirst?.(new Error("Stale connection reset."));
    await Promise.resolve();
    await Promise.resolve();
    expect(h3.controller.getSnapshot()).toMatchObject({
      phase: "listening",
      target: b2,
      error: null,
    });
    await h3.controller.hangUp();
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
        release?.();
      },
    };
    const staleRelease = await claimVoiceMicrophone(owner);
    staleRelease?.();
    const release = await claimVoiceMicrophone(owner);
    expect(release).not.toBeNull();
    staleRelease?.();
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
  });

  it("shows a stalled send only on its own thread and drafts the recording at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const h = createHarness({
        dispatchVoiceTurn: ({ signal }) => {
          signals.push(signal);
          return new Promise<void>(() => {});
        },
      });
      const phase = () => h.controller.getSnapshot().phase;
      const [a, b] = [makeTarget("stalled"), makeTarget("other")];

      await h.controller.start(a);
      h.emitSpeech(20, 0.9);
      await h.controller.retarget(b);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: "listening", pendingSends: 1 });
      await h.controller.retarget(a);
      expect(phase()).toBe("sending");

      // A recording that waits behind a stalled one still settles within its own 90 seconds.
      await vi.advanceTimersByTimeAsync(10_000);
      h.emitSpeech(20, 0.9);
      h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(0);
      h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(80_000);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      expect(h.drafted).toHaveLength(1);
      expect(phase()).toBe("sending");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signals[1]!.aborted).toBe(true);
      expect(h.drafted.map(({ target }) => target.threadId)).toEqual([a.threadId, a.threadId]);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: "listening", pendingSends: 0 });
      expect(h.controller.getSnapshot().error).toContain("draft attachment");
      await h.controller.hangUp();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispatches preliminary and final chunk roles across long speech and aborts stale pause checks on resumption", async () => {
    const detectSignals: AbortSignal[] = [];
    const resolveDetect: Array<(result: { complete: boolean }) => void> = [];
    const h = createHarness({
      detectTurnEndpoint: (_envId, _wav, signal) => {
        detectSignals.push(signal);
        if (detectSignals.length === 1) {
          return new Promise<{ complete: boolean }>((resolve) => {
            resolveDetect.push(resolve);
          });
        }
        return Promise.resolve({ complete: true });
      },
    });
    const target = makeTarget("thread-early");

    await h.controller.start(target);
    h.emitSpeech(380, 0.9);
    h.emitSpeech(19, 0.05);
    expect(detectSignals).toHaveLength(1);
    expect(detectSignals[0]!.aborted).toBe(false);

    h.emitSpeech(1, 0.9);
    expect(detectSignals[0]!.aborted).toBe(true);
    expect(h.controller.getSnapshot().phase).toBe("speaking");
    resolveDetect[0]?.({ complete: true });

    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.chunkRole).toBe("preliminary");
    expect(h.sent[0]!.utteranceId).toMatch(/^lv_[a-f0-9-]+-1$/);

    h.emitSpeech(1, 0.9);
    h.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(2);
    });
    expect(h.sent[1]!.chunkRole).toBe("final");
    expect(h.sent[1]!.utteranceId).toBe(h.sent[0]!.utteranceId);
    expect(h.sent[0]!.precedingMessageIds).toBeUndefined();
    expect(h.sent[1]!.precedingMessageIds).toEqual([h.sent[0]!.messageId]);
    expect(h.sent[1]!.wav).toBeNull();
    expect(h.controller.getSnapshot().phase).toBe("listening");

    await h.controller.hangUp();
  });

  it("disables early splitting on older servers and drafts remaining chunks when a preliminary upload fails", async () => {
    const legacy = createHarness({
      prepareEndpoint: async () => {},
    });
    await legacy.controller.start(makeTarget("thread-legacy"));
    legacy.emitSpeech(380, 0.9);
    legacy.emitSpeech(8, 0.05);
    legacy.emitSpeech(20, 0.9);
    expect(legacy.sent).toHaveLength(0);
    legacy.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(legacy.sent).toHaveLength(1);
    });
    expect(legacy.sent[0]!.chunkRole).toBeUndefined();
    await legacy.controller.hangUp();

    let failFirst = true;
    const h = createHarness({
      observeSelection: (record) => {
        record({}, "chosen", 0);
        return { flush: () => {}, stop: () => {} };
      },
      dispatchVoiceTurn: async (input) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Preliminary upload failed");
        }
        h.sent.push(input);
      },
    });
    await h.controller.start(makeTarget("thread-fail-early"));
    h.emitSpeech(380, 0.9);
    h.emitSpeech(8, 0.05);
    h.emitSpeech(20, 0.9);
    h.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(h.drafted).toHaveLength(2);
    });
    expect(h.sent).toHaveLength(0);

    h.emitSpeech(20, 0.9);
    h.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.chunkRole).toBeUndefined();
    expect(h.sent[0]!.selections).toEqual([{ atMs: expect.any(Number), text: "chosen" }]);
    await h.controller.hangUp();
  });

  it("tells what the chat showed while the user spoke, and never another machine's view", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
    try {
      let visibleText = "first";
      const h = createHarness({ readScreen: () => ({ shows: "earlier", visibleText }) });
      await h.controller.start(makeTarget("a", "env-1"));
      const hear = (seconds: number, probability: number) => {
        for (let frame = 0; frame < seconds * 31.25; frame += 1) {
          vi.setSystemTime(Date.now() + 32);
          h.emitSpeech(1, probability);
        }
      };
      hear(1.5, 0.9);
      visibleText = "second";
      hear(2, 0.9);
      hear(0.7, 0.05);
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      expect(h.sent[0]!.screen.map(({ from }) => from)).toEqual(["first", "second"]);

      await h.controller.retarget(makeTarget("b", "env-2"));
      visibleText = "on the other machine";
      hear(1, 0.9);
      hear(0.7, 0.05);
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      expect(h.sent[1]!.screen.map(({ from }) => from)).toEqual(["on the other machine"]);
      await h.controller.hangUp();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send a selection that was cleared before moving to another environment", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
    try {
      const source = {};
      const h = createHarness({
        observeSelection: (record) => {
          record(source, "private", 7_500);
          record(source, "", 8_000);
          return { flush: () => {}, stop: () => {} };
        },
      });
      await h.controller.start(makeTarget("a", "env-1"));
      await h.controller.retarget(makeTarget("b", "env-2"));
      h.emitSpeech(20, 0.9);
      h.emitSpeech(20, 0.05);
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      expect(h.sent[0]).toMatchObject({ target: { environmentId: "env-2" }, selections: [] });
      await h.controller.hangUp();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps full selection text in a queued message when an earlier in-flight send fails", async () => {
    const longSelection = "important context ".repeat(20);
    let rejectFirst: ((error: Error) => void) | null = null;
    let calls = 0;
    const h = createHarness({
      observeSelection: (record) => {
        record({}, longSelection, 0);
        return { flush: () => {}, stop: () => {} };
      },
      dispatchVoiceTurn: async (input) => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          });
          return;
        }
        h.sent.push(input);
      },
    });
    await h.controller.start(makeTarget("thread-queued-fail"));
    // Queue first turn (stays pending in dispatchVoiceTurn).
    h.emitSpeech(20, 0.9);
    h.emitSpeech(20, 0.05);
    await vi.waitFor(() => expect(calls).toBe(1));

    // Queue second turn while first send is still pending.
    h.emitSpeech(20, 0.9);
    h.emitSpeech(20, 0.05);
    await vi.waitFor(() => expect(h.controller.getSnapshot().pendingSends).toBe(2));

    // Fail the first send; the already-queued second turn must still send the full selection text.
    rejectFirst!(new Error("network failure"));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.selections).toEqual([
      { atMs: expect.any(Number), text: longSelection.trim() },
    ]);
    await h.controller.hangUp();
  });

  it("waits for queued VAD flush frames before finalizing or resetting when unmuting rapidly (#1367)", async () => {
    const vad: { emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null } = {
      emitFrames: null,
    };
    let vadResets = 0;
    let vadFlushCount = 0;
    const pendingFlushes: Array<() => void> = [];
    const speakingStates: boolean[] = [];

    const h = createHarness({
      connectSpokenCall: () => ({
        setUserSpeaking: (userSpeaking) => {
          speakingStates.push(userSpeaking);
        },
        reportPlayback: () => {},
        dispose: () => {},
      }),
      createVadClient: async (options) => {
        vad.emitFrames = options.onFrames;
        return {
          feedPcm: () => {},
          flush: () => {
            vadFlushCount += 1;
            return new Promise<void>((resolve) => {
              pendingFlushes.push(resolve);
            });
          },
          reset: () => {
            vadResets += 1;
          },
          dispose: () => {},
        };
      },
    });

    await h.controller.start(makeTarget("thread-rapid-unmute"), { mode: "spoken" });
    expect(h.captureStarts()).toBe(1);

    vad.emitFrames?.(Array.from({ length: 10 }, () => frame(0.9)));
    h.controller.toggleMute();
    expect(h.controller.getSnapshot().phase).toBe("muted");
    expect(speakingStates.at(-1)).toBe(true);
    expect(h.controller.cancelUtteranceToDraft()).toBe(false);
    expect(vadFlushCount).toBe(1);

    h.controller.toggleMute();
    expect(h.controller.getSnapshot().phase).toBe("speaking");
    expect(vadResets).toBe(0);
    expect(h.captureStarts()).toBe(1);
    expect(h.sent).toHaveLength(0);

    vad.emitFrames?.(Array.from({ length: 12 }, () => frame(0.9)));
    pendingFlushes.shift()?.();

    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.wav?.byteLength).toBe(44 + 22 * FRAME_SAMPLES * 2);
    expect(vadResets).toBe(1);
    expect(h.captureStarts()).toBe(2);
    expect(h.controller.getSnapshot().phase).toBe("listening");

    // Mute, unmute, mute before the flush settles ends muted.
    vad.emitFrames?.(Array.from({ length: 20 }, () => frame(0.9)));
    h.controller.toggleMute();
    h.controller.toggleMute();
    h.controller.toggleMute();
    for (const settle of pendingFlushes.splice(0)) settle();
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(2);
    });
    expect(h.controller.getSnapshot().phase).toBe("muted");
    expect(h.captureStarts()).toBe(2);

    h.controller.toggleMute();
    expect(h.captureStarts()).toBe(3);

    const hangUpPromise = h.controller.hangUp();
    await vi.waitFor(() => {
      expect(pendingFlushes).toHaveLength(1);
    });
    pendingFlushes.shift()?.();
    await hangUpPromise;
  });

  it("keeps capture paused during a pending mute flush across Escape and playback gate release (#1864)", async () => {
    const vad: { emitFrames: ((frames: ReadonlyArray<SileroVadFrame>) => void) | null } = {
      emitFrames: null,
    };
    const callbacks: {
      playbackState:
        | ((snapshot: {
            readonly status: "idle" | "synthesizing" | "speaking";
            readonly usesSystemVoice: boolean;
          }) => void)
        | null;
    } = { playbackState: null };
    let vadResets = 0;
    let autoResolveFlush = false;
    const pendingFlushes: Array<() => void> = [];

    const h = createHarness({
      connectSpokenCall: () => ({
        setUserSpeaking: () => {},
        reportPlayback: () => {},
        dispose: () => {},
      }),
      createSpokenPlayback: ({ onStateChange }) => {
        callbacks.playbackState = onStateChange;
        return {
          playUtterance: async () => ({ outcome: "completed", spokenSentenceCount: 1 }),
          interrupt: () => 0,
          notifySettingsChanged: () => {},
          dispose: () => {},
        };
      },
      createVadClient: async (options) => {
        vad.emitFrames = options.onFrames;
        return {
          feedPcm: () => {},
          flush: () =>
            autoResolveFlush
              ? Promise.resolve()
              : new Promise<void>((resolve) => {
                  pendingFlushes.push(resolve);
                }),
          reset: () => {
            vadResets += 1;
          },
          dispose: () => {},
        };
      },
    });

    try {
      await h.controller.start(makeTarget("thread-pending-mute-capture"), { mode: "spoken" });
      expect(h.captureStarts()).toBe(1);

      vad.emitFrames?.(Array.from({ length: 20 }, () => frame(0.9)));
      h.controller.toggleMute();
      h.controller.toggleMute();
      expect(h.controller.cancelUtteranceToDraft()).toBe(true);
      expect(h.captureStarts()).toBe(1);
      h.controller.toggleMute();
      const resetsBeforeFinalize1 = vadResets;
      pendingFlushes.shift()?.();
      await vi.waitFor(() => {
        expect(vadResets).toBe(resetsBeforeFinalize1 + 1);
      });
      expect(h.controller.getSnapshot().phase).toBe("muted");
      expect(h.captureStarts()).toBe(1);

      h.controller.toggleMute();
      expect(h.captureStarts()).toBe(2);

      callbacks.playbackState?.({
        status: "speaking",
        usesSystemVoice: true,
      });
      h.controller.toggleMute();
      h.controller.toggleMute();
      const resetsBeforeGateRelease = vadResets;
      vi.useFakeTimers();
      callbacks.playbackState?.({
        status: "idle",
        usesSystemVoice: false,
      });
      vi.advanceTimersByTime(150);
      vi.useRealTimers();
      expect(h.captureStarts()).toBe(2);
      expect(vadResets).toBe(resetsBeforeGateRelease);
      h.controller.toggleMute();
      pendingFlushes.shift()?.();
      await vi.waitFor(() => {
        expect(vadResets).toBe(resetsBeforeGateRelease + 1);
      });
      expect(h.controller.getSnapshot().phase).toBe("muted");
      expect(h.captureStarts()).toBe(2);
    } finally {
      vi.useRealTimers();
      autoResolveFlush = true;
      for (const settle of pendingFlushes.splice(0)) settle();
      await h.controller.hangUp();
    }
  });

  it("drafts Escape tails immediately and drafts queued preliminary clips instead of sending them (#1390, #1987)", async () => {
    const dispatched: Array<
      Parameters<LiveVoiceSessionDeps<LiveVoiceTarget>["dispatchVoiceTurn"]>[0]
    > = [];
    const pendingDispatches: Array<() => void> = [];
    const h = createHarness({
      dispatchVoiceTurn: (input) => {
        dispatched.push(input);
        return new Promise<void>((resolve) => {
          pendingDispatches.push(resolve);
        });
      },
    });

    try {
      await h.controller.start(makeTarget("thread-esc-preliminary"));

      h.emitSpeech(20, 0.9);
      h.emitSpeech(19, 0.05);
      await vi.waitFor(() => {
        expect(dispatched).toHaveLength(1);
      });

      h.emitSpeech(380, 0.9);
      h.emitSpeech(8, 0.05);
      h.emitSpeech(12, 0.9);
      expect(h.controller.cancelUtteranceToDraft()).toBe(true);
      expect(h.drafted).toHaveLength(2);
      expect(h.drafted[0]!.wav.byteLength).toBeGreaterThan(h.drafted[1]!.wav.byteLength);

      h.emitSpeech(30, 0.9);
      expect(h.controller.cancelUtteranceToDraft()).toBe(true);
      expect(h.drafted).toHaveLength(3);
      expect(h.drafted[1]!.wav.byteLength).toBeLessThan(h.drafted[2]!.wav.byteLength);

      pendingDispatches.shift()?.();
      await vi.waitFor(() => {
        for (const settle of pendingDispatches.splice(0)) settle();
        expect(h.controller.getSnapshot().pendingSends).toBe(0);
      });
      expect(dispatched).toHaveLength(1);
      expect(h.drafted).toHaveLength(3);

      h.emitSpeech(380, 0.9);
      h.emitSpeech(8, 0.05);
      h.emitSpeech(1, 0.9);
      await vi.waitFor(() => {
        expect(dispatched).toHaveLength(2);
      });
      h.emitSpeech(470, 0.9);
      h.emitSpeech(8, 0.05);
      h.emitSpeech(12, 0.9);
      expect(h.controller.cancelUtteranceToDraft()).toBe(true);
      expect(h.drafted).toHaveLength(5);
      expect(h.drafted[3]!.wav.byteLength).toBeGreaterThan(h.drafted[4]!.wav.byteLength);
      pendingDispatches.shift()?.();
      await vi.waitFor(() => {
        for (const settle of pendingDispatches.splice(0)) settle();
        expect(h.controller.getSnapshot().pendingSends).toBe(0);
      });
      expect(dispatched).toHaveLength(2);
      expect(h.drafted).toHaveLength(5);
    } finally {
      for (const settle of pendingDispatches.splice(0)) settle();
      await h.controller.hangUp();
    }
  });

  it("refuses to attach or upload audio when a local draft moved to another environment (#1366)", () => {
    const envA = EnvironmentId.make("env-moved-a");
    const envB = EnvironmentId.make("env-moved-b");
    const projectA = ProjectId.make("proj-moved-a");
    const projectB = ProjectId.make("proj-moved-b");
    const threadId = ThreadId.make("thread-moved-draft");
    const draftId = DraftId.make("draft-moved-env");
    const store = useComposerDraftStore.getState();

    store.setLogicalProjectDraftThreadId(
      "logical-moved",
      { environmentId: envA, projectId: projectA },
      draftId,
      { threadId },
    );
    store.setLogicalProjectDraftThreadId(
      "logical-moved",
      { environmentId: envB, projectId: projectB },
      draftId,
      { threadId },
    );

    const deps = createDefaultLiveVoiceSessionDeps();
    const target: LiveVoiceTarget = {
      environmentId: envA,
      threadId,
      ownerKey: draftId,
      label: "Moved draft",
      draftTarget: draftId,
      open: () => {},
      readSendOptions: () => null,
    };

    try {
      expect(() =>
        deps.attachUtteranceToDraft(target, new Uint8Array(64) as Uint8Array<ArrayBuffer>),
      ).toThrow();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files ?? []).toHaveLength(
        0,
      );
      const envAUploads = Object.values(
        useAttachmentUploadStore.getState().uploadsByImageId,
      ).filter((upload) => upload.environmentId === envA);
      expect(envAUploads).toHaveLength(0);
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
    }
  });

  it("stops sending once a local draft was discarded or restored under a new thread (#1450, #1452, #1879, #1881)", () => {
    const environmentId = EnvironmentId.make("env-left-draft");
    const projectId = ProjectId.make("proj-left-draft");
    const threadId = ThreadId.make("thread-left-draft");
    const draftId = DraftId.make("draft-left-draft");
    const retryThreadId = ThreadId.make("thread-left-draft-retry");
    const makeDraftTarget = (isLocalDraft: boolean, targetThreadId = threadId) =>
      createLiveVoiceTarget({
        environmentId,
        threadId: targetThreadId,
        ownerKey: draftId,
        label: "Left draft",
        draftTarget: draftId,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
        runtimeMode: "full-access",
        draftSeed: {
          projectId,
          isLocalDraft,
          title: null,
          branch: null,
          worktreePath: null,
          createdAt: "2026-12-25T00:00:00.000Z",
        },
        openDraftRoute: () => {},
      })!;
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId("logical-left", { environmentId, projectId }, draftId, {
      threadId,
    });
    const target = makeDraftTarget(true);
    const shellSpy = vi.spyOn(environmentThreadShells, "threadShellAtom");

    try {
      expect(target.readSendOptions()?.bootstrap?.createThread).toBeDefined();

      shellSpy.mockReturnValue(
        Atom.make({ id: threadId, environmentId, projectId } as EnvironmentThreadShell),
      );
      const sentDraft = store.getDraftThread(draftId)!;
      store.markDraftThreadPromoting(draftId);
      store.finalizePromotedDraftThread(draftId);
      expect(target.readSendOptions()).not.toBeNull();
      restoreFailedDraftThread(draftId, sentDraft, retryThreadId);
      expect.soft(target.readSendOptions()).toBeNull();

      shellSpy.mockRestore();
      const restoredOptions = makeDraftTarget(true, retryThreadId).readSendOptions();
      expect.soft(restoredOptions?.bootstrap?.createThread).toBeDefined();
      store.clearDraftThread(draftId);
      expect.soft(target.readSendOptions()).toBeNull();
      // Editing a queued message uses a temporary draft; its thread still takes speech afterwards.
      expect(makeDraftTarget(false).readSendOptions()).not.toBeNull();
    } finally {
      shellSpy.mockRestore();
      store.clearDraftThread(draftId);
    }
  });

  it("waits for a typed first message to create the thread instead of creating it again", async () => {
    const environmentId = EnvironmentId.make("env-creating-draft");
    const projectId = ProjectId.make("proj-creating-draft");
    const threadId = ThreadId.make("thread-creating-draft");
    const draftId = DraftId.make("draft-creating-draft");
    const threadRef = { environmentId, threadId };
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId(
      "logical-creating",
      { environmentId, projectId },
      draftId,
      {
        threadId,
      },
    );
    const target = createLiveVoiceTarget({
      environmentId,
      threadId,
      ownerKey: draftId,
      label: "Creating draft",
      draftTarget: draftId,
      modelSelection,
      runtimeMode: "full-access",
      draftSeed: {
        projectId,
        isLocalDraft: true,
        title: null,
        branch: null,
        worktreePath: null,
        createdAt: "2026-12-25T00:00:00.000Z",
      },
      openDraftRoute: () => {},
    })!;
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    using _shell = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom);
    const createsThread: boolean[] = [];
    using _start = vi.spyOn(startComposerTurn, "run").mockImplementation((_registry, payload) => {
      createsThread.push(payload.input.bootstrap?.createThread !== undefined);
      return Effect.succeed({ sequence: 1 });
    });
    using _cleanup = { [Symbol.dispose]: () => clearComposerDraftsEnvironment(environmentId) };

    store.markDraftThreadPromoting(draftId, threadRef);
    const sent = createDefaultLiveVoiceSessionDeps().dispatchVoiceTurn({
      target,
      messageId: MessageId.make("msg-creating-draft"),
      wav: null,
      selections: [],
      screen: [],
      signal: new AbortController().signal,
    });
    expect(createsThread).toEqual([]);
    appAtomRegistry.set(shellAtom, {
      id: threadId,
      environmentId,
      projectId,
      runtimeMode: "full-access",
    } as EnvironmentThreadShell);
    await sent;
    expect(createsThread).toEqual([false]);
  });

  it("matches composer provider, workspace, unstarted thread, and fallback model rules (#1446, #1447, #1448, #1453, #1925)", () => {
    const envId = EnvironmentId.make("env-model-parity");
    const projId = ProjectId.make("proj-model-parity");
    const threadId = ThreadId.make("thread-model-parity");
    const draftId = DraftId.make("draft-model-parity");
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const ts = "2026-12-25T00:00:00.000Z";
    const m = (slug: string, extra?: Partial<ServerProvider["models"][number]>) =>
      ({ slug, name: slug, isCustom: false, capabilities: null, ...extra }) as const;
    const p = (id: ProviderInstanceId, driver: string, extra?: Partial<ServerProvider>) =>
      ({
        instanceId: id,
        driver: ProviderDriverKind.make(driver),
        displayName: driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [m(`${driver}-default`, { isDefault: true })],
        ...extra,
      }) as ServerProvider;
    const targetFor = (
      modelSelection: ModelSelection,
      draft?: DraftId,
      wt?: string,
      lockedProvider?: ProviderDriverKind,
    ) =>
      createLiveVoiceTarget({
        environmentId: envId,
        threadId,
        ownerKey: draft ?? `${envId}:${threadId}`,
        label: "Model parity",
        draftTarget: draft ?? { environmentId: envId, threadId },
        modelSelection,
        lockedProvider,
        runtimeMode: "full-access",
        draftSeed: {
          projectId: projId,
          isLocalDraft: draft !== undefined,
          title: null,
          branch: null,
          worktreePath: wt ?? null,
          createdAt: ts,
        },
        openDraftRoute: () => {},
      })!;

    const store = useComposerDraftStore.getState();
    const providers = Atom.make<ReadonlyArray<ServerProvider> | null>([]);
    const settings = Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS);
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const detailAtom = Atom.make(EMPTY_ENVIRONMENT_THREAD_STATE);
    const projectAtom = Atom.make({ id: projId, workspaceRoot: "/repo" } as EnvironmentProject);
    using _p = vi.spyOn(serverEnvironment, "providersValueAtom").mockReturnValue(providers);
    using _s = vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(settings);
    using _pr = vi.spyOn(environmentProjects, "projectAtom").mockReturnValue(projectAtom);
    using _sh = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom);
    using _dt = vi.spyOn(environmentThreadDetails, "stateAtom").mockReturnValue(detailAtom);
    using _cleanup = { [Symbol.dispose]: () => clearComposerDraftsEnvironment(envId) };
    const codexPick = { instanceId: codexId, model: "codex-default" };
    const claudePick = { instanceId: claudeId, model: "claudeAgent-default" };
    const projRef = { environmentId: envId, projectId: projId };
    const snap = (cwd: string, slug: string) =>
      ({ cwd, checkedAt: ts, models: [m(slug, { isDefault: true })] }) as never;

    store.setModelSelection({ environmentId: envId, threadId }, codexPick);
    expect.soft(targetFor(codexPick).readSendOptions()).toBeNull();
    clearComposerDraftsEnvironment(envId);

    const oldWt = "/repo/.worktrees/old";
    appAtomRegistry.set(providers, [
      p(codexId, "codex", { workspaceSnapshots: [snap(oldWt, "wt"), snap("/repo", "root")] }),
    ]);
    store.setLogicalProjectDraftThreadId("p", projRef, draftId, { threadId, worktreePath: oldWt });
    const draftTarget = targetFor({ instanceId: codexId, model: "wt" }, draftId, oldWt);
    store.setDraftThreadContext(draftId, { worktreePath: null, envMode: "local" });
    expect.soft(draftTarget.readSendOptions()?.modelSelection.model).toBe("root");
    expect.soft(draftTarget.readSendOptions()?.bootstrap?.createThread?.worktreePath).toBeNull();
    store.clearDraftThread(draftId);

    appAtomRegistry.set(providers, [
      p(codexId, "codex", { installed: false, status: "warning" }),
      p(claudeId, "claudeAgent"),
    ]);
    const shell = {
      id: threadId,
      ...projRef,
      providerInstanceId: codexId,
      modelSelection: codexPick,
      latestRun: null,
      itemCount: 0,
      runtime: null,
    } as unknown as EnvironmentThreadShell;
    appAtomRegistry.set(shellAtom, shell);
    expect.soft(targetFor(claudePick).readSendOptions()?.modelSelection).toEqual(claudePick);
    appAtomRegistry.set(shellAtom, { ...shell, itemCount: 1 });
    expect.soft(targetFor(claudePick).readSendOptions()?.modelSelection).toEqual(codexPick);
    appAtomRegistry.set(shellAtom, null);

    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: ["high", "max"].map((id, i) => ({ id, label: id, isDefault: i === 0 })),
    };
    appAtomRegistry.set(providers, [
      p(codexId, "codex"),
      p(claudeId, "claudeAgent", {
        models: [
          m("claude-sonnet", { isDefault: true }),
          m("claude-opus", { capabilities: { optionDescriptors: [effort] } }),
        ],
      }),
    ]);
    const override = { [projId]: { defaultModelSelection: codexPick } };
    appAtomRegistry.set(settings, {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: override,
    });
    const startSel = {
      instanceId: claudeId,
      model: "claude-opus",
      options: [{ id: "effort", value: "max" }],
    };
    expect.soft(targetFor(startSel).readSendOptions()?.modelSelection).toEqual(startSel);

    const codexA2 = ProviderInstanceId.make("codex-a2");
    const codexB = ProviderInstanceId.make("codex-b");
    const driver = ProviderDriverKind.make("codex");
    const detail = {
      thread: { ...shell, worktreePath: null, activeProviderThreadId: null, pullRequests: [] },
      runs: [],
      providerSessions: [],
      providerThreads: [],
      turnItems: [],
    };
    const setDetail = (extra: Partial<OrchestrationV2ThreadProjection>) =>
      appAtomRegistry.set(detailAtom, {
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some({ ...detail, ...extra } as unknown as OrchestrationV2ThreadProjection),
      });
    const inst = (enabled: boolean) => ({ driver, enabled, config: {} });
    const grp = (groupKey: string) => ({ continuation: { groupKey } });
    const codexOff = p(codexId, "codex", { ...grp("a"), enabled: false, status: "disabled" });
    const locked = targetFor(codexPick, undefined, undefined, driver);
    appAtomRegistry.set(settings, {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [codexId]: inst(false),
        [codexA2]: inst(true),
        [codexB]: inst(true),
      } as ServerSettings["providerInstances"],
    });
    setDetail({ runs: [{ id: "r1", ordinal: 1, status: "completed" } as never] });
    appAtomRegistry.set(providers, [
      p(claudeId, "claudeAgent", grp("c")),
      codexOff,
      p(codexA2, "codex", grp("a")),
    ]);
    expect.soft(locked.readSendOptions()?.modelSelection.instanceId).toBe(codexA2);
    appAtomRegistry.set(providers, [codexOff, p(codexB, "codex", grp("b"))]);
    expect.soft(locked.readSendOptions()).toBeNull();
    appAtomRegistry.set(settings, DEFAULT_SERVER_SETTINGS);
    appAtomRegistry.set(providers, [
      p(codexId, "codex", { installed: false, status: "warning" }),
      p(claudeId, "claudeAgent"),
    ]);
    setDetail({ turnItems: [{} as never] });
    expect.soft(targetFor(codexPick).readSendOptions()?.modelSelection).toEqual(codexPick);
    setDetail({});
    expect.soft(targetFor(codexPick).readSendOptions()?.modelSelection).toEqual(claudePick);
  });

  it("syncs runtimeMode on existing threads even when thread details are unavailable (#1370)", async () => {
    const environmentId = EnvironmentId.make("env-runtime-sync");
    const threadId = ThreadId.make("thread-runtime-sync");
    const calls: string[] = [];
    const modelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };

    const setRuntimeModeSpy = vi
      .spyOn(threadEnvironment.setRuntimeMode, "run")
      .mockImplementation((_registry, payload) => {
        calls.push(`setRuntimeMode:${payload.input.runtimeMode}`);
        return Effect.succeed({ sequence: 1 });
      });
    const startTurnSpy = vi
      .spyOn(startComposerTurn, "run")
      .mockImplementation((_registry, payload) => {
        calls.push(`startTurn:${payload.input.runtimeMode}`);
        return Effect.succeed({ sequence: 2 });
      });

    try {
      const deps = createDefaultLiveVoiceSessionDeps();
      await deps.dispatchVoiceTurn({
        target: {
          environmentId,
          threadId,
          ownerKey: `${environmentId}:${threadId}`,
          label: "Off-screen thread",
          draftTarget: { environmentId, threadId },
          open: () => {},
          readSendOptions: () => ({
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        },
        messageId: MessageId.make("msg-runtime-sync"),
        wav: null,
        selections: [],
        screen: [],
        signal: new AbortController().signal,
      });

      expect(calls).toEqual(["setRuntimeMode:approval-required", "startTurn:approval-required"]);
    } finally {
      setRuntimeModeSpy.mockRestore();
      startTurnSpy.mockRestore();
    }
  });

  it("supports spoken call mode with cough-resistant barge-in and system-voice mic gating", async () => {
    const callbacks: {
      playbackState:
        | ((snapshot: {
            readonly status: "idle" | "synthesizing" | "speaking";
            readonly usesSystemVoice: boolean;
          }) => void)
        | null;
      onPlay:
        | ((event: {
            readonly utteranceId: SpokenCallUtteranceId;
            readonly text: string;
            readonly sentences: ReadonlyArray<string>;
          }) => void)
        | null;
    } = { playbackState: null, onPlay: null };
    const played: string[] = [];
    const speakingStates: boolean[] = [];
    const playbackReports: Array<{
      readonly utteranceId: SpokenCallUtteranceId;
      readonly outcome: SpokenCallPlaybackOutcome;
      readonly spokenSentenceCount: number;
      readonly interruptReason?: SpokenCallInterruptReason | undefined;
    }> = [];
    let activeResolve:
      | ((report: {
          readonly outcome: SpokenCallPlaybackOutcome;
          readonly spokenSentenceCount: number;
          readonly interruptReason?: SpokenCallInterruptReason | undefined;
        }) => void)
      | null = null;
    let interrupts = 0;
    let pauseMicWhileSpeaking = false;

    const h = createHarness({
      readPauseMicWhileSpeaking: () => pauseMicWhileSpeaking,
      createSpokenPlayback: ({ onStateChange }) => {
        callbacks.playbackState = onStateChange;
        return {
          playUtterance: (sentences) => {
            played.push(...sentences);
            return new Promise((resolve) => {
              activeResolve = resolve;
            });
          },
          interrupt: (reason) => {
            interrupts += 1;
            onStateChange({ status: "idle", usesSystemVoice: false });
            const resolve = activeResolve;
            activeResolve = null;
            resolve?.({
              outcome: "interrupted",
              spokenSentenceCount: 0,
              interruptReason: reason ?? "manual_stop",
            });
            return 0;
          },
          notifySettingsChanged: () => {},
          dispose: () => {},
        };
      },
      connectSpokenCall: ({ onPlay }) => {
        callbacks.onPlay = onPlay;
        return {
          setUserSpeaking: (userSpeaking) => {
            speakingStates.push(userSpeaking);
          },
          reportPlayback: (report) => {
            playbackReports.push(report);
          },
          dispose: () => {},
        };
      },
    });

    const target = makeTarget("thread-spoken");
    await h.controller.start(target, { mode: "spoken" });
    expect(h.controller.getSnapshot().mode).toBe("spoken");
    expect(h.captureMode()).toBe("spoken");

    await h.controller.retarget(makeTarget("thread-other"));
    expect(h.controller.getSnapshot().target?.threadId).toBe(target.threadId);

    // Calling stopAssistantPlayback while idle returns false.
    expect(h.controller.stopAssistantPlayback()).toBe(false);

    const utteranceId = SpokenCallUtteranceId.make("utt-1");
    callbacks.onPlay?.({
      utteranceId,
      text: "Hello from the assistant.",
      sentences: ["Hello from the assistant."],
    });
    expect(played).toEqual(["Hello from the assistant."]);
    callbacks.playbackState?.({
      status: "speaking",
      usesSystemVoice: false,
    });
    expect(h.controller.getSnapshot().assistantPlayback).toBe("speaking");

    // Brief cough (4 frames = 128ms < 320ms) must NOT trigger barge-in.
    h.emitSpeech(4, 0.9);
    h.emitSpeech(5, 0.05);
    expect(interrupts).toBe(0);
    expect(h.controller.getSnapshot().assistantPlayback).toBe("speaking");

    // Sustained speech (10 frames = 320ms) triggers barge-in and reports interrupted playback.
    h.emitSpeech(10, 0.9);
    expect(interrupts).toBe(1);
    expect(h.controller.getSnapshot().assistantPlayback).toBe("idle");
    await vi.waitFor(() => {
      expect(playbackReports).toHaveLength(1);
    });
    expect(playbackReports[0]).toMatchObject({
      utteranceId,
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "barge_in",
    });
    expect(speakingStates).toContain(true);

    // User's interrupting speech continues and sends with replyMode: "spoken".
    h.emitSpeech(10, 0.9);
    h.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    expect(h.sent[0]!.replyMode).toBe("spoken");

    // A short command that only just interrupts the assistant is still sent.
    callbacks.playbackState?.({
      status: "speaking",
      usesSystemVoice: false,
    });
    h.emitSpeech(10, 0.9);
    expect(interrupts).toBe(2);
    h.emitSpeech(19, 0.05);
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(2);
    });

    // System voices gate the mic automatically; manual stop interrupts without hanging up.
    callbacks.playbackState?.({
      status: "speaking",
      usesSystemVoice: true,
    });
    expect(h.controller.stopAssistantPlayback()).toBe(true);
    expect(h.controller.getSnapshot().phase).toBe("listening");
    expect(h.controller.getSnapshot().assistantPlayback).toBe("idle");

    // Manual "Pause mic while speaking" gates the mic only while audio plays (not during synthesis) and updates mid-call.
    const pausesBefore = h.capturePauses();
    const startsBefore = h.captureStarts();
    pauseMicWhileSpeaking = true;
    callbacks.playbackState?.({
      status: "synthesizing",
      usesSystemVoice: false,
    });
    expect(h.capturePauses()).toBe(pausesBefore);

    pauseMicWhileSpeaking = false;
    callbacks.playbackState?.({
      status: "speaking",
      usesSystemVoice: false,
    });
    expect(h.capturePauses()).toBe(pausesBefore);

    pauseMicWhileSpeaking = true;
    h.controller.notifySpeechSettingsChanged();
    expect(h.capturePauses()).toBe(pausesBefore + 1);

    vi.useFakeTimers();
    try {
      pauseMicWhileSpeaking = false;
      h.controller.notifySpeechSettingsChanged();
      expect(h.captureStarts()).toBe(startsBefore);
      vi.advanceTimersByTime(150);
      expect(h.captureStarts()).toBe(startsBefore + 1);
    } finally {
      vi.useRealTimers();
    }

    // Hanging up during assistant playback clears assistantPlayback immediately while draining without resuming a gated mic.
    const hangUpUtteranceId = SpokenCallUtteranceId.make("utt-hang-up");
    callbacks.onPlay?.({
      utteranceId: hangUpUtteranceId,
      text: "Closing reply.",
      sentences: ["Closing reply."],
    });
    pauseMicWhileSpeaking = true;
    callbacks.playbackState?.({
      status: "speaking",
      usesSystemVoice: false,
    });
    expect(h.controller.getSnapshot().assistantPlayback).toBe("speaking");

    const startsBeforeHangUp = h.captureStarts();
    const hangUpSnapshots: Array<{
      readonly hangingUp: boolean;
      readonly assistantPlayback: string;
    }> = [];
    const unsubscribe = h.controller.subscribe(() => {
      const snap = h.controller.getSnapshot();
      hangUpSnapshots.push({
        hangingUp: snap.hangingUp,
        assistantPlayback: snap.assistantPlayback,
      });
    });
    const hangUpPromise = h.controller.hangUp();
    unsubscribe();

    expect(h.controller.getSnapshot()).toMatchObject({
      hangingUp: true,
      assistantPlayback: "idle",
    });
    expect(
      hangUpSnapshots.some((snap) => snap.hangingUp && snap.assistantPlayback !== "idle"),
    ).toBe(false);
    expect(h.captureStarts()).toBe(startsBeforeHangUp);

    await hangUpPromise;
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: "idle",
      hangingUp: false,
      assistantPlayback: "idle",
    });
    expect(playbackReports.at(-1)).toMatchObject({
      utteranceId: hangUpUtteranceId,
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "hang_up",
    });

    // Microphone failure during assistant playback with buffered speech still reports heard count
    // before the bridge closes.
    let heardBeforeInterrupt = 0;
    const hFail = createHarness({
      createSpokenPlayback: ({ onStateChange }) => {
        callbacks.playbackState = onStateChange;
        return {
          playUtterance: () =>
            new Promise((resolve) => {
              activeResolve = resolve;
            }),
          interrupt: (reason) => {
            onStateChange({ status: "idle", usesSystemVoice: false });
            const resolve = activeResolve;
            activeResolve = null;
            resolve?.({
              outcome: "interrupted",
              spokenSentenceCount: heardBeforeInterrupt,
              interruptReason: reason ?? "manual_stop",
            });
            return heardBeforeInterrupt;
          },
          notifySettingsChanged: () => {},
          dispose: () => {},
        };
      },
      connectSpokenCall: ({ onPlay }) => {
        callbacks.onPlay = onPlay;
        return {
          setUserSpeaking: () => {},
          reportPlayback: (report) => {
            playbackReports.push(report);
          },
          dispose: () => {},
        };
      },
    });
    const failReportsStart = playbackReports.length;
    await hFail.controller.start(makeTarget("thread-spoken-mic-fail"), { mode: "spoken" });
    const failUtteranceId = SpokenCallUtteranceId.make("utt-mic-fail");
    heardBeforeInterrupt = 2;
    callbacks.onPlay?.({
      utteranceId: failUtteranceId,
      text: "First sentence. Second sentence. Third sentence.",
      sentences: ["First sentence.", "Second sentence.", "Third sentence."],
    });
    callbacks.playbackState?.({ status: "speaking", usesSystemVoice: false });
    // Two short voiced bursts reach minSpeechMs without crossing continuous barge-in threshold.
    hFail.emitSpeech(9, 0.9);
    hFail.emitSpeech(5, 0.05);
    hFail.emitSpeech(9, 0.9);
    expect(hFail.controller.getSnapshot().hasBufferedSpeech).toBe(true);
    expect(hFail.controller.getSnapshot().assistantPlayback).toBe("speaking");

    hFail.emitCaptureError("The microphone disconnected.");
    await vi.waitFor(() => {
      expect(hFail.sent).toHaveLength(1);
    });
    expect(hFail.controller.getSnapshot()).toMatchObject({
      phase: "error",
      assistantPlayback: "idle",
    });
    expect(playbackReports.slice(failReportsStart)).toEqual([
      {
        utteranceId: failUtteranceId,
        outcome: "interrupted",
        spokenSentenceCount: 2,
        interruptReason: "barge_in",
      },
    ]);
  });
});
