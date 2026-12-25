import { createLiveVoiceEnvironmentDeps } from "@t3tools/client-runtime/fork/live-voice-environment";
import {
  LiveVoiceSessionController,
  type LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { createSpokenCallBridge } from "@t3tools/client-runtime/fork/spoken-call-bridge";
import { SpokenCallPlaybackController } from "@t3tools/client-runtime/fork/spoken-call-playback";
import { resolveSpokenCallSpeechSettings } from "@t3tools/client-runtime/fork/spoken-call-speech";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m as mNow } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { randomUUID } from "../../platform/native.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { getNativeVoice, readLiveVoiceConnection, runSpeech } from "../../state/voice.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  createLiveMicrophone,
  createSpeechDetector,
  prepareReplyPlayback,
} from "./liveVoiceAudio.ts";
import { saveUtteranceToDraft, sendVoiceTurn } from "./liveVoiceDelivery.ts";
import { claimLiveMicrophone } from "./microphone.ts";
import { globalVoiceSession } from "./voiceSession.ts";

type AutoMuteReason = "background" | "interrupted";

const autoMuteReasons = new Set<AutoMuteReason>();
let autoMuted = false;

/** Mutes while something else needs the microphone, then restores what the user had. */
function setAutoMute(reason: AutoMuteReason, active: boolean) {
  if (active) autoMuteReasons.add(reason);
  else autoMuteReasons.delete(reason);
  const muted = controller.getSnapshot().phase === "muted";
  if (active && !muted) {
    autoMuted = true;
    controller.toggleMute();
  } else if (!active && autoMuteReasons.size === 0 && autoMuted) {
    autoMuted = false;
    if (muted) controller.toggleMute();
  }
}

function notifyError(message: string) {
  // The call bar already shows the running session's own error.
  if (controller.getSnapshot().error === message) return;
  void showAlert(mNow(msg("Live voice")), message);
}

const connectSpokenCall = createSpokenCallBridge({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  randomUUID,
});

const controller = new LiveVoiceSessionController<LiveVoiceTarget>({
  ...createLiveVoiceEnvironmentDeps({
    connection: readLiveVoiceConnection,
    run: (effect, signal) => runSpeech(effect, signal),
  }),
  randomUUID,
  createVadClient: createSpeechDetector,
  startCapture: createLiveMicrophone((interrupted) => {
    if (interrupted) controller.stopAssistantPlayback();
    setAutoMute("interrupted", interrupted);
  }),
  dispatchVoiceTurn: sendVoiceTurn,
  attachUtteranceToDraft: saveUtteranceToDraft,
  readSelectedText: () => undefined,
  claimMicrophone: async (owner) =>
    voiceInputBlocksSubmission(globalVoiceSession.getSnapshot().state)
      ? null
      : claimLiveMicrophone(owner),
  notifyError,
  translate: mNow,
  systemVoiceEchoCancelled: true,
  readPauseMicWhileSpeaking: () => readPreferences().voiceCallPauseMicWhileSpeaking,
  createSpokenPlayback: ({ environmentId, onStateChange, onError }) =>
    new SpokenCallPlaybackController({
      getSettings: () =>
        resolveSpokenCallSpeechSettings({
          settings: readPreferences().readAloud,
          boundEnvironmentId: environmentId,
        }),
      preparePlayback: prepareReplyPlayback,
      onStateChange,
      onError,
    }),
  connectSpokenCall: ({ target, onPlay, onCancel }) => {
    const bridge = connectSpokenCall({
      environmentId: target.environmentId,
      threadId: target.threadId,
      onPlay: (event) => {
        if (!autoMuteReasons.has("interrupted")) return onPlay(event);
        bridge.reportPlayback({
          utteranceId: event.utteranceId,
          outcome: "interrupted",
          spokenSentenceCount: 0,
          interruptReason: "manual_stop",
        });
      },
      onCancel,
    });
    return bridge;
  },
});

let stopActivity: (() => void) | null = null;

/** Keeps the screen lit and follows the app in and out of the background while a session runs. */
function startActivity() {
  getNativeVoice().setKeepAwake(true);
  const stopAppState = onAppStateChange((state) => {
    if (state === "active") {
      // Android keeps the flag on a window it may have replaced.
      getNativeVoice().setKeepAwake(true);
      setAutoMute("background", false);
    } else if (state === "background" && controller.getSnapshot().mode === "text") {
      if (controller.getSnapshot().phase === "preparing") void controller.hangUp();
      else setAutoMute("background", true);
    }
  });
  return () => {
    stopAppState();
    getNativeVoice().setKeepAwake(false);
    autoMuteReasons.clear();
    autoMuted = false;
  };
}

let activeTarget: LiveVoiceTarget | null = null;
/** Sending needs the thread's data, also after the user leaves the thread or hangs up. */
const releaseThreads: Array<() => void> = [];
controller.subscribe(() => {
  const { phase, target, pendingSends } = controller.getSnapshot();
  const next = phase === "idle" || phase === "error" ? null : target;
  if (next === null && pendingSends === 0) {
    for (const release of releaseThreads.splice(0)) release();
  }
  if (next === activeTarget) return;
  activeTarget = next;
  stopActivity?.();
  stopActivity = next === null ? null : startActivity();
  if (next !== null) {
    releaseThreads.push(appAtomRegistry.mount(environmentThreadDetails.threadAtom(next)));
  }
});

export const liveVoiceSession = {
  subscribe: controller.subscribe,
  getSnapshot: controller.getSnapshot,
  start: (target: LiveVoiceTarget, mode: LiveVoiceReplyMode) =>
    void controller.start(target, { mode }),
  hangUp: () => void controller.hangUp(),
  toggleMute: () => {
    autoMuted = false;
    controller.toggleMute();
  },
  stopReply: () => void controller.stopAssistantPlayback(),
  notifySpeechSettingsChanged: () => controller.notifySpeechSettingsChanged(),
  dismissError: () => controller.dismissError(),
};

export function useLiveVoiceSession() {
  return useSyncExternalStore(liveVoiceSession.subscribe, liveVoiceSession.getSnapshot);
}
