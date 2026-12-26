import type { SpokenCallSpeechPlayback } from "@t3tools/client-runtime/fork/spoken-call-playback";
import {
  filterLocalSystemVoices,
  selectLocalSystemVoice,
  type SpokenCallSpeechSettings,
} from "@t3tools/client-runtime/fork/spoken-call-speech";

import {
  createWebReadAloudAudioPlayback,
  prepareWebReadAloudPlayback,
  startWebReadAloudStream,
  type StartedWebReadAloud,
} from "../../speech/readAloud";

const VOICE_LOAD_TIMEOUT_MS = 1_500;
const SPEED_SWITCH_TIMEOUT_MS = 3_000;

async function readBrowserSystemVoices(
  signal: AbortSignal,
): Promise<ReadonlyArray<SpeechSynthesisVoice>> {
  if (typeof speechSynthesis === "undefined") {
    throw new Error("System voices are not available in this browser.");
  }
  const hasLocal = (voices: ReadonlyArray<SpeechSynthesisVoice>) =>
    filterLocalSystemVoices(voices).length > 0;
  const immediate = speechSynthesis.getVoices();
  if (hasLocal(immediate) || typeof speechSynthesis.addEventListener !== "function") {
    return immediate;
  }
  signal.throwIfAborted();
  return new Promise<ReadonlyArray<SpeechSynthesisVoice>>((resolve, reject) => {
    const finish = (voices: ReadonlyArray<SpeechSynthesisVoice>) => {
      cleanup();
      resolve(voices);
    };
    const onVoicesChanged = () => {
      const next = speechSynthesis.getVoices();
      if (hasLocal(next)) finish(next);
    };
    const onAbort = () => {
      cleanup();
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      finish(speechSynthesis.getVoices());
    }, VOICE_LOAD_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      speechSynthesis.removeEventListener("voiceschanged", onVoicesChanged);
      signal.removeEventListener("abort", onAbort);
    };
    speechSynthesis.addEventListener("voiceschanged", onVoicesChanged);
    signal.addEventListener("abort", onAbort, { once: true });
    const afterSubscribe = speechSynthesis.getVoices();
    if (hasLocal(afterSubscribe)) finish(afterSubscribe);
  });
}

export interface SpokenCallPcmOutput {
  readonly context: AudioContext;
  readonly destination: AudioNode;
}

const INITIAL_LEAD_SECONDS = 0.015;
const HAVE_FUTURE_DATA = 3;

