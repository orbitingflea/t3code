import type {
  LiveVoiceDetector,
  LiveVoiceSessionDeps,
} from "@t3tools/client-runtime/fork/live-voice-session";
import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { T3LiveAudio, T3SpeechDetector, T3SpeechPlayer } from "app-t3voice";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m as mNow } from "../../i18n/messages.ts";
import { readLiveVoiceConnection, runSpeech } from "../../state/voice.ts";
import {
  liveMicrophoneSettled,
  normalizeDecibels,
  requestMicrophonePermission,
  selectMicrophone,
  trackLiveMicrophone,
} from "./microphone.ts";

const FRAME_SAMPLES = 512;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Cuts captured audio into the detector's frames and scores each as it fills. */
export const createSpeechDetector: LiveVoiceSessionDeps["createVadClient"] = async ({
  modelBytes,
  onFrames,
  onError,
}) => {
  const detector = new T3SpeechDetector(new Uint8Array(modelBytes).buffer);
  let frame = new Float32Array(FRAME_SAMPLES);
  let filled = 0;
  let disposed = false;

  const scoreFrame = () => {
    const pcm = filled === FRAME_SAMPLES ? frame : frame.slice(0, filled);
    const speechProbability = detector.score(frame.buffer);
    frame = new Float32Array(FRAME_SAMPLES);
    filled = 0;
    return { pcm, speechProbability };
  };
  const report = (score: () => Parameters<typeof onFrames>[0]) => {
    if (disposed) return;
    try {
      const frames = score();
      if (frames.length > 0) onFrames(frames);
    } catch (error) {
      onError(errorMessage(error));
    }
  };

  return {
    feedPcm: (pcm) =>
      report(() => {
        const frames = [];
        for (let offset = 0; offset < pcm.length;) {
          const count = Math.min(FRAME_SAMPLES - filled, pcm.length - offset);
          frame.set(pcm.subarray(offset, offset + count), filled);
          filled += count;
          offset += count;
          if (filled === FRAME_SAMPLES) frames.push(scoreFrame());
        }
        return frames;
      }),
    flush: async () => report(() => (filled > 0 ? [scoreFrame()] : [])),
    reset: () => {
      if (disposed) return;
      filled = 0;
      frame.fill(0);
      detector.reset();
    },
    dispose: () => {
      disposed = true;
    },
  } satisfies LiveVoiceDetector;
};

function levelOf(pcm: Float32Array): number {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  return normalizeDecibels(10 * Math.log10(sum / Math.max(1, pcm.length)));
}

export function createLiveMicrophone(
  onInterrupted: (interrupted: boolean) => void,
): LiveVoiceSessionDeps["startCapture"] {
  return async ({ mode, signal, onPcm, onLevel, onError }) => {
    const { granted } = await requestMicrophonePermission();
    signal.throwIfAborted();
    if (!granted) {
      throw new Error(mNow(msg("Allow microphone access in Settings to talk hands-free.")));
    }
    await liveMicrophoneSettled();
    signal.throwIfAborted();
    const microphone = await selectMicrophone();
    signal.throwIfAborted();

    const audio = new T3LiveAudio();
    const opening = audio
      .start(
        {
          call: mode === "spoken",
          ...microphone,
          notificationTitle: mode === "spoken" ? mNow(msg("Voice call")) : mNow(msg("Live voice")),
          notificationText: mNow(msg("Listening for your voice")),
        },
        (samples) => {
          const pcm = new Float32Array(samples);
          onLevel(levelOf(pcm));
          onPcm(pcm);
        },
        onInterrupted,
        () =>
          onError({ message: mNow(msg("The microphone stopped. Start again to keep talking.")) }),
      )
      .then(() => (signal.aborted ? audio.stop() : undefined));
    trackLiveMicrophone(opening);
    await opening;
    signal.throwIfAborted();
    const stop = () => {
      const closing = audio.stop();
      trackLiveMicrophone(closing);
      return closing;
    };
    return {
      start: () => audio.setPaused(false),
      pause: () => audio.setPaused(true),
      stop,
      dispose: () => void stop().catch(() => undefined),
    };
  };
}

const environmentReadAloud = createEnvironmentReadAloud({
  connection: readLiveVoiceConnection,
  run: (effect, signal) => runSpeech(effect, signal),
});

/** Loads one piece of a spoken reply into a native player that shares the call's audio route. */
export async function prepareReplyPlayback(
  text: string,
  settings: ReadAloudSettings,
  signal: AbortSignal,
): Promise<SpeechPlayback> {
  const player = new T3SpeechPlayer();
  signal.addEventListener("abort", () => player.stop());
  let rate: (speed: number) => number;
  if (settings.provider === "system") {
    rate = Platform.OS === "ios" ? appleSystemSpeechRate : (speed) => speed;
    await player.loadText(
      text,
      settings.language === "auto" ? "" : settings.language,
      rate(settings.speed),
    );
  } else {
    const speech = await environmentReadAloud.start(text, settings, signal);
    signal.throwIfAborted();
    rate = speech.rate;
    await player.loadUrl(speech.url, rate(settings.speed));
  }
  signal.throwIfAborted();
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const finished = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return {
    finished,
    play: async () => void player.play().then(resolve, reject),
    pause: () => player.pause(),
    stop: () => {
      player.stop();
      resolve();
    },
    setSpeed: (speed) => player.setRate(rate(speed)),
    getProgress: () => {
      const { positionSeconds, durationSeconds } = player.progress();
      return { playedSeconds: positionSeconds, totalSeconds: durationSeconds || null };
    },
  };
}
