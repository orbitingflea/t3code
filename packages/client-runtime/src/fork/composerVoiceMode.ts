import * as Schema from "effect/Schema";

export const ComposerVoiceMode = Schema.Literals(["dictation", "live-voice", "voice-call"]);
export type ComposerVoiceMode = typeof ComposerVoiceMode.Type;

interface ComposerVoiceModeResolutionInput {
  readonly preferredMode: ComposerVoiceMode;
  readonly dictationShown: boolean;
  readonly dictationCanStart: boolean;
  readonly dictationActive: boolean;
  readonly liveVoiceAllowed: boolean;
  readonly liveVoiceCanStart: boolean;
  readonly activeLiveMode: "live-voice" | "voice-call" | null;
}

interface ComposerVoiceModeResolution {
  readonly effectiveMode: ComposerVoiceMode | null;
  readonly showSwitcher: boolean;
  readonly isTemporaryFallback: boolean;
}

/** Picks what the composer's one voice button does now, from the mode the user last chose. */
export function resolveComposerVoiceMode(
  input: ComposerVoiceModeResolutionInput,
): ComposerVoiceModeResolution {
  const showSwitcher = input.liveVoiceAllowed;

  if (input.dictationActive) {
    return {
      effectiveMode: "dictation",
      showSwitcher,
      isTemporaryFallback: input.preferredMode !== "dictation",
    };
  }
  if (input.activeLiveMode !== null) {
    return {
      effectiveMode: input.activeLiveMode,
      showSwitcher,
      isTemporaryFallback: input.preferredMode !== input.activeLiveMode,
    };
  }
  if (!input.dictationShown && !input.liveVoiceAllowed) {
    return {
      effectiveMode: null,
      showSwitcher: false,
      isTemporaryFallback: false,
    };
  }
  if (!input.liveVoiceAllowed) {
    return {
      effectiveMode: "dictation",
      showSwitcher: false,
      isTemporaryFallback: input.preferredMode !== "dictation",
    };
  }
  if (input.preferredMode === "dictation") {
    if (!input.dictationShown) {
      return {
        effectiveMode: "live-voice",
        showSwitcher: true,
        isTemporaryFallback: true,
      };
    }
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
      isTemporaryFallback: false,
    };
  }
  if (!input.liveVoiceCanStart && input.dictationCanStart) {
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
      isTemporaryFallback: true,
    };
  }
  return {
    effectiveMode: input.preferredMode,
    showSwitcher: true,
    isTemporaryFallback: false,
  };
}