function decodeInt16LeToFloat32(
  bytes: Uint8Array,
  carryByte: number | null,
): { readonly samples: Float32Array; readonly nextCarry: number | null } {
  if (bytes.byteLength === 0) {
    return { samples: new Float32Array(0), nextCarry: carryByte };
  }
  const totalBytes = bytes.byteLength + (carryByte === null ? 0 : 1);
  const sampleCount = Math.floor(totalBytes / 2);
  const nextCarry = totalBytes % 2 === 1 ? bytes[bytes.byteLength - 1]! : null;
  if (sampleCount === 0) {
    return { samples: new Float32Array(0), nextCarry };
  }

  const samples = new Float32Array(sampleCount);
  let outIndex = 0;
  let inOffset = 0;
  if (carryByte !== null) {
    const raw = (bytes[0]! << 8) | carryByte;
    samples[outIndex++] = (raw >= 0x8000 ? raw - 0x10000 : raw) / 0x8000;
    inOffset = 1;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (outIndex < sampleCount) {
    samples[outIndex++] = view.getInt16(inOffset, true) / 0x8000;
    inOffset += 2;
  }
  return { samples, nextCarry };
}

function createStreamingPcmPlayback(input: {
  readonly body: ReadableStream<Uint8Array>;
  readonly sampleRate: number;
  readonly streamAbort: AbortController;
  readonly output: SpokenCallPcmOutput;
  readonly speed: number;
  readonly openAudioAt: (seconds: number, speed: number) => SpokenCallSpeechPlayback;
}): SpokenCallSpeechPlayback {
  const { context, destination } = input.output;
  const pendingChunks: Array<
    Float32Array | { readonly buffer: AudioBuffer; readonly offset: number }
  > = [];
  const activeSources = new Map<
    AudioBufferSourceNode,
    { readonly startAt: number; readonly duration: number; readonly offset: number }
  >();
  let carryByte: number | null = null;
  let nextStartTime = 0;
  let totalScheduledDuration = 0;
  let completedDuration = 0;
  let started = false;
  let stopped = false;
  let streamDone = false;
  let streamError: Error | null = null;
  let settled = false;
  let isPlaying = false;
  let requestedSpeed = input.speed;
  let continuation: { readonly audio: SpokenCallSpeechPlayback; readonly from: number } | null =
    null;
  let pendingContinuation: {
    readonly audio: SpokenCallSpeechPlayback;
    readonly abort: (resumePcm: boolean) => void;
  } | null = null;

  const finished = Promise.withResolvers<void>();
  const playingListeners = new Set<(playing: boolean) => void>();
  const reader = input.body.getReader();

  const setPlaying = (next: boolean) => {
    if (isPlaying === next) return;
    isPlaying = next;
    for (const listener of playingListeners) listener(next);
  };

  const syncPcmPlaying = () => {
    if (!stopped && !settled && !continuation)
      setPlaying(activeSources.size > 0 && context.state === "running");
  };

  const setContextListener = (listen: boolean) => {
    const fn = listen ? context.addEventListener : context.removeEventListener;
    if (typeof fn === "function") fn.call(context, "statechange", syncPcmPlaying);
  };

  const cleanupPlayback = () => {
    setContextListener(false);
    pendingContinuation?.abort(false);
  };

  const resolveFinished = () => {
    if (settled) return;
    settled = true;
    cleanupPlayback();
    finished.resolve();
  };

  const rejectFinished = (error: Error) => {
    if (settled) return;
    settled = true;
    cleanupPlayback();
    finished.reject(error);
  };

  const maybeFinish = () => {
    if (stopped) {
      resolveFinished();
      return;
    }
    if (!started || continuation || pendingContinuation) return;
    if (streamError && activeSources.size === 0) {
      rejectFinished(streamError);
      return;
    }
    if (streamDone && pendingChunks.length === 0 && activeSources.size === 0) {
      resolveFinished();
    }
  };

  const stopSources = () => {
    for (const source of activeSources.keys()) {
      source.onended = null;
      try {
        source.stop();
      } catch {}
      try {
        source.disconnect();
      } catch {}
    }
    activeSources.clear();
  };

  const playedPcmSeconds = () => {
    const now = context.currentTime;
    let activePlayed = 0;
    for (const window of activeSources.values()) {
      if (now > window.startAt) {
        activePlayed += Math.min(window.duration, now - window.startAt);
      }
    }
    return Math.min(totalScheduledDuration, completedDuration + activePlayed);
  };

  // Web Audio changes pitch along with speed, so an audio element plays the rest of the sentence.
  // Until the sentence has fully arrived, the server may not have its compressed audio there yet.
  const applyRequestedSpeed = () => {
    if (requestedSpeed === input.speed || !started || !streamDone || streamError || settled) return;
    if (continuation || pendingContinuation) return;
    const from = playedPcmSeconds();
    const now = context.currentTime;
    const remaining: Array<{ readonly buffer: AudioBuffer; readonly offset: number }> = [];
    for (const [source, window] of activeSources) {
      const played = now > window.startAt ? Math.min(window.duration, now - window.startAt) : 0;
      if (window.duration - played > 0 && source.buffer) {
        remaining.push({ buffer: source.buffer, offset: window.offset + played });
      }
    }
    completedDuration = from;
    stopSources();
    setPlaying(false);
    const audio = input.openAudioAt(from, requestedSpeed);
    let audioPlaying = !audio.playingState;
    const unsubscribe = audio.playingState?.((playing) => {
      audioPlaying = playing;
      if (continuation?.audio === audio) setPlaying(playing);
    });
    const timer = setTimeout(() => abort(true), SPEED_SWITCH_TIMEOUT_MS);
    const abort = (resumePcm: boolean) => {
      if (pendingContinuation !== pending) return;
      clearTimeout(timer);
      pendingContinuation = null;
      unsubscribe?.();
      audio.stop();
      if (!resumePcm || stopped || settled) return;
      nextStartTime = 0;
      pendingChunks.push(...remaining);
      flushScheduled();
    };
    const pending = { audio, abort };
    pendingContinuation = pending;
    const failPending = () => abort(true);
    void audio.finished.catch(failPending);
    void audio.play().then(() => {
      if (pendingContinuation !== pending) return;
      clearTimeout(timer);
      pendingContinuation = null;
      setContextListener(false);
      continuation = { audio, from };
      setPlaying(audioPlaying);
      audio.finished.then(resolveFinished, rejectFinished);
    }, failPending);
  };

  const flushScheduled = () => {
    if (!started || stopped) return;
    while (pendingChunks.length > 0) {
      const next = pendingChunks.shift()!;
      const isRaw = next instanceof Float32Array;
      if (isRaw && next.length === 0) continue;
      const buffer = isRaw ? context.createBuffer(1, next.length, input.sampleRate) : next.buffer;
      if (isRaw) {
        buffer.getChannelData(0).set(next);
        totalScheduledDuration += buffer.duration;
      }
      const offset = isRaw ? 0 : next.offset;
      const duration = buffer.duration - offset;
      if (duration <= 0) continue;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      const now = context.currentTime;
      const startAt = nextStartTime > now ? nextStartTime : now + INITIAL_LEAD_SECONDS;
      nextStartTime = startAt + duration;
      activeSources.set(source, { startAt, duration, offset });
      source.onended = () => {
        if (activeSources.delete(source)) {
          completedDuration += duration;
        }
        try {
          source.disconnect();
        } catch {}
        if (activeSources.size === 0 && !stopped && !streamDone && !streamError) {
          setPlaying(false);
        }
        maybeFinish();
      };
      source.start(startAt, offset);
    }
    if (activeSources.size > 0) syncPcmPlaying();
    maybeFinish();
  };

  const pump = async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) {
          streamDone = true;
          maybeFinish();
          applyRequestedSpeed();
          return;
        }
        if (!value || value.byteLength === 0) continue;
        const decoded = decodeInt16LeToFloat32(value, carryByte);
        carryByte = decoded.nextCarry;
        if (decoded.samples.length > 0) {
          pendingChunks.push(decoded.samples);
          flushScheduled();
        }
      }
    } catch (error) {
      if (stopped) return;
      streamDone = true;
      streamError =
        error instanceof Error ? error : new Error("Could not stream generated speech audio.");
      maybeFinish();
    }
  };

  void pump();

  return {
    play: async () => {
      if (stopped) return;
      if (streamError && pendingChunks.length === 0) throw streamError;
      if (context.state === "suspended") {
        const resuming = context.resume();
        void resuming.catch(() => undefined);
        await Promise.race([resuming, finished.promise]);
      }
      if (stopped || settled) return;
      setContextListener(true);
      started = true;
      flushScheduled();
      maybeFinish();
      applyRequestedSpeed();
    },
    pause: () => {},
    stop: () => {
      if (stopped) return;
      stopped = true;
      playingListeners.clear();
      pendingChunks.length = 0;
      input.streamAbort.abort();
      void reader.cancel().catch(() => undefined);
      stopSources();
      continuation?.audio.stop();
      resolveFinished();
    },
    setSpeed: (speed) => {
      if (continuation) {
        continuation.audio.setSpeed?.(speed);
        return;
      }
      requestedSpeed = speed;
      if (pendingContinuation) {
        if (speed === input.speed) pendingContinuation.abort(true);
        else pendingContinuation.audio.setSpeed?.(speed);
        return;
      }
      applyRequestedSpeed();
    },
    getProgress: () => {
      if (totalScheduledDuration <= 0) {
        return { playedSeconds: 0, totalSeconds: null };
      }
      return {
        playedSeconds: continuation
          ? continuation.from + (continuation.audio.getProgress?.()?.playedSeconds ?? 0)
          : playedPcmSeconds(),
        totalSeconds: streamDone ? totalScheduledDuration : null,
      };
    },
    playingState: (listener) => {
      playingListeners.add(listener);
      return () => {
        playingListeners.delete(listener);
      };
    },
    finished: finished.promise,
  };
}

