import {
  VOICE_TRANSCRIPTION_WS_METHODS,
  type EnvironmentId,
  type RetryChatVoiceTranscriptionInput,
} from "@t3tools/contracts";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const retryChatVoiceTranscriptionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:voice-transcription:retry-chat-message",
  tag: VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage,
});

export function retryChatVoiceTranscription(
  environmentId: EnvironmentId,
  input: RetryChatVoiceTranscriptionInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    retryChatVoiceTranscriptionCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}
