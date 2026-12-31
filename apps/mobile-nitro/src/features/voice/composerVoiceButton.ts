import { useAtomValue } from "@effect/atom-react";
import {
  type ComposerAudioSupport,
  type ComposerVoiceMode,
  isComposerVoiceMode,
  type LiveVoiceFastSupport,
  liveVoiceStartOptionsForMode,
  resolveComposerVoiceMode,
} from "@t3tools/client-runtime/fork/composer-voice-mode";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { liveVoiceConnectionAtom } from "../../state/voice.ts";
import type { MenuItem } from "../../ui/MenuButton.tsx";
import type { ComposerVoiceTarget } from "./liveVoiceDelivery.ts";
import { liveVoiceSession } from "./liveVoiceSession.ts";
import { useGlobalVoiceInput } from "./voiceSession.ts";

const MODE_ICON = {
  dictation: "mic",
  "live-voice": "waveform",
  "live-voice-fast": "bolt",
  "voice-call": "phone",
} as const satisfies Record<ComposerVoiceMode, string>;

/** The composer's one voice button: which of dictation, live voice, live voice fast and voice call it starts. */
export function useComposerVoiceButton(input: {
  readonly target: ComposerVoiceTarget;
  /** A conversation runs in this thread. */
  readonly liveHere: boolean;
  readonly audioSupport: ComposerAudioSupport;
  readonly fastSupport: LiveVoiceFastSupport;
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
  const fastSupported = input.fastSupport === "supported";
  const liveCanStart = connection !== null && acceptsAudio && input.canSend && !microphoneBusy;
  const liveAvailable = liveCanStart || (acceptsAudio && input.sendBlockClearsItself);
  const liveFastAvailable = liveAvailable && fastSupported;
  const { effectiveMode, showSwitcher } = resolveComposerVoiceMode({
    preferredMode,
    dictationShown: dictation.shown,
    dictationCanStart: dictation.canStart,
    dictationActive: dictation.active,
    liveVoiceAllowed: true,
    liveVoiceAvailable: liveAvailable,
    liveVoiceFastAvailable: liveFastAvailable,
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
  const fastUnavailable =
    liveUnavailable ??
    (input.fastSupport === "side-chat"
      ? m(msg("Unavailable in side chats"))
      : input.fastSupport === "subagent"
        ? m(msg("Unavailable in subagent threads"))
        : input.fastSupport === "unsupported-server"
          ? m(msg("Update this server to use live voice fast"))
          : input.fastSupport === "no-fast-model"
            ? m(msg("No fast agent model available"))
            : input.fastSupport === "unavailable"
              ? m(msg("Unavailable right now"))
              : null);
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
      id: "live-voice-fast",
      title: m(msg("Live voice fast")),
      subtitle: fastUnavailable ?? m(msg("Hands-free talk, fast text replies")),
      systemImage: MODE_ICON["live-voice-fast"],
      group: "",
      on: effectiveMode === "live-voice-fast",
      disabled: fastUnavailable !== null,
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
  const effectiveLiveCanStart =
    effectiveMode === "live-voice-fast" ? liveCanStart && fastSupported : liveCanStart;
  return {
    mode: effectiveMode,
    icon: MODE_ICON[effectiveMode],
    liveCanStart: effectiveLiveCanStart,
    menu:
      showSwitcher && !dictation.active
        ? {
            items,
            onSelect: (id: string) => {
              if (isComposerVoiceMode(id)) {
                void savePreferences({ composerVoiceMode: id });
              }
            },
          }
        : null,
    startLive: () => {
      if (!effectiveLiveCanStart || effectiveMode === "dictation") return;
      liveVoiceSession.start(target, liveVoiceStartOptionsForMode(effectiveMode));
    },
  };
}
