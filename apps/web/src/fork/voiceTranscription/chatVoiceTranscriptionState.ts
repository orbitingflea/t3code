import { createChatVoiceTranscriptionRetry } from "@t3tools/client-runtime/fork/chat-voice-transcription";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export const retryChatVoiceTranscription = createChatVoiceTranscriptionRetry(
  connectionAtomRuntime,
  appAtomRegistry,
);
