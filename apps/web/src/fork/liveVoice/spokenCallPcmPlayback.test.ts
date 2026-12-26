import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS, type ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { SpokenCallPlaybackController } from "@t3tools/client-runtime/fork/spoken-call-playback";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import type { StartedWebReadAloud } from "../../speech/readAloud";
import { prepareSpokenCallPcmPlayback } from "./spokenCallPcmPlayback";

const CLOUD_SETTINGS: ReadAloudSettings = {
  ...DEFAULT_READ_ALOUD_SETTINGS,
  provider: "google-chirp",
  environmentId: EnvironmentId.make("env-1"),
  model: "chirp3-hd",
  voice: "Aoede",
  speed: 1,
};

function makeStartedStream(token: string, rateValue = 1): StartedWebReadAloud {
  return {
    url: `http://127.0.0.1:3773/api/voice/synthesis/audio?token=${token}`,
    rate: () => rateValue,
    urlAt: (seconds) =>
      `http://127.0.0.1:3773/api/voice/synthesis/audio?token=${token}&at=${seconds}`,
    timedWords: () => ({
      subscribe: () => () => {},
      refresh: () => {},
      followLevels: () => () => {},
      secondsAt: () => undefined,
      stop: () => {},
    }),
  };
}

function makeFakeAudioContext(initialState: AudioContextState = "running") {
  let state: AudioContextState = initialState;
  let currentTime = 0;
  const stateEvents = new EventTarget();
  const scheduled: Array<{ finish: () => void; stop: () => void }> = [];
  const setState = (next: AudioContextState) => {
    if (state === next) return;
    state = next;
    stateEvents.dispatchEvent(new Event("statechange"));
  };
  const resume = vi.fn(async () => {
    setState("running");
  });
  const context = {
    get state() {
      return state;
    },
    get currentTime() {
      return currentTime;
    },
    resume,
    addEventListener: stateEvents.addEventListener.bind(stateEvents),
    removeEventListener: stateEvents.removeEventListener.bind(stateEvents),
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
      const node = {
        buffer: null as { length: number; sampleRate: number; duration: number } | null,
        playbackRate: { value: 1 },
        onended: null as (() => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        stop: vi.fn(),
        start: vi.fn(() => {
          scheduled.push({
            finish: () => node.onended?.(),
            stop: node.stop,
          });
        }),
      };
      return node;
    },
  } as unknown as AudioContext;
  return {
    context,
    destination: {} as AudioNode,
    scheduled,
    resume,
    setCurrentTime: (seconds: number) => {
      currentTime = seconds;
    },
    setState,
  };
}

