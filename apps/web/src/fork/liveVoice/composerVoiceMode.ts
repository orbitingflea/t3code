import { ComposerVoiceMode } from "@t3tools/client-runtime/fork/composer-voice-mode";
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
