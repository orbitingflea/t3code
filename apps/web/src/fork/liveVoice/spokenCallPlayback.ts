import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import { type ReadAloudSettings, SPEECH_SYNTHESIS_MAX_TEXT } from "@t3tools/contracts/readAloud";
import { splitReadAloudText } from "@t3tools/shared/read-aloud";

import { prepareSpokenCallPcmPlayback, type SpokenCallPcmOutput } from "./spokenCallPcmPlayback";
import { WebRtcEchoCancelledAudioSink } from "./webrtcEchoCancelledPlayback";

export type SpokenCallPlaybackStatus = "idle" | "synthesizing" | "speaking";

export interface SpokenCallPlaybackSnapshot {
  readonly status: SpokenCallPlaybackStatus;
  readonly usesSystemVoice: boolean;
  readonly queuedCount: number;
  readonly error: string | null;
}

export interface SpokenCallPlaybackDeps {
  readonly getSettings: () => ReadAloudSettings;
  readonly preparePlayback: (
    text: string,
    settings: ReadAloudSettings,
    signal: AbortSignal,
  ) => Promise<SpeechPlayback>;
  readonly onStateChange?: (snapshot: SpokenCallPlaybackSnapshot) => void;
  readonly onError?: (message: string) => void;
  readonly dispose?: () => void;
}

interface QueuedSentence {
  readonly id: number;
  readonly text: string;
}

interface PrefetchedPlayback {
  readonly sentenceId: number;
  readonly settingsKey: string;
  readonly usesSystemVoice: boolean;
  readonly abort: AbortController;
  readonly promise: Promise<SpeechPlayback>;
}

const IDLE_PLAYBACK_SNAPSHOT: SpokenCallPlaybackSnapshot = {
  status: "idle",
  usesSystemVoice: false,
  queuedCount: 0,
  error: null,
};

function settingsCacheKey(settings: ReadAloudSettings): string {
  return JSON.stringify([
    settings.provider,
    settings.environmentId,
    settings.model,
    settings.voice,
    settings.speed,
    settings.language,
  ]);
}

export function createBrowserSpokenCallPlaybackDeps(input: {
  readonly getSettings: () => ReadAloudSettings;
  readonly onStateChange?: (snapshot: SpokenCallPlaybackSnapshot) => void;
  readonly onError?: (message: string) => void;
}): SpokenCallPlaybackDeps {
  const echoSink = new WebRtcEchoCancelledAudioSink();
  let directContext: AudioContext | null = null;

  const resolvePcmOutput = (): SpokenCallPcmOutput | null => {
    const aecOutput = echoSink.getPcmOutput();
    if (aecOutput) return aecOutput;
    if (typeof AudioContext === "undefined") return null;
    if (!directContext || directContext.state === "closed") {
      directContext = new AudioContext();
    }
    return { context: directContext, destination: directContext.destination };
  };

  if (input.getSettings().provider !== "system") {
    void echoSink.unlock();
  }
  return {
    getSettings: input.getSettings,
    preparePlayback: async (text, settings, signal) => {
      if (settings.provider !== "system") {
        await echoSink.unlock();
        signal.throwIfAborted();
      }
      return prepareSpokenCallPcmPlayback({
        text,
        settings,
        signal,
        getPcmOutput: resolvePcmOutput,
        attachAudio: (audio) => echoSink.attachAudioElement(audio),
      });
    },
    ...(input.onStateChange ? { onStateChange: input.onStateChange } : {}),
    ...(input.onError ? { onError: input.onError } : {}),
    dispose: () => {
      echoSink.dispose();
      if (directContext && directContext.state !== "closed") {
        void directContext.close().catch(() => undefined);
      }
      directContext = null;
    },
  };
}

/**
 * Streams queued sentences back-to-back with single-sentence lookahead on top of `SpeechPlayback`.
 */
export class SpokenCallPlaybackController {
  private readonly deps: SpokenCallPlaybackDeps;
  private snapshot: SpokenCallPlaybackSnapshot = IDLE_PLAYBACK_SNAPSHOT;
  private readonly queue: QueuedSentence[] = [];
  private nextSentenceId = 1;
  private drainRunning = false;
  private epoch = 0;
  private activeAbort: AbortController | null = null;
  private activePlayback: SpeechPlayback | null = null;
  private activeSpeed: number | null = null;
  private prefetched: PrefetchedPlayback | null = null;
  private disposed = false;

  constructor(deps: SpokenCallPlaybackDeps) {
    this.deps = deps;
  }

  getSnapshot(): SpokenCallPlaybackSnapshot {
    return this.snapshot;
  }

