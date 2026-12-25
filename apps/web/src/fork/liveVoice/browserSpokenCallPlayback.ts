import type {
  SpokenCallPlaybackDeps,
  SpokenCallPlaybackSnapshot,
} from "@t3tools/client-runtime/fork/spoken-call-playback";
import type { SpokenCallSpeechSettings } from "@t3tools/client-runtime/fork/spoken-call-speech";

import { prepareSpokenCallPcmPlayback } from "./spokenCallPcmPlayback";
import { WebRtcEchoCancelledAudioSink } from "./webrtcEchoCancelledPlayback";

export function createBrowserSpokenCallPlaybackDeps(input: {
  readonly getSettings: () => SpokenCallSpeechSettings;
  readonly onStateChange?: (snapshot: SpokenCallPlaybackSnapshot) => void;
  readonly onError?: (message: string) => void;
}): SpokenCallPlaybackDeps {
  const echoSink = new WebRtcEchoCancelledAudioSink();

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
        getPcmOutput: () => echoSink.getPcmOutput(),
        attachAudio: (audio) => echoSink.attachAudioElement(audio),
      });
    },
    ...(input.onStateChange ? { onStateChange: input.onStateChange } : {}),
    ...(input.onError ? { onError: input.onError } : {}),
    dispose: () => echoSink.dispose(),
  };
}
