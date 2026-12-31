import {
  ComposerVoiceMode,
  type LiveVoiceFastSupport,
} from "@t3tools/client-runtime/fork/composer-voice-mode";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export const COMPOSER_VOICE_MODE_STORAGE_KEY = "t3code:fork:composer-voice-mode:v1";
const DEFAULT_COMPOSER_VOICE_MODE: ComposerVoiceMode = "dictation";

export function useComposerVoiceMode() {
  return useLocalStorage(
    COMPOSER_VOICE_MODE_STORAGE_KEY,
    DEFAULT_COMPOSER_VOICE_MODE,
    ComposerVoiceMode,
  );
}

export function resolveLiveVoiceFastDisabledReason(support: LiveVoiceFastSupport): string | null {
  switch (support) {
    case "supported":
      return null;
    case "side-chat":
      return "Unavailable in side chats";
    case "subagent":
      return "Unavailable in subagent threads";
    case "unsupported-server":
      return "Update this server to use live voice fast";
    case "no-fast-model":
      return "No fast agent model available";
    case "unavailable":
      return "Unavailable right now";
  }
}

export function resolveLiveVoiceDisabledReason(input: {
  readonly createBlockReason: string | null;
  readonly acceptsAudio: boolean;
  readonly sendDisabledReason: string | null;
  readonly disabled: boolean;
  readonly threadId: ThreadId | null;
}): string | null {
  if (input.createBlockReason !== null) {
    return input.createBlockReason;
  }
  if (!input.acceptsAudio) {
    return "Choose one available model that supports audio";
  }
  if (input.sendDisabledReason !== null) {
    return input.sendDisabledReason;
  }
  if (input.disabled || input.threadId === null) {
    return "Unavailable right now";
  }
  return null;
}

/** Whether live voice can talk in a composer's thread, now or once a passing block clears. */
export function resolveLiveVoiceAvailability(
  input: Parameters<typeof resolveLiveVoiceDisabledReason>[0] & {
    readonly blockClearsItself: boolean;
  },
): { readonly disabledReason: string | null; readonly available: boolean } {
  const disabledReason = resolveLiveVoiceDisabledReason(input);
  return {
    disabledReason,
    available:
      input.acceptsAudio &&
      input.createBlockReason === null &&
      (disabledReason === null || input.blockClearsItself),
  };
}
