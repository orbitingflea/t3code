import { useAtomValue } from "@effect/atom-react";
import {
  type ComposerAudioSupport,
  type ComposerVoiceMode,
  resolveComposerVoiceMode,
} from "@t3tools/client-runtime/fork/composer-voice-mode";
import type { LiveVoiceTarget } from "@t3tools/client-runtime/fork/live-voice-session";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { liveVoiceConnectionAtom } from "../../state/voice.ts";
import type { MenuItem } from "../../ui/MenuButton.tsx";
import { liveVoiceSession } from "./liveVoiceSession.ts";
import { useGlobalVoiceInput } from "./voiceSession.ts";

const MODE_ICON = {
  dictation: "mic",
  "live-voice": "waveform",
  "voice-call": "phone",
} as const satisfies Record<ComposerVoiceMode, string>;

/** The composer's one voice button: which of dictation, live voice and voice call it starts. */
export function useComposerVoiceButton(input: {
  readonly target: LiveVoiceTarget;
  /** False where a conversation has no thread to talk to yet. */
  readonly liveAllowed: boolean;
  /** A conversation runs in this thread. */
  readonly liveHere: boolean;
  readonly audioSupport: ComposerAudioSupport;
  readonly canSend: boolean;
  /** Sending resumes without the user doing anything, such as after a send in flight. */
  readonly sendBlockClearsItself: boolean;
  readonly dictation: {
    readonly shown: boolean;
    readonly canStart: boolean;
    readonly active: boolean;
  };
}) {
  const m = useMessages();
  const { target, dictation } = input;
  const connection = useAtomValue(liveVoiceConnectionAtom(target.environmentId));
  const preferredMode = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.composerVoiceMode,
  );
  const { isBusy: microphoneBusy } = useGlobalVoiceInput();
  const acceptsAudio = input.audioSupport === "supported";
  const liveCanStart = connection !== null && acceptsAudio && input.canSend && !microphoneBusy;
  const liveAvailable = liveCanStart || (acceptsAudio && input.sendBlockClearsItself);
  const { effectiveMode, showSwitcher } = resolveComposerVoiceMode({
    preferredMode,
    dictationShown: dictation.shown,
    dictationCanStart: dictation.canStart,
    dictationActive: dictation.active,
    liveVoiceAllowed: input.liveAllowed,
    liveVoiceAvailable: liveAvailable,
    activeLiveMode: null,
  });
  // The bar above the composer hangs up.
  if (effectiveMode === null || input.liveHere) return null;
  if (effectiveMode === "dictation" && !dictation.shown) return null;
  if (!dictation.shown && !liveAvailable) return null;

  const liveUnavailable = liveCanStart
    ? null
    : connection !== null && input.audioSupport === "unsupported-model"
      ? m(msg("Current model does not support audio"))
      : m(msg("Unavailable right now"));
  const items: ReadonlyArray<MenuItem> = [
    {
      id: "dictation",
      title: m(msg("Voice input")),
      subtitle: dictation.shown ? m(msg("Record one message")) : m(msg("Unavailable right now")),
      systemImage: MODE_ICON.dictation,
      group: "",
      on: effectiveMode === "dictation",
      disabled: !dictation.shown,
    },
    {
      id: "live-voice",
      title: m(msg("Live voice")),
      subtitle: liveUnavailable ?? m(msg("Hands-free talk, text replies")),
      systemImage: MODE_ICON["live-voice"],
      group: "",
      on: effectiveMode === "live-voice",
      disabled: liveUnavailable !== null,
    },
    {
      id: "voice-call",
      title: m(msg("Voice call")),
      subtitle: liveUnavailable ?? m(msg("Hands-free talk, spoken replies")),
      systemImage: MODE_ICON["voice-call"],
      group: "",
      on: effectiveMode === "voice-call",
      disabled: liveUnavailable !== null,
    },
  ];
  return {
    mode: effectiveMode,
    icon: MODE_ICON[effectiveMode],
    liveCanStart,
    menu:
      showSwitcher && !dictation.active
        ? {
            items,
            onSelect: (id: string) =>
              void savePreferences({ composerVoiceMode: id as ComposerVoiceMode }),
          }
        : null,
    startLive: () => {
      if (!liveCanStart || effectiveMode === "dictation") return;
      liveVoiceSession.start(target, effectiveMode === "voice-call" ? "spoken" : "text");
    },
  };
}
