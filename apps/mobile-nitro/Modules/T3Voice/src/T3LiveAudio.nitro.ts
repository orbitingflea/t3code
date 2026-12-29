import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3LiveAudio";

export interface LiveAudioOptions {
  /** Replies play aloud: takes the phone's audio over from other apps, as a phone call does. */
  readonly call: boolean;
  /** The microphone's `VoiceAudioInput.uid`; empty for the system's choice. */
  readonly inputUid: string;
  /** Android 11 and older always play a call's replies through a wired headset or the loudspeaker. */
  readonly allowBluetooth: boolean;
  /** Android's ongoing notification while the microphone keeps the app running. */
  readonly notificationTitle: string;
  readonly notificationText: string;
}

/**
 * The open microphone of a hands-free voice session, without the echo of what the phone plays. It
 * keeps running while the app is in the background or the screen is off.
 */
@iOS({ language: "swift", implementation: { className: "HybridT3LiveAudio" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3LiveAudio" } })
export declare class T3LiveAudio extends HybridObject {
  public constructor();

  /**
   * `onPcm` receives float32 samples, 16 kHz mono. `onInterrupted` reports another app, such as a
   * phone call, taking the audio (true) and giving it back (false). `onEnded` means the audio
   * stopped for good.
   */
  start(
    options: LiveAudioOptions,
    onPcm: (samples: ArrayBuffer) => void,
    onInterrupted: (interrupted: boolean) => void,
    onEnded: () => void,
  ): Promise<void>;
  /** Drops the microphone's audio while true, and closes the microphone unless `call` is set. */
  setPaused(paused: boolean): void;
  /** Settles after the last audio reached `onPcm`. */
  stop(): Promise<void>;
}
