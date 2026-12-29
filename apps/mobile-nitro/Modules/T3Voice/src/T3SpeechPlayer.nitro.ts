import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3SpeechPlayer";

export interface SpeechProgress {
  readonly positionSeconds: number;
  /** 0 while unknown. */
  readonly durationSeconds: number;
}

/** Plays one piece of a spoken reply during a call. */
@iOS({ language: "swift", implementation: { className: "HybridT3SpeechPlayer" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3SpeechPlayer" } })
export declare class T3SpeechPlayer extends HybridObject {
  public constructor();

  /** Settles once the audio at `url` can start. */
  loadUrl(url: string, rate: number): Promise<void>;
  /** Uses `voice` (platform voice id or name) or the device's voice for `language`, a BCP 47 tag. */
  loadText(text: string, language: string, voice: string, rate: number): Promise<void>;
  /** Settles when the speech ends or stops. `onPlayingState` reports audible playback vs buffering/paused. */
  play(onPlayingState: (playing: boolean) => void): Promise<void>;
  pause(): void;
  setRate(rate: number): void;
  progress(): SpeechProgress;
  stop(): void;
}
