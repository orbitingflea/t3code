import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { getMessages } from "gt-react";
import { prepareReadAloudMath } from "./readAloudMath";
import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  createSystemSpeech,
  isAppleWebKit,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import { readPreparedConnection } from "../state/session";
import { canCapturePlayback, playbackLevels } from "./playbackLevels";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
): SpeechPlayback {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  const systemVoice = speechSynthesis.getVoices().find((entry) => entry.voiceURI === voice) ?? null;
  // Chrome drops the events of an utterance nothing refers to.
  const utterances: SpeechSynthesisUtterance[] = [];
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([voice, language]),
    speakPiece: (piece, { onWord, onDone, onError }) => {
      const utterance = new SpeechSynthesisUtterance(piece);
      utterance.rate = isAppleWebKit(navigator.userAgent) ? appleSystemSpeechRate(speed) : speed;
      if (language !== "auto") utterance.lang = language;
      utterance.voice = systemVoice;
      utterance.onend = onDone;
      utterance.onerror = () =>
        onError(new Error("The system voice could not read this response."));
      // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
      utterance.onboundary = (event) => {
        if (event.name === "word") onWord(event.charIndex);
      };
      utterances.push(utterance);
      speechSynthesis.speak(utterance);
    },
  });
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
  utterance.onend = done;
  utterance.onerror = () => reject(new Error("The system voice could not read this response."));
  const listeners = new Set<(word: SpokenWord | null) => void>();
  let spokenLength = 0;
  // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
  utterance.onboundary = (event) => {
    if (event.name !== "word") return;
    spokenLength = event.charIndex + event.charLength;
    const word = spokenWordAt(text, event.charIndex);
    for (const listener of listeners) listener(word);
  };
=======
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
  let started = false;
  return {
    play: async () => {
      speechSynthesis.resume();
      if (started) return;
      started = true;
      speech.speak();
    },
    pause: () => speechSynthesis.pause(),
    stop: () => {
      speech.interrupt();
      speechSynthesis.cancel();
      utterances.length = 0;
      speech.finish();
    },
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
    // Boundaries give a place in the text, not a time, so both values count characters.
    getProgress: () => ({
      playedSeconds: spokenLength,
      totalSeconds: text.replace(/[^\p{L}\p{N}]+$/u, "").length,
    }),
=======
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
  };
}

// Each one moves the media clock or starts or stops it.
const CLOCK_EVENTS = ["play", "playing", "pause", "seeked", "ratechange", "waiting"] as const;

const environmentReadAloud = createEnvironmentReadAloud({
  connection: readPreparedConnection,
  run: (effect, signal) => runEnvironmentSpeech(effect, signal && { signal }),
});

export const warmReadAloud = environmentReadAloud.warm;

// WebKit grants playback to the element touched by the gesture. Start it with one silent
// WAV sample while the click is still active, then reuse it for each generated chunk.
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
let speechAudio: HTMLAudioElement | undefined;

function primeAudio() {
  const audio = (speechAudio ??= new Audio());
  if (audio.onended || canCapturePlayback(audio)) return;
  audio.src = SILENT_WAV;
  void audio.play().catch(() => {});
}

export type StartedWebReadAloud = Awaited<ReturnType<typeof environmentReadAloud.start>>;

export const startWebReadAloudStream = environmentReadAloud.start;

export function createWebReadAloudAudioPlayback(
  speech: StartedWebReadAloud,
  settings: ReadAloudSettings,
  options?: {
    readonly attachAudio?: (audio: HTMLAudioElement) => (() => void) | null;
  },
): SpeechPlayback {
  const audio = options?.attachAudio ? new Audio() : (speechAudio ??= new Audio());
  // CORS mode, like the environment's API requests, so the waveform can read what plays.
  audio.crossOrigin = "anonymous";
  audio.src = speech.url;
  audio.defaultPlaybackRate = audio.playbackRate = speech.rate(settings.speed);
  let detachAudio = options?.attachAudio?.(audio) ?? null;
  const releaseAttachedAudio = () => {
    const detach = detachAudio;
    detachAudio = null;
    detach?.();
  };
  // Where in the speech the element's audio starts, once a seek opened it again.
  let opensAt = 0;
  let done: () => void = () => {};
  const onEnded = () => {
    releaseAttachedAudio();
    done();
  };
  const finished = new Promise<void>((resolve, reject) => {
    done = resolve;
    audio.onended = onEnded;
    audio.onerror = () => {
      releaseAttachedAudio();
      reject(new Error("Could not play the generated speech."));
    };
  });
  let timed: ReturnType<typeof speech.timedWords> | null = null;
  // Safari cannot capture the audio element's output, so the meter follows the loudness the
  // environment measured instead.
  const measured = !canCapturePlayback(audio);
  const timedWords = () => {
    if (timed) return timed;
    const created = speech.timedWords(
      () => ({
        seconds: opensAt + audio.currentTime,
        rate: audio.playbackRate,
        playing: !audio.paused,
      }),
      measured,
    );
    for (const type of CLOCK_EVENTS) audio.addEventListener(type, created.refresh);
    return (timed = created);
  };
  return {
    play: () => audio.play(),
    pause: () => audio.pause(),
    stop: () => {
      if (timed) for (const type of CLOCK_EVENTS) audio.removeEventListener(type, timed.refresh);
      timed?.stop();
      releaseAttachedAudio();
      done();
      if (audio.onended !== onEnded) return;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    },
    finished,
    words: (listener) => timedWords().subscribe(listener),
    seek: (at) => {
      const seconds = timed?.secondsAt(at);
      if (seconds === undefined) return false;
      if (seekable(audio, seconds - opensAt)) audio.currentTime = seconds - opensAt;
      else {
        // A live stream ignores seeks beyond what the browser can seek; the environment opens
        // the audio there instead.
        const playing = !audio.paused;
        opensAt = seconds;
        audio.src = speech.urlAt(seconds);
        if (playing) void audio.play().catch(() => {});
      }
      timed?.refresh();
      return true;
    },
    setSpeed: (speed) => {
      audio.defaultPlaybackRate = audio.playbackRate = speech.rate(speed);
      timed?.refresh();
    },
    getProgress: () => ({
      playedSeconds: Number.isFinite(audio.currentTime) ? opensAt + audio.currentTime : 0,
      totalSeconds:
        Number.isFinite(audio.duration) && audio.duration > 0 ? opensAt + audio.duration : null,
    }),
    levels: (listener) =>
      measured ? timedWords().followLevels(listener) : playbackLevels(audio, listener),
  };
}

export async function prepareWebReadAloudPlayback(
  text: string,
  settings: ReadAloudSettings,
  signal: AbortSignal,
  from?: number,
): Promise<SpeechPlayback> {
  if (settings.provider === "system")
    return systemPlayback(text, settings.voice, settings.speed, settings.language);
  const speech = await startWebReadAloudStream(text, settings, signal, from);
  return createWebReadAloudAudioPlayback(speech, settings);
}

export const readAloudController = createReadAloudController(
  prepareWebReadAloudPlayback,
  getMessages,
  prepareReadAloudMath,
  { primeAudio },
);

function seekable(audio: HTMLAudioElement, seconds: number) {
  for (let index = 0; index < audio.seekable.length; index++)
    if (audio.seekable.start(index) <= seconds && seconds <= audio.seekable.end(index)) return true;
  return false;
}
