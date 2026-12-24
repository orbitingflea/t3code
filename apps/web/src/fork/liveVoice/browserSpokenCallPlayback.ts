import type {
  SpokenCallPlaybackDeps,
  SpokenCallPlaybackSnapshot,
} from "@t3tools/client-runtime/fork/spoken-call-playback";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

import { prepareSpokenCallPcmPlayback, type SpokenCallPcmOutput } from "./spokenCallPcmPlayback";
import { WebRtcEchoCancelledAudioSink } from "./webrtcEchoCancelledPlayback";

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
