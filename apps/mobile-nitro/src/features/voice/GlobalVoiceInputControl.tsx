import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { hideVoicePill, showVoicePill } from "../../ui/uikit.ts";
import { useLiveVoiceTargetFocused } from "./liveVoiceFollow.ts";
import { liveVoiceSession, useLiveVoiceSession } from "./liveVoiceSession.ts";
import { liveVoiceStatusLabel } from "./liveVoiceStatus.ts";
import { formatVoiceElapsed, resolveVoiceComposerPresentation } from "./voiceInputPresentation.ts";
import { useGlobalVoiceInput } from "./voiceSession.ts";

type VoicePill = Parameters<typeof showVoicePill>[0];

const nothing = () => {};

/** Dictation that is active or failed away from the composer that started it. */
function useDictationPill(): VoicePill | null {
  const voice = useGlobalVoiceInput();
  const m = useMessages();
  const presentation = resolveVoiceComposerPresentation(voice.state, m);
  // The hook returns a new object on every level update; the session behind it never changes.
  const { session } = voice;
  if (
    presentation.statusLabel === null ||
    (voice.ownerKey !== null && voice.focusedOwners.has(voice.ownerKey))
  ) {
    return null;
  }
  const { phase } = voice.state;
  const openSettings = phase === "error" && voice.state.errorAction === "settings";
  return {
    phase,
    label: voice.label ?? m(msg({ context: "noun, the draft being dictated into" })`Draft`),
    statusLabel:
      voice.rawAudio && phase === "transcribing" ? m(msg("Saving…")) : presentation.statusLabel,
    elapsedText: formatVoiceElapsed(voice.elapsedSeconds),
    retryable:
      phase === "error" &&
      voice.state.errorCode !== "no-speech" &&
      (openSettings || voice.canRetry),
    onCancel: () => session.cancel(),
    onStop: () => session.stop(),
    onRetry: () => {
      if (openSettings) {
        session.cancel();
        t3Platform().openAppSettings();
        return;
      }
      void session.retry();
    },
  };
}

/** A live voice conversation whose thread is off screen; its cancel button hangs up. */
function useLiveVoicePill(): VoicePill | null {
  const snapshot = useLiveVoiceSession();
  const { target, phase } = snapshot;
  const targetFocused = useLiveVoiceTargetFocused(target?.ownerKey ?? null);
  const m = useMessages();
  if (phase === "idle" || snapshot.hangingUp || target === null || targetFocused) {
    return null;
  }
  const failed = phase === "error";
  return {
    phase: failed ? "error" : "call",
    label: target.label,
    statusLabel: liveVoiceStatusLabel(snapshot, m),
    elapsedText: "",
    retryable: false,
    onCancel: failed ? liveVoiceSession.dismissError : liveVoiceSession.hangUp,
    onStop: nothing,
    onRetry: nothing,
  };
}

/**
 * Mirrors apps/mobile's GlobalVoiceInputControl: renders a floating edge-docked pill above all
 * tabs, pushed screens, and sheets while the microphone is used away from the composer that
 * started it. Does zero native work while idle or while that composer is focused.
 */
export function GlobalVoiceInputControl() {
  const dictation = useDictationPill();
  const live = useLiveVoicePill();
  const pill = dictation ?? live;
  const shownRef = useRef(false);
  const latestPill = useRef(pill);
  useLayoutEffect(() => {
    latestPill.current = pill;
  });
  const key =
    pill === null
      ? null
      : JSON.stringify([
          pill.phase,
          pill.label,
          pill.statusLabel,
          pill.elapsedText,
          pill.retryable,
        ]);

  useEffect(() => {
    const shown = latestPill.current;
    if (key === null || shown === null) {
      if (shownRef.current) {
        shownRef.current = false;
        hideVoicePill();
      }
      return;
    }
    shownRef.current = true;
    showVoicePill({
      ...shown,
      onCancel: () => latestPill.current?.onCancel(),
      onStop: () => latestPill.current?.onStop(),
      onRetry: () => latestPill.current?.onRetry(),
    });
  }, [key]);

  useEffect(
    () => () => {
      if (shownRef.current) {
        shownRef.current = false;
        hideVoicePill();
      }
    },
    [],
  );
  return null;
}
