import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3SpeechDetector";

/** Silero voice activity detection for the hands-free voice modes. */
@iOS({
  language: "c++",
  implementation: { include: '"HybridT3SpeechDetector.hpp"', className: "HybridT3SpeechDetector" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridT3SpeechDetector.hpp"', className: "HybridT3SpeechDetector" },
})
export declare class T3SpeechDetector extends HybridObject {
  /** `model` is the Silero ONNX file; throws when it is not a supported version. */
  public constructor(model: ArrayBuffer);

  /** Speech probability of the next 512 float32 samples of 16 kHz audio. */
  score(samples: ArrayBuffer): number;
  /** Forgets the audio heard so far. */
  reset(): void;
}