  enqueue(sentences: ReadonlyArray<string>): void {
    if (this.disposed || sentences.length === 0) return;
    const settings = this.deps.getSettings();
    const maxChunkLength = settings.provider === "system" ? undefined : SPEECH_SYNTHESIS_MAX_TEXT;
    let added = false;
    for (const raw of sentences) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      for (const chunk of splitReadAloudText(trimmed, maxChunkLength)) {
        this.queue.push({ id: this.nextSentenceId++, text: chunk });
        added = true;
      }
    }
    if (!added) return;
    this.publish({ ...this.snapshot, queuedCount: this.queue.length });
    if (this.drainRunning) {
      this.maybePrefetchNext();
    } else {
      void this.drain();
    }
  }

  notifySettingsChanged(): void {
    if (this.disposed) return;
    const nextSettings = this.deps.getSettings();
    const nextKey = settingsCacheKey(nextSettings);
    if (this.prefetched && this.prefetched.settingsKey !== nextKey) {
      this.discardPrefetch();
    }
    if (this.activePlayback && this.activeSpeed !== nextSettings.speed) {
      this.activeSpeed = nextSettings.speed;
      this.activePlayback.setSpeed?.(nextSettings.speed);
    }
    if (this.drainRunning && this.snapshot.status === "speaking") {
      this.maybePrefetchNext();
    }
  }

  interrupt(): void {
    this.epoch += 1;
    this.queue.length = 0;
    this.discardPrefetch();
    this.activeAbort?.abort();
    this.activeAbort = null;
    const playback = this.activePlayback;
    this.activePlayback = null;
    this.activeSpeed = null;
    playback?.stop();
    this.publish(IDLE_PLAYBACK_SNAPSHOT);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.interrupt();
    this.deps.dispose?.();
  }

  private discardPrefetch(): void {
    const current = this.prefetched;
    if (!current) return;
    this.prefetched = null;
    current.abort.abort();
    void current.promise.then((playback) => playback.stop()).catch(() => undefined);
  }

  private maybePrefetchNext(): void {
    if (this.disposed || this.prefetched !== null || this.queue.length === 0) return;
    const next = this.queue[0]!;
    const settings = this.deps.getSettings();
    if (settings.provider === "off" || settings.provider === "system") return;

    const abort = new AbortController();
    const promise = this.deps
      .preparePlayback(next.text, settings, abort.signal)
      .then((playback) => {
        // Attach early so an eager media load failure cannot raise an unhandled rejection before play().
        void playback.finished.catch(() => undefined);
        return playback;
      });
    void promise.catch(() => undefined);
    this.prefetched = {
      sentenceId: next.id,
      settingsKey: settingsCacheKey(settings),
      usesSystemVoice: false,
      abort,
      promise,
    };
  }

  private async drain(): Promise<void> {
    if (this.drainRunning || this.disposed) return;
    this.drainRunning = true;
    const runEpoch = this.epoch;

    try {
      while (!this.disposed && runEpoch === this.epoch && this.queue.length > 0) {
        const current = this.queue.shift()!;
        const settings = this.deps.getSettings();
        const currentKey = settingsCacheKey(settings);
        let usesSystemVoice = settings.provider === "system";

        this.publish({
          status: "synthesizing",
          usesSystemVoice,
          queuedCount: this.queue.length,
          error: null,
        });

        let playback: SpeechPlayback;
        try {
          if (
            this.prefetched &&
            this.prefetched.sentenceId === current.id &&
            this.prefetched.settingsKey === currentKey
          ) {
            const prefetched = this.prefetched;
            this.prefetched = null;
            usesSystemVoice = prefetched.usesSystemVoice;
            this.activeAbort = prefetched.abort;
            playback = await prefetched.promise;
          } else {
            this.discardPrefetch();
            const abort = new AbortController();
            this.activeAbort = abort;
            playback = await this.deps.preparePlayback(current.text, settings, abort.signal);
          }
        } catch (error) {
          if (this.disposed || runEpoch !== this.epoch) return;
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : "Could not synthesize voice reply.";
          this.activeAbort = null;
          this.publish({
            status: this.queue.length > 0 ? "synthesizing" : "idle",
            usesSystemVoice: false,
            queuedCount: this.queue.length,
            error: message,
          });
          this.deps.onError?.(message);
          continue;
        }

        if (this.disposed || runEpoch !== this.epoch) {
          playback.stop();
          return;
        }

        this.activeAbort = null;
        this.activePlayback = playback;
        this.activeSpeed = settings.speed;
        this.publish({
          status: "speaking",
          usesSystemVoice,
          queuedCount: this.queue.length,
          error: null,
        });

        this.maybePrefetchNext();

        try {
          void playback.finished.catch(() => undefined);
          await playback.play();
          await playback.finished;
        } catch (error) {
          if (this.disposed || runEpoch !== this.epoch) return;
          const message =
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : "Could not play voice reply.";
          this.deps.onError?.(message);
          this.publish({
            status: this.queue.length > 0 ? "synthesizing" : "idle",
            usesSystemVoice: false,
            queuedCount: this.queue.length,
            error: message,
          });
        } finally {
          if (this.activePlayback === playback) {
            this.activePlayback = null;
            this.activeSpeed = null;
          }
          playback.stop();
        }
      }
    } finally {
      this.drainRunning = false;
      if (!this.disposed && this.queue.length > 0) {
        // Sentences enqueued after an interrupt while the prior drain was settling must resume now.
        void this.drain();
      } else if (!this.disposed && runEpoch === this.epoch && this.queue.length === 0) {
        this.publish({
          status: "idle",
          usesSystemVoice: false,
          queuedCount: 0,
          error: this.snapshot.error,
        });
      }
    }
  }

  private publish(next: SpokenCallPlaybackSnapshot): void {
    if (
      this.snapshot.status === next.status &&
      this.snapshot.usesSystemVoice === next.usesSystemVoice &&
      this.snapshot.queuedCount === next.queuedCount &&
      this.snapshot.error === next.error
    ) {
      return;
    }
    this.snapshot = next;
    this.deps.onStateChange?.(next);
  }
}
