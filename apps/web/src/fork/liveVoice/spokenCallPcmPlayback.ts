import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

import {
  createWebReadAloudAudioPlayback,
  prepareWebReadAloudPlayback,
  startWebReadAloudStream,
  type StartedWebReadAloud,
} from "../../speech/readAloud";

export interface SpokenCallPcmOutput {
  readonly context: AudioContext;
  readonly destination: AudioNode;
}

const INITIAL_LEAD_SECONDS = 0.015;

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
}): SpeechPlayback {
  const { context, destination } = input.output;
  const pendingChunks: Float32Array[] = [];
  const activeSources = new Map<
    AudioBufferSourceNode,
    { readonly startAt: number; readonly duration: number }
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

  const finished = Promise.withResolvers<void>();
  const reader = input.body.getReader();

  const resolveFinished = () => {
    if (settled) return;
    settled = true;
    finished.resolve();
  };

  const rejectFinished = (error: Error) => {
    if (settled) return;
    settled = true;
    finished.reject(error);
  };

  const maybeFinish = () => {
    if (stopped) {
      resolveFinished();
      return;
    }
    if (!started) return;
    if (streamError && activeSources.size === 0) {
      rejectFinished(streamError);
      return;
    }
    if (streamDone && pendingChunks.length === 0 && activeSources.size === 0) {
      resolveFinished();
    }
  };

  const flushScheduled = () => {
    if (!started || stopped) return;
    while (pendingChunks.length > 0) {
      const samples = pendingChunks.shift()!;
      if (samples.length === 0) continue;
      const buffer = context.createBuffer(1, samples.length, input.sampleRate);
      buffer.getChannelData(0).set(samples);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      const now = context.currentTime;
      const startAt = nextStartTime > now ? nextStartTime : now + INITIAL_LEAD_SECONDS;
      const duration = buffer.duration;
      nextStartTime = startAt + duration;
      totalScheduledDuration += duration;
      activeSources.set(source, { startAt, duration });
      source.onended = () => {
        if (activeSources.delete(source)) {
          completedDuration += duration;
        }
        try {
          source.disconnect();
        } catch {}
        maybeFinish();
      };
      source.start(startAt);
    }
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
        await Promise.race([context.resume(), finished.promise]);
      }
      if (stopped) return;
      started = true;
      flushScheduled();
      maybeFinish();
    },
    pause: () => {},
    stop: () => {
      if (stopped) return;
      stopped = true;
      pendingChunks.length = 0;
      input.streamAbort.abort();
      void reader.cancel().catch(() => undefined);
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
      resolveFinished();
    },
    getProgress: () => {
      if (totalScheduledDuration <= 0) {
        return { playedSeconds: 0, totalSeconds: null };
      }
      const now = context.currentTime;
      let activePlayed = 0;
      for (const window of activeSources.values()) {
        if (now > window.startAt) {
          activePlayed += Math.min(window.duration, now - window.startAt);
        }
      }
      const playedSeconds = Math.max(
        0,
        Math.min(totalScheduledDuration, completedDuration + activePlayed),
      );
      return {
        playedSeconds,
        totalSeconds: streamDone ? totalScheduledDuration : null,
      };
    },
    finished: finished.promise,
  };
}

export async function prepareSpokenCallPcmPlayback(input: {
  readonly text: string;
  readonly settings: ReadAloudSettings;
  readonly signal: AbortSignal;
  readonly getPcmOutput: () => SpokenCallPcmOutput | null;
  readonly attachAudio: (audio: HTMLAudioElement) => (() => void) | null;
  readonly startStream?: typeof startWebReadAloudStream;
  readonly createAudioFallback?: typeof createWebReadAloudAudioPlayback;
  readonly fetchImpl?: typeof fetch;
}): Promise<SpeechPlayback> {
  if (input.settings.provider === "system") {
    return prepareWebReadAloudPlayback(input.text, input.settings, input.signal, undefined, {
      attachAudio: input.attachAudio,
    });
  }

  const startStream = input.startStream ?? startWebReadAloudStream;
  const createAudioFallback = input.createAudioFallback ?? createWebReadAloudAudioPlayback;
  const speech: StartedWebReadAloud = await startStream(input.text, input.settings, input.signal);
  input.signal.throwIfAborted();

  const createFallbackPlayback = (): SpeechPlayback => {
    const attached: { context: AudioContext | null } = { context: null };
    const playback = createAudioFallback(speech, input.settings, {
      attachAudio: (audio) => {
        const context = input.getPcmOutput()?.context ?? null;
        const detach = input.attachAudio(audio);
        if (detach !== null) attached.context = context;
        return detach;
      },
    });
    const context = attached.context;
    if (!context) return playback;
    let stopped = false;
    return {
      ...playback,
      play: async () => {
        if (stopped) return;
        if (context.state === "suspended") {
          await Promise.race([context.resume(), playback.finished]);
        }
        if (stopped) return;
        await playback.play();
      },
      stop: () => {
        stopped = true;
        playback.stop();
      },
    };
  };

  const fetchImpl = input.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  const playbackRate = speech.rate(input.settings.speed);
  const output = input.getPcmOutput();
  if (!fetchImpl || Math.abs(playbackRate - 1) >= 1e-6 || !output) {
    return createFallbackPlayback();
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
      return createFallbackPlayback();
    }
    return createStreamingPcmPlayback({
      body: response.body,
      sampleRate,
      streamAbort,
      output,
    });
  } catch (error) {
    if (input.signal.aborted) throw error;
    return createFallbackPlayback();
  } finally {
    input.signal.removeEventListener("abort", onPrepareAbort);
  }
}
