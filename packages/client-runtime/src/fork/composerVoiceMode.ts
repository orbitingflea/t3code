import * as Schema from "effect/Schema";

export const ComposerVoiceMode = Schema.Literals(["dictation", "live-voice", "voice-call"]);
export type ComposerVoiceMode = typeof ComposerVoiceMode.Type;

interface ComposerVoiceModeResolutionInput {
  readonly preferredMode: ComposerVoiceMode;
  readonly dictationShown: boolean;
  readonly dictationCanStart: boolean;
  readonly dictationActive: boolean;
  readonly liveVoiceAllowed: boolean;
  readonly liveVoiceAvailable: boolean;
  readonly activeLiveMode: "live-voice" | "voice-call" | null;
}

interface ComposerVoiceModeResolution {
  readonly effectiveMode: ComposerVoiceMode | null;
  readonly showSwitcher: boolean;
}

export function resolveComposerVoiceMode(
  input: ComposerVoiceModeResolutionInput,
): ComposerVoiceModeResolution {
  const showSwitcher = input.liveVoiceAllowed;

  if (input.dictationActive) {
    return {
      effectiveMode: "dictation",
      showSwitcher,
    };
  }
  if (!input.liveVoiceAllowed) {
    if (input.dictationShown) {
      return {
        effectiveMode: "dictation",
        showSwitcher: false,
      };
    }
    if (input.activeLiveMode !== null) {
      return {
        effectiveMode: input.activeLiveMode,
        showSwitcher: false,
      };
    }
    return {
      effectiveMode: null,
      showSwitcher: false,
    };
  }
  if (input.preferredMode === "dictation") {
    if (!input.dictationShown) {
      return {
        effectiveMode: input.activeLiveMode ?? "live-voice",
        showSwitcher: true,
      };
    }
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
    };
  }
  if (input.activeLiveMode === input.preferredMode) {
    return {
      effectiveMode: input.preferredMode,
      showSwitcher: true,
    };
  }
  if (!input.liveVoiceAvailable && input.dictationCanStart) {
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
    };
  }
  return {
    effectiveMode: input.preferredMode,
    showSwitcher: true,
  };
}
