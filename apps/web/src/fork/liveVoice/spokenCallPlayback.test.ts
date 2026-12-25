import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SpokenCallPlaybackController,
  type SpokenCallPlaybackSnapshot,
} from "@t3tools/client-runtime/fork/spoken-call-playback";
import { prepareSpokenCallPcmPlayback } from "./spokenCallPcmPlayback";
import { WebRtcEchoCancelledAudioSink } from "./webrtcEchoCancelledPlayback";

describe("SpokenCallPlaybackController", () => {
  it("pipelines the next sentence and invalidates prefetch when settings change mid-call", async () => {
    let settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openai-realtime",
      environmentId: EnvironmentId.make("env-1"),
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      speed: 1.35,
    };

    const requests: Array<{
      readonly text: string;
      readonly model: string;
      readonly speed: number;
      readonly signal: AbortSignal;
      readonly finish: () => void;
      readonly speeds: number[];
      stopped: boolean;
    }> = [];
    const snapshots: SpokenCallPlaybackSnapshot[] = [];

    const playback = new SpokenCallPlaybackController({
      getSettings: () => settings,
      onStateChange: (snapshot) => snapshots.push(snapshot),
      preparePlayback: async (text, currentSettings, signal): Promise<SpeechPlayback> => {
        const finished = Promise.withResolvers<void>();
        const entry = {
          text,
          model: currentSettings.model,
          speed: currentSettings.speed,
          signal,
          finish: finished.resolve,
          speeds: [] as number[],
          stopped: false,
        };
        requests.push(entry);
        return {
          play: async () => {},
          pause: () => {},
          stop: () => {
            entry.stopped = true;
            finished.resolve();
          },
          finished: finished.promise,
          setSpeed: (nextSpeed) => {
            entry.speeds.push(nextSpeed);
          },
        };
      },
    });

    const playPromise = playback.playUtterance(["First sentence.", "Second sentence."]);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[0]!.text).toBe("First sentence.");
    expect(requests[0]!.model).toBe("gpt-realtime-2.1-mini");
    expect(requests[1]!.text).toBe("Second sentence.");
    expect(requests[1]!.model).toBe("gpt-realtime-2.1-mini");

    // Non-speech setting changes (such as mic pause toggle) keep the prefetched sentence intact.
    playback.notifySettingsChanged();
    expect(requests[1]!.signal.aborted).toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.speeds).toEqual([]);

    settings = {
      ...settings,
      model: "gpt-realtime-2.1",
      speed: 1.5,
    };
    playback.notifySettingsChanged();

    expect(requests[0]!.speeds).toEqual([1.5]);
    expect(requests[1]!.signal.aborted).toBe(true);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(requests[2]!.text).toBe("Second sentence.");
    expect(requests[2]!.model).toBe("gpt-realtime-2.1");
    expect(requests[2]!.speed).toBe(1.5);

    requests[0]!.finish();
    await vi.waitFor(() => {
      expect(playback.getSnapshot().status).toBe("speaking");
    });
    requests[2]!.finish();
    expect(await playPromise).toEqual({
      outcome: "completed",
      spokenSentenceCount: 2,
    });
    await vi.waitFor(() => {
      expect(playback.getSnapshot().status).toBe("idle");
    });
    expect(snapshots.some((s) => s.status === "speaking")).toBe(true);
    playback.dispose();
  });

  it("reports sentence-level heard progress with near-end rounding on interruption", async () => {
    const settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openai-realtime",
      environmentId: EnvironmentId.make("env-1"),
      model: "gpt-realtime-2.1-mini",
      speed: 1.35,
    };

    const requests: Array<{
      readonly text: string;
      readonly signal: AbortSignal;
      readonly finish: () => void;
      progress: { playedSeconds: number; totalSeconds: number | null };
      stopped: boolean;
    }> = [];
    let disposedDeps = 0;

    const playback = new SpokenCallPlaybackController({
      getSettings: () => settings,
      dispose: () => {
        disposedDeps += 1;
      },
      preparePlayback: async (text, _settings, signal): Promise<SpeechPlayback> => {
        const finished = Promise.withResolvers<void>();
        const entry = {
          text,
          signal,
          finish: finished.resolve,
          progress: { playedSeconds: 0.4, totalSeconds: 2.0 },
          stopped: false,
        };
        requests.push(entry);
        return {
          play: async () => {},
          pause: () => {},
          stop: () => {
            entry.stopped = true;
            finished.resolve();
          },
          getProgress: () => entry.progress,
          finished: finished.promise,
        };
      },
    });

    const firstUtterance = playback.playUtterance(["One.", "Two.", "Three."]);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });

    // Interrupting near the end of sentence 1 (>= 85%) rounds sentence 1 up to heard.
    requests[0]!.progress = { playedSeconds: 1.8, totalSeconds: 2.0 };
    expect(playback.interrupt("barge_in")).toBe(1);
    expect(requests[0]!.stopped).toBe(true);
    expect(requests[1]!.signal.aborted).toBe(true);
    expect(await firstUtterance).toEqual({
      outcome: "interrupted",
      spokenSentenceCount: 1,
      interruptReason: "barge_in",
    });

    const secondUtterance = playback.playUtterance(["Fresh turn.", "Next."]);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
      expect(playback.getSnapshot().status).toBe("speaking");
    });
    expect(requests[2]!.text).toBe("Fresh turn.");

    // Interrupting mid-sentence keeps it unheard.
    requests[2]!.progress = { playedSeconds: 0.5, totalSeconds: 2.0 };
    expect(playback.interrupt("barge_in")).toBe(0);
    expect(await secondUtterance).toEqual({
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "barge_in",
    });

    playback.dispose();
    expect(disposedDeps).toBe(1);
    playback.dispose();
    expect(disposedDeps).toBe(1);
  });
});

