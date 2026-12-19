import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  VOICE_MESSAGE_WS_METHODS,
  type EnvironmentId,
  type VoiceMessageRetryTranscriptionInput,
} from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const retryVoiceMessageTranscriptionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "fork:voice-message:retry-transcription",
  tag: VOICE_MESSAGE_WS_METHODS.retryTranscription,
});

export function retryVoiceMessageTranscription(
  environmentId: EnvironmentId,
  input: VoiceMessageRetryTranscriptionInput,
) {
  return runAtomCommand(
    appAtomRegistry,
    retryVoiceMessageTranscriptionCommand,
    { environmentId, input },
    { reportFailure: false },
  );
}
