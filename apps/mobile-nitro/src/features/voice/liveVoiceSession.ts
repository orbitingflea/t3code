import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createLiveVoiceEnvironmentDeps } from "@t3tools/client-runtime/fork/live-voice-environment";
import {
  isLiveVoiceActiveIn,
  LiveVoiceSessionController,
  type LiveVoiceSessionStartOptions,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { createSpokenCallBridge } from "@t3tools/client-runtime/fork/spoken-call-bridge";
import { SpokenCallPlaybackController } from "@t3tools/client-runtime/fork/spoken-call-playback";
import { resolveSpokenCallSpeechSettings } from "@t3tools/client-runtime/fork/spoken-call-speech";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m as mNow } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { randomUUID } from "../../platform/native.ts";
import { newChatSent, newChatStarted } from "../../state/newChat.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { getNativeVoice, readLiveVoiceConnection, runSpeech } from "../../state/voice.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  createLiveMicrophone,
  createSpeechDetector,
  prepareReplyPlayback,
} from "./liveVoiceAudio.ts";
import {
  type ComposerVoiceTarget,
  saveUtteranceToDraft,
  sendVoiceTurn,
} from "./liveVoiceDelivery.ts";
import { readChatScreen } from "./chatScreen.ts";
import { claimLiveMicrophone } from "./microphone.ts";
import { globalVoiceSession } from "./voiceSession.ts";

let interrupted = false;
let autoMuted = false;

/** Mutes while something else needs the microphone, then restores what the user had. */
function setInterrupted(next: boolean) {
  interrupted = next;
  const muted = controller.getSnapshot().phase === "muted";
  if (interrupted && !muted) {
    autoMuted = true;
    controller.toggleMute();
  } else if (!interrupted && autoMuted) {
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

const controller = new LiveVoiceSessionController<ComposerVoiceTarget>({
  ...createLiveVoiceEnvironmentDeps({
    connection: readLiveVoiceConnection,
    run: (effect, signal) => runSpeech(effect, signal),
  }),
  randomUUID,
  createVadClient: createSpeechDetector,
  startCapture: createLiveMicrophone((next) => {
    if (next) controller.stopAssistantPlayback();
    setInterrupted(next);
  }),
  dispatchVoiceTurn: sendVoiceTurn,
  attachUtteranceToDraft: saveUtteranceToDraft,
  readScreen: readChatScreen,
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
          serverDefault:
            appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))
              ?.defaultSpeechSynthesis ?? null,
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
        if (!interrupted) return onPlay(event);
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

/** Keeps the screen lit while a session runs. */
function startActivity() {
  getNativeVoice().setKeepAwake(true);
  const stopAppState = onAppStateChange((state) => {
    if (state === "active") {
      // Android keeps the flag on a window it may have replaced.
      getNativeVoice().setKeepAwake(true);
    }
  });
  return () => {
    stopAppState();
    getNativeVoice().setKeepAwake(false);
    interrupted = false;
    autoMuted = false;
  };
}

/** Sending needs the thread's data, also after the user leaves the thread or hangs up. */
const heldThreads = new Map<string, () => void>();
let runningMoves = 0;

function holdLiveThread() {
  const { phase, target, pendingSends } = controller.getSnapshot();
  const live =
    phase === "idle" ||
    phase === "error" ||
    // Asking the server for a thread it does not have yet retries without end.
    (target?.startThread !== undefined && !newChatStarted(target))
      ? null
      : target;
  const liveKey = live === null ? null : scopedThreadKey(live);
  if (live !== null && liveKey !== null && !heldThreads.has(liveKey)) {
    heldThreads.set(liveKey, appAtomRegistry.mount(environmentThreadDetails.threadAtom(live)));
  }
  if (pendingSends > 0 || runningMoves > 0) return;
  for (const [key, release] of heldThreads) {
    if (key === liveKey) continue;
    heldThreads.delete(key);
    release();
  }
}

const openNewChats = new Set<ScopedThreadRef>();

/** Hangs up once the new chat it talks to closed before its first message. */
async function hangUpClosedNewChat() {
  const isClosed = () => {
    const snapshot = controller.getSnapshot();
    const { target } = snapshot;
    return (
      target?.startThread !== undefined &&
      isLiveVoiceActiveIn(snapshot, target.environmentId, target.threadId) &&
      !newChatStarted(target) &&
      ![...openNewChats].some((ref) =>
        isLiveVoiceActiveIn(snapshot, ref.environmentId, ref.threadId),
      )
    );
  };
  const { target } = controller.getSnapshot();
  if (target === null || !isClosed()) return;
  await newChatSent(target.threadId);
  if (isClosed()) await controller.hangUp();
}

controller.subscribe(() => {
  const { phase } = controller.getSnapshot();
  const running = phase !== "idle" && phase !== "error";
  if (running) stopActivity ??= startActivity();
  else {
    stopActivity?.();
    stopActivity = null;
  }
  holdLiveThread();
  // Live voice returns to the chat it left when the next machine cannot take it.
  void hangUpClosedNewChat();
});

/** Moves live voice to the thread the user turned to; a voice call stays with its own. */
async function retarget(target: ComposerVoiceTarget) {
  runningMoves += 1;
  try {
    await controller.retarget(target);
  } finally {
    runningMoves -= 1;
    holdLiveThread();
  }
}

export const liveVoiceSession = {
  subscribe: controller.subscribe,
  getSnapshot: controller.getSnapshot,
  start: (
    target: ComposerVoiceTarget,
    options: LiveVoiceReplyMode | LiveVoiceSessionStartOptions,
  ) => {
    interrupted = false;
    autoMuted = false;
    void controller.start(target, typeof options === "string" ? { mode: options } : options);
  },
  retarget: (target: ComposerVoiceTarget) => void retarget(target),
  /** Lets live voice talk to a new chat that has no thread yet, until the returned function runs. */
  openNewChat: (ref: ScopedThreadRef) => {
    openNewChats.add(ref);
    return () => {
      openNewChats.delete(ref);
      void hangUpClosedNewChat();
    };
  },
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