describe("prepareSpokenCallPcmPlayback", () => {
  it("streams progressive raw Int16LE PCM chunks across odd byte boundaries and falls back when PCM is unavailable", async () => {
    const settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "google-chirp",
      environmentId: EnvironmentId.make("env-1"),
      model: "chirp3-hd",
      voice: "Aoede",
      speed: 1.35,
    };

    const scheduled: Array<{
      readonly length: number;
      readonly sampleRate: number;
      readonly startAt: number;
      readonly samples: Float32Array;
      onended: (() => void) | null;
    }> = [];
    const fakeDestination = {} as AudioNode;
    const fakeContext = {
      state: "running",
      currentTime: 0,
      resume: vi.fn(async () => {}),
      createBuffer: (_channels: number, length: number, sampleRate: number) => {
        const channel = new Float32Array(length);
        return {
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => channel,
        };
      },
      createBufferSource: () => {
        let buffer: { length: number; sampleRate: number; getChannelData: () => Float32Array };
        const node = {
          get buffer() {
            return buffer;
          },
          set buffer(value) {
            buffer = value;
          },
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          stop: vi.fn(),
          start: vi.fn((startAt: number) => {
            scheduled.push({
              length: buffer.length,
              sampleRate: buffer.sampleRate,
              startAt,
              samples: buffer.getChannelData().slice(),
              onended: node.onended,
            });
            queueMicrotask(() => node.onended?.());
          }),
        };
        return node;
      },
    } as unknown as AudioContext;

    const samples = Int16Array.of(16384, -16384, 8192, -8192);
    const rawBytes = new Uint8Array(samples.buffer);
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(rawBytes.subarray(0, 3));
      },
    });

    const requestedUrls: string[] = [];
    const playback = await prepareSpokenCallPcmPlayback({
      text: "你好",
      settings,
      signal: new AbortController().signal,
      getPcmOutput: () => ({ context: fakeContext, destination: fakeDestination }),
      attachAudio: () => null,
      startStream: async () => ({
        url: "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-1",
        rate: () => 1,
        urlAt: (seconds) =>
          `http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-1&at=${seconds}`,
        timedWords: () => ({
          subscribe: () => () => {},
          refresh: () => {},
          followLevels: () => () => {},
          secondsAt: () => undefined,
          stop: () => {},
        }),
      }),
      fetchImpl: (async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return new Response(body, {
          status: 200,
          headers: { "x-audio-sample-rate": "24000" },
        });
      }) as typeof fetch,
    });

    expect(requestedUrls).toEqual([
      "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-1&format=pcm",
    ]);

    await playback.play();
    await vi.waitFor(() => {
      expect(scheduled).toHaveLength(1);
    });
    expect(scheduled[0]!.length).toBe(1);
    expect(scheduled[0]!.samples[0]).toBeCloseTo(0.5, 4);

    streamController!.enqueue(rawBytes.subarray(3));
    streamController!.close();
    await playback.finished;
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]!.length).toBe(3);
    expect(scheduled[1]!.samples[0]).toBeCloseTo(-0.5, 4);
    expect(scheduled[1]!.samples[1]).toBeCloseTo(0.25, 4);

    const fallbackMock = vi.fn((): SpeechPlayback => ({
      play: async () => {},
      pause: () => {},
      stop: () => {},
      finished: Promise.resolve(),
    }));
    await prepareSpokenCallPcmPlayback({
      text: "Fallback",
      settings,
      signal: new AbortController().signal,
      getPcmOutput: () => ({ context: fakeContext, destination: fakeDestination }),
      attachAudio: () => null,
      startStream: async () => ({
        url: "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-2",
        rate: () => 1,
        urlAt: () => "",
        timedWords: () => ({
          subscribe: () => () => {},
          refresh: () => {},
          followLevels: () => () => {},
          secondsAt: () => undefined,
          stop: () => {},
        }),
      }),
      createAudioFallback: fallbackMock,
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
    });
    expect(fallbackMock).toHaveBeenCalledTimes(1);

    const fetchNotCalled = vi.fn();
    await prepareSpokenCallPcmPlayback({
      text: "Pitch-preserved fallback",
      settings,
      signal: new AbortController().signal,
      getPcmOutput: () => ({ context: fakeContext, destination: fakeDestination }),
      attachAudio: () => null,
      startStream: async () => ({
        url: "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-3",
        rate: () => 1.35,
        urlAt: () => "",
        timedWords: () => ({
          subscribe: () => () => {},
          refresh: () => {},
          followLevels: () => () => {},
          secondsAt: () => undefined,
          stop: () => {},
        }),
      }),
      createAudioFallback: fallbackMock,
      fetchImpl: fetchNotCalled as unknown as typeof fetch,
    });
    expect(fetchNotCalled).not.toHaveBeenCalled();
    expect(fallbackMock).toHaveBeenCalledTimes(2);
  });

  it("resumes a suspended attached AudioContext before starting fallback audio playback and unblocks stop", async () => {
    const settings: ReadAloudSettings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "google-chirp",
      environmentId: EnvironmentId.make("env-1"),
      model: "chirp3-hd",
      voice: "Aoede",
      speed: 1.35,
    };

    let state: AudioContextState = "running";
    let pendingResume = Promise.withResolvers<void>();
    const resume = vi.fn(() => pendingResume.promise);
    const fakeContext = {
      get state() {
        return state;
      },
      resume,
    } as unknown as AudioContext;
    const fakeOutput = { context: fakeContext, destination: {} as AudioNode };

    const makeStream = async () => ({
      url: "http://127.0.0.1:3773/api/voice/synthesis/audio?token=tok-fallback",
      rate: () => 1.35,
      urlAt: () => "",
      timedWords: () => ({
        subscribe: () => () => {},
        refresh: () => {},
        followLevels: () => () => {},
        secondsAt: () => undefined,
        stop: () => {},
      }),
    });

    const playOrder: string[] = [];
    const finished = Promise.withResolvers<void>();
    const playback = await prepareSpokenCallPcmPlayback({
      text: "Suspended before play",
      settings,
      signal: new AbortController().signal,
      getPcmOutput: () => (state === "running" ? fakeOutput : null),
      attachAudio: () => () => {},
      startStream: makeStream,
      createAudioFallback: (_speech, _settings, options) => {
        options?.attachAudio?.({} as HTMLAudioElement);
        return {
          play: async () => {
            playOrder.push(`play:${state}`);
          },
          pause: () => {},
          stop: () => finished.resolve(),
          finished: finished.promise,
        };
      },
    });

    state = "suspended";
    const playPromise = playback.play();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(playOrder).toEqual([]);

    state = "running";
    pendingResume.resolve();
    await playPromise;
    expect(playOrder).toEqual(["play:running"]);

    pendingResume = Promise.withResolvers<void>();
    const innerPlay = vi.fn(async () => {});
    const stoppedFinished = Promise.withResolvers<void>();
    const stoppedPlayback = await prepareSpokenCallPcmPlayback({
      text: "Stopped during resume",
      settings,
      signal: new AbortController().signal,
      getPcmOutput: () => (state === "running" ? fakeOutput : null),
      attachAudio: () => () => {},
      startStream: makeStream,
      createAudioFallback: (_speech, _settings, options) => {
        options?.attachAudio?.({} as HTMLAudioElement);
        return {
          play: innerPlay,
          pause: () => {},
          stop: () => stoppedFinished.resolve(),
          finished: stoppedFinished.promise,
        };
      },
    });

    state = "suspended";
    const blockedPlay = stoppedPlayback.play();
    stoppedPlayback.stop();
    await blockedPlay;
    expect(innerPlay).not.toHaveBeenCalled();
  });
});

describe("WebRtcEchoCancelledAudioSink", () => {
  it("resumes its AudioContext when suspended during a call and stops resuming after dispose", async () => {
    let state: AudioContextState = "running";
    const resume = vi.fn(async () => {
      state = "running";
    });
    const close = vi.fn(async () => {
      state = "closed";
    });
    const destination = { connect: vi.fn(), disconnect: vi.fn() };
    const fakeContext: {
      readonly state: AudioContextState;
      readonly destination: AudioNode;
      onstatechange: ((event: Event) => void) | null;
      resume: typeof resume;
      close: typeof close;
      createGain: () => typeof destination;
    } = {
      get state() {
        return state;
      },
      destination: {} as AudioNode,
      onstatechange: null,
      resume,
      close,
      createGain: () => destination,
    };

    vi.stubGlobal("AudioContext", function FakeAudioContext() {
      return fakeContext;
    });
    try {
      const sink = new WebRtcEchoCancelledAudioSink();
      await sink.unlock();
      resume.mockClear();

      state = "suspended";
      fakeContext.onstatechange?.(new Event("statechange"));
      expect(resume).toHaveBeenCalledTimes(1);

      sink.dispose();
      expect(fakeContext.onstatechange).toBeNull();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
