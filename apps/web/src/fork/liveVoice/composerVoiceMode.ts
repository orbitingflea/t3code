import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const ComposerVoiceMode = Schema.Literals(["dictation", "live-voice", "voice-call"]);
export type ComposerVoiceMode = typeof ComposerVoiceMode.Type;

export const COMPOSER_VOICE_MODE_STORAGE_KEY = "t3code:fork:composer-voice-mode:v1";
const DEFAULT_COMPOSER_VOICE_MODE: ComposerVoiceMode = "dictation";

export function useComposerVoiceMode() {
  return useLocalStorage(
    COMPOSER_VOICE_MODE_STORAGE_KEY,
    DEFAULT_COMPOSER_VOICE_MODE,
    ComposerVoiceMode,
  );
}

export interface ComposerVoiceModeResolutionInput {
  readonly preferredMode: ComposerVoiceMode;
  readonly dictationShown: boolean;
  readonly dictationCanStart: boolean;
  readonly dictationActive: boolean;
  readonly liveVoiceAllowed: boolean;
  readonly liveVoiceAvailable: boolean;
  readonly activeLiveMode: "live-voice" | "voice-call" | null;
}

export interface ComposerVoiceModeResolution {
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

export function resolveLiveVoiceDisabledReason(input: {
  readonly pendingNewWorktree: boolean;
  readonly acceptsAudio: boolean;
  readonly sendDisabledReason: string | null;
  readonly disabled: boolean;
  readonly threadId: ThreadId | null;
}): string | null {
  if (input.pendingNewWorktree) {
    return "Send a first message to create the worktree first";
  }
  if (!input.acceptsAudio) {
    return "Current model does not support audio";
  }
  if (input.sendDisabledReason !== null) {
    return input.sendDisabledReason;
  }
  if (input.disabled || input.threadId === null) {
    return "Unavailable right now";
  }
  return null;
}