function createObservedAudioFallback(
  createAudioFallback: typeof createWebReadAloudAudioPlayback,
  speech: StartedWebReadAloud,
  settings: SpokenCallSpeechSettings,
  attachAudio: (audio: HTMLAudioElement) => (() => void) | null,
): SpokenCallSpeechPlayback {
  const attached: { audio: HTMLAudioElement | null } = { audio: null };
  let isPlaying = false;
  const listeners = new Set<(playing: boolean) => void>();
  const setPlaying = (next: boolean) => {
    if (isPlaying === next) return;
    isPlaying = next;
    for (const listener of listeners) listener(next);
  };
  const onPlaying = () => setPlaying(true);
  const onWaiting = () => setPlaying(false);

  const playback = createAudioFallback(speech, settings, {
    attachAudio: (audio) => {
      attached.audio = audio;
      audio.addEventListener("playing", onPlaying);
      audio.addEventListener("waiting", onWaiting);
      const detach = attachAudio(audio);
      return () => {
        audio.removeEventListener("playing", onPlaying);
        audio.removeEventListener("waiting", onWaiting);
        listeners.clear();
        detach?.();
      };
    },
  });

  const audioElement = attached.audio;
  if (!audioElement) return playback;
  return {
    ...playback,
    play: async () => {
      await playback.play();
      if (
        !audioElement.paused &&
        !audioElement.ended &&
        audioElement.readyState >= HAVE_FUTURE_DATA
      ) {
        setPlaying(true);
      }
    },
    playingState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export async function prepareSpokenCallPcmPlayback(input: {
  readonly text: string;
  readonly settings: SpokenCallSpeechSettings;
  readonly signal: AbortSignal;
  readonly getPcmOutput: () => SpokenCallPcmOutput | null;
  readonly attachAudio: (audio: HTMLAudioElement) => (() => void) | null;
  readonly startStream?: typeof startWebReadAloudStream;
  readonly createAudioFallback?: typeof createWebReadAloudAudioPlayback;
  readonly fetchImpl?: typeof fetch;
}): Promise<SpokenCallSpeechPlayback> {
  if (input.settings.provider === "system") {
    let effectiveSettings = input.settings;
    if (input.settings.localSystemVoiceOnly) {
      const voices = await readBrowserSystemVoices(input.signal);
      input.signal.throwIfAborted();
      const localVoice = selectLocalSystemVoice({
        voices,
        preferredVoiceURI: input.settings.voice,
        language: input.settings.language,
        fallbackLanguage: typeof navigator === "undefined" ? undefined : navigator.language,
      });
      if (!localVoice) {
        throw new Error("No on-device system voice is available in this browser.");
      }
      effectiveSettings = { ...input.settings, voice: localVoice.voiceURI };
    }
    return prepareWebReadAloudPlayback(input.text, effectiveSettings, input.signal);
  }

  const startStream = input.startStream ?? startWebReadAloudStream;
  const createAudioFallback = input.createAudioFallback ?? createWebReadAloudAudioPlayback;
  const speech: StartedWebReadAloud = await startStream(input.text, input.settings, input.signal);
  input.signal.throwIfAborted();
  const openAudio = (url: string, speed: number) =>
    createObservedAudioFallback(
      createAudioFallback,
      { ...speech, url },
      { ...input.settings, speed },
      input.attachAudio,
    );
  const fallback = () => openAudio(speech.url, input.settings.speed);

  const fetchImpl = input.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  const playbackRate = speech.rate(input.settings.speed);
  const output = input.getPcmOutput();
  if (!fetchImpl || Math.abs(playbackRate - 1) >= 1e-6 || !output) {
    return fallback();
  }

  const pcmUrl = new URL(speech.url);
  pcmUrl.searchParams.set("format", "pcm");
  const streamAbort = new AbortController();
  const onPrepareAbort = () => streamAbort.abort();
  input.signal.addEventListener("abort", onPrepareAbort, { once: true });

  try {
    const response = await fetchImpl(pcmUrl.toString(), { signal: streamAbort.signal });
    const sampleRate = Number(response.headers.get("x-audio-sample-rate"));
    if (
      !response.ok ||
      !response.body ||
      !Number.isFinite(sampleRate) ||
      sampleRate < 8_000 ||
      sampleRate > 96_000
    ) {
      void response.body?.cancel().catch(() => undefined);
      return fallback();
    }
    return createStreamingPcmPlayback({
      body: response.body,
      sampleRate,
      streamAbort,
      output,
      speed: input.settings.speed,
      openAudioAt: (seconds, speed) => openAudio(speech.urlAt(seconds), speed),
    });
  } catch (error) {
    if (input.signal.aborted) throw error;
    return fallback();
  } finally {
    input.signal.removeEventListener("abort", onPrepareAbort);
  }
}