describe("prepareSpokenCallPcmPlayback", () => {
  it("unblocks play() on stop() when AudioContext.resume() stays pending so later replies still play", async () => {
    const audio = makeFakeAudioContext("suspended");
    audio.resume.mockImplementationOnce(() => new Promise<void>(() => {}));

    const firstBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Int16Array.of(8192, -8192).buffer));
        controller.close();
      },
    });
    const secondBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Int16Array.of(4096, -4096).buffer));
        controller.close();
      },
    });
    const bodies = [firstBody, secondBody];
    let playCalls = 0;
    let firstPlayResolved = false;

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      preparePlayback: async (text, settings, signal) => {
        playCalls += 1;
        const body = bodies.shift()!;
        const playback = await prepareSpokenCallPcmPlayback({
          text,
          settings,
          signal,
          getPcmOutput: () => ({ context: audio.context, destination: audio.destination }),
          attachAudio: () => null,
          startStream: async () => makeStartedStream(`tok-${playCalls}`),
          fetchImpl: (async () =>
            new Response(body, {
              status: 200,
              headers: { "x-audio-sample-rate": "24000" },
            })) as typeof fetch,
        });
        if (playCalls === 1) {
          const originalPlay = playback.play;
          return {
            ...playback,
            play: async () => {
              await originalPlay();
              firstPlayResolved = true;
            },
          };
        }
        return playback;
      },
    });

    const first = controller.playUtterance(["Blocked reply."]);
    await vi.waitFor(() => {
      expect(audio.resume).toHaveBeenCalledTimes(1);
    });
    expect(controller.getSnapshot().status).toBe("synthesizing");

    expect(controller.interrupt("barge_in")).toBe(0);
    expect(await first).toEqual({
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "barge_in",
    });
    await vi.waitFor(() => {
      expect(firstPlayResolved).toBe(true);
    });

    const second = controller.playUtterance(["Recovered reply."]);
    await vi.waitFor(() => {
      expect(audio.scheduled).toHaveLength(1);
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    audio.scheduled[0]!.finish();
    expect(await second).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    controller.dispose();
  });

  it("keeps status synthesizing until PCM audio is scheduled, during mid-stream stalls, and while suspended", async () => {
    const audio = makeFakeAudioContext("running");
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      preparePlayback: (text, settings, signal) =>
        prepareSpokenCallPcmPlayback({
          text,
          settings,
          signal,
          getPcmOutput: () => ({ context: audio.context, destination: audio.destination }),
          attachAudio: () => null,
          startStream: async () => makeStartedStream("tok-slow"),
          fetchImpl: (async () =>
            new Response(body, {
              status: 200,
              headers: { "x-audio-sample-rate": "24000" },
            })) as typeof fetch,
        }),
    });

    const utterance = controller.playUtterance(["Slow stream."]);
    await vi.waitFor(() => {
      expect(streamController).toBeDefined();
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(audio.scheduled).toHaveLength(0);
    expect(controller.getSnapshot().status).toBe("synthesizing");

    streamController!.enqueue(new Uint8Array(Int16Array.of(12000, -12000).buffer));
    await vi.waitFor(() => {
      expect(audio.scheduled).toHaveLength(1);
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    audio.scheduled[0]!.finish();
    expect(controller.getSnapshot().status).toBe("synthesizing");

    streamController!.enqueue(new Uint8Array(Int16Array.of(6000, -6000).buffer));
    await vi.waitFor(() => {
      expect(audio.scheduled).toHaveLength(2);
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    audio.setState("suspended");
    expect(controller.getSnapshot().status).toBe("synthesizing");
    audio.setState("running");
    expect(controller.getSnapshot().status).toBe("speaking");

    streamController!.close();
    audio.scheduled[1]!.finish();
    expect(await utterance).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    controller.dispose();
  });

  it("continues the current sentence at a new speed from where it was, once all its audio arrived", async () => {
    const audio = makeFakeAudioContext("running");
    let settings = CLOUD_SETTINGS;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    const audioTarget = new EventTarget();
    const opened: Array<{ url: string; speed: number }> = [];
    const setSpeed = vi.fn();

    const controller = new SpokenCallPlaybackController({
      getSettings: () => settings,
      preparePlayback: (text, currentSettings, signal) =>
        prepareSpokenCallPcmPlayback({
          text,
          settings: currentSettings,
          signal,
          getPcmOutput: () => ({ context: audio.context, destination: audio.destination }),
          attachAudio: () => null,
          startStream: async () => makeStartedStream("tok-speed"),
          createAudioFallback: (speech, { speed }, options) => {
            options?.attachAudio?.(audioTarget as HTMLAudioElement);
            opened.push({ url: speech.url, speed });
            return {
              play: async () => {},
              pause: () => {},
              stop: () => {},
              setSpeed,
              getProgress: () => ({ playedSeconds: 0.7, totalSeconds: null }),
              finished: new Promise<void>(() => {}),
            };
          },
          fetchImpl: (async () =>
            new Response(body, {
              status: 200,
              headers: { "x-audio-sample-rate": "24000" },
            })) as typeof fetch,
        }),
    });
    const changeSpeed = (speed: number) => {
      settings = { ...settings, speed };
      controller.notifySettingsChanged();
    };

    const utterance = controller.playUtterance(["One long sentence."]);
    await vi.waitFor(() => {
      expect(streamController).toBeDefined();
    });
    streamController!.enqueue(new Uint8Array(new Int16Array(24_000).buffer));
    await vi.waitFor(() => {
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    changeSpeed(1.25);
    expect(opened).toEqual([]);
    audio.setCurrentTime(0.265);
    streamController!.close();
    await vi.waitFor(() => {
      expect(opened).toEqual([
        { url: expect.stringMatching(/token=tok-speed&at=0\.25\d*$/), speed: 1.25 },
      ]);
    });
    expect(audio.scheduled[0]!.stop).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().status).toBe("synthesizing");
    audioTarget.dispatchEvent(new Event("playing"));
    expect(controller.getSnapshot().status).toBe("speaking");

    changeSpeed(1.5);
    expect(setSpeed).toHaveBeenCalledWith(1.5);
    expect(opened).toHaveLength(1);

    // 0.25 s of raw audio and 0.7 s after it are most of the 1 s sentence.
    expect(controller.interrupt("barge_in")).toBe(1);
    expect((await utterance).spokenSentenceCount).toBe(1);
    controller.dispose();
  });

  it("tracks waiting and playing events on the HTMLAudioElement fallback", async () => {
    const audioTarget = new EventTarget();
    const fakeAudio = Object.assign(audioTarget, {
      paused: true,
      ended: false,
      readyState: 0,
    }) as unknown as HTMLAudioElement;
    const finished = Promise.withResolvers<void>();
    let detachCallback: (() => void) | null = null;

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      preparePlayback: (text, settings, signal) =>
        prepareSpokenCallPcmPlayback({
          text,
          settings,
          signal,
          getPcmOutput: () => null,
          attachAudio: () => null,
          startStream: async () => makeStartedStream("tok-audio"),
          createAudioFallback: (_speech, _settings, options) => {
            detachCallback = options?.attachAudio?.(fakeAudio) ?? null;
            return {
              play: async () => {
                (fakeAudio as { paused: boolean }).paused = false;
              },
              pause: () => {
                (fakeAudio as { paused: boolean }).paused = true;
              },
              stop: () => {
                detachCallback?.();
                detachCallback = null;
                finished.resolve();
              },
              finished: finished.promise,
            };
          },
        }),
    });

    const utterance = controller.playUtterance(["Fallback audio."]);
    await vi.waitFor(() => {
      expect(fakeAudio.paused).toBe(false);
    });
    expect(controller.getSnapshot().status).toBe("synthesizing");

    (fakeAudio as { readyState: number }).readyState = 3;
    audioTarget.dispatchEvent(new Event("playing"));
    expect(controller.getSnapshot().status).toBe("speaking");

    (fakeAudio as { readyState: number }).readyState = 2;
    audioTarget.dispatchEvent(new Event("waiting"));
    expect(controller.getSnapshot().status).toBe("synthesizing");

    (fakeAudio as { readyState: number }).readyState = 4;
    audioTarget.dispatchEvent(new Event("playing"));
    expect(controller.getSnapshot().status).toBe("speaking");

    finished.resolve();
    expect(await utterance).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    controller.dispose();
  });

  it("prefetches the next chunk before play() resolves and recovers if an interrupted play() stays pending", async () => {
    const requests: string[] = [];
    let firstPlayCalled = false;
    let firstStopped = false;
    const secondFinished = Promise.withResolvers<void>();

    const controller = new SpokenCallPlaybackController({
      getSettings: () => CLOUD_SETTINGS,
      preparePlayback: async (text) => {
        requests.push(text);
        if (text === "Blocked reply.") {
          const finished = Promise.withResolvers<void>();
          return {
            play: () => {
              firstPlayCalled = true;
              return new Promise<void>(() => {});
            },
            pause: () => {},
            stop: () => {
              firstStopped = true;
              finished.resolve();
            },
            finished: finished.promise,
          };
        }
        if (text === "Next reply.") {
          return {
            play: async () => {},
            pause: () => {},
            stop: () => secondFinished.resolve(),
            finished: secondFinished.promise,
          };
        }
        const finished = Promise.withResolvers<void>();
        return {
          play: async () => {},
          pause: () => {},
          stop: () => finished.resolve(),
          finished: finished.promise,
        };
      },
    });

    const first = controller.playUtterance(["Blocked reply.", "Prefetched chunk."]);
    await vi.waitFor(() => {
      expect(firstPlayCalled).toBe(true);
      expect(requests).toEqual(["Blocked reply.", "Prefetched chunk."]);
    });
    expect(controller.getSnapshot().status).toBe("synthesizing");

    expect(controller.interrupt("barge_in")).toBe(0);
    expect(firstStopped).toBe(true);
    expect(await first).toEqual({
      outcome: "interrupted",
      spokenSentenceCount: 0,
      interruptReason: "barge_in",
    });

    const second = controller.playUtterance(["Next reply."]);
    await vi.waitFor(() => {
      expect(requests).toEqual(["Blocked reply.", "Prefetched chunk.", "Next reply."]);
      expect(controller.getSnapshot().status).toBe("speaking");
    });

    secondFinished.resolve();
    expect(await second).toEqual({
      outcome: "completed",
      spokenSentenceCount: 1,
    });
    expect(controller.getSnapshot().status).toBe("idle");
    controller.dispose();
  });

  it("counts a system voice sentence as heard once its last word starts", async () => {
    let utterance: SpeechSynthesisUtterance | undefined;
    const speechSynthesis = {
      getVoices: () => [],
      resume: () => {},
      cancel: () => {},
      speak: (next: SpeechSynthesisUtterance) => {
        utterance = next;
      },
    };
    vi.stubGlobal("window", { speechSynthesis });
    vi.stubGlobal("speechSynthesis", speechSynthesis);
    vi.stubGlobal("SpeechSynthesisUtterance", vi.fn());
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const settings: ReadAloudSettings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" };
    const controller = new SpokenCallPlaybackController({
      getSettings: () => settings,
      preparePlayback: (text, currentSettings, signal) =>
        prepareSpokenCallPcmPlayback({
          text,
          settings: currentSettings,
          signal,
          getPcmOutput: () => null,
          attachAudio: () => null,
        }),
    });
    const heardAfter = async (charIndex: number, charLength: number) => {
      utterance = undefined;
      const report = controller.playUtterance(["今天天气很好。"]);
      await vi.waitFor(() => {
        expect(utterance).toBeDefined();
      });
      utterance!.onboundary!({ name: "word", charIndex, charLength } as SpeechSynthesisEvent);
      controller.interrupt("barge_in");
      return (await report).spokenSentenceCount;
    };

    expect(await heardAfter(2, 2)).toBe(0);
    expect(await heardAfter(4, 2)).toBe(1);
    controller.dispose();
  });

  it("waits for a local system voice when getVoices initially contains only remote voices", async () => {
    const voice = (voiceURI: string, localService: boolean) =>
      ({
        voiceURI,
        name: voiceURI,
        lang: "en-US",
        localService,
        default: false,
      }) as SpeechSynthesisVoice;
    let voices = [voice("remote", false)];
    let spoken: SpeechSynthesisUtterance | undefined;
    const target = new EventTarget();
    const speechSynthesis = Object.assign(target, {
      getVoices: () => voices,
      resume: () => {},
      cancel: () => {},
      speak: (next: SpeechSynthesisUtterance) => void (spoken = next),
    });
    vi.stubGlobal("window", { speechSynthesis });
    vi.stubGlobal("speechSynthesis", speechSynthesis);
    vi.stubGlobal("SpeechSynthesisUtterance", vi.fn());
    onTestFinished(() => void vi.unstubAllGlobals());

    let resolved = false;
    const pending = prepareSpokenCallPcmPlayback({
      text: "Wait for local voice.",
      settings: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system", localSystemVoiceOnly: true },
      signal: new AbortController().signal,
      getPcmOutput: () => null,
      attachAudio: () => null,
    }).then((p) => ((resolved = true), p));

    await Promise.resolve();
    target.dispatchEvent(new Event("voiceschanged"));
    await Promise.resolve();
    expect(resolved).toBe(false);

    voices = [voice("remote", false), voice("local-en", true)];
    target.dispatchEvent(new Event("voiceschanged"));
    const playback = await pending;
    await playback.play();
    expect(spoken?.voice?.voiceURI).toBe("local-en");
    playback.stop();
  });

  it("keeps playing buffered PCM and remaining sentences when a speed change fails to load", async () => {
    const audio = makeFakeAudioContext("running");
    let settings = CLOUD_SETTINGS;
    const pcmChunk = new Uint8Array(Int16Array.of(8192, -8192).buffer);
    let firstStream!: ReadableStreamDefaultController<Uint8Array>;
    let count = 0;
    const fallbackStops = vi.fn();
    const onError = vi.fn();
    const err = new Error("Could not play the generated speech.");
    const controller = new SpokenCallPlaybackController({
      getSettings: () => settings,
      onError,
      preparePlayback: (text, currentSettings, signal) => {
        const index = ++count;
        const body = new ReadableStream<Uint8Array>({
          start: (c) => (index === 1 ? void (firstStream = c) : (c.enqueue(pcmChunk), c.close())),
        });
        return prepareSpokenCallPcmPlayback({
          text,
          settings: currentSettings,
          signal,
          getPcmOutput: () => ({ context: audio.context, destination: audio.destination }),
          attachAudio: () => null,
          startStream: async () => makeStartedStream(`tok-${index}`),
          createAudioFallback: () => ({
            play: () => Promise.reject(err),
            pause: () => {},
            stop: fallbackStops,
            finished: Promise.reject(err),
          }),
          fetchImpl: (async () =>
            new Response(body, { headers: { "x-audio-sample-rate": "24000" } })) as typeof fetch,
        });
      },
    });

    const utterance = controller.playUtterance(["First sentence.", "Second sentence."]);
    await vi.waitFor(() => expect(firstStream).toBeDefined());
    firstStream.enqueue(pcmChunk);
    await vi.waitFor(() => expect(controller.getSnapshot().status).toBe("speaking"));

    settings = { ...settings, speed: 1.25 };
    controller.notifySettingsChanged();
    firstStream.close();

    await vi.waitFor(() => expect(fallbackStops).toHaveBeenCalledTimes(1));
    expect(audio.scheduled[0]!.stop).not.toHaveBeenCalled();
    expect(controller.getSnapshot().status).toBe("speaking");

    audio.scheduled[0]!.finish();
    await vi.waitFor(() => expect(audio.scheduled).toHaveLength(2));
    audio.scheduled[1]!.finish();
    expect(await utterance).toEqual({ outcome: "completed", spokenSentenceCount: 2 });
    expect(onError).not.toHaveBeenCalled();
    controller.dispose();
  });
});
