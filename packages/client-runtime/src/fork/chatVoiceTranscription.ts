import {
  type ChatAttachment,
  type EnvironmentId,
  type OrchestrationMessageContext,
  type RetryChatVoiceTranscriptionInput,
  VOICE_TRANSCRIPTION_WS_METHODS,
  type VoiceMessageTranscripts,
} from "@t3tools/contracts";
import { completedVoiceMessageText } from "@t3tools/shared/fork/voiceTranscription";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "../state/runtime.ts";
import { withoutVoiceReferences } from "../userMessage.ts";

/** Builds an app's Retry action for a failed chat voice transcript. */
export function createChatVoiceTranscriptionRetry<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
) {
  const command = createEnvironmentRpcCommand(runtime, {
    label: "fork:voice-transcription:retry-chat-message",
    tag: VOICE_TRANSCRIPTION_WS_METHODS.retryChatMessage,
  });
  return (environmentId: EnvironmentId, input: RetryChatVoiceTranscriptionInput) =>
    runAtomCommand(registry, command, { environmentId, input }, { reportFailure: false });
}

/** A user message as words: finished transcripts stand in for their recordings. */
export function voiceMessageDisplayText(input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
}): string {
  return withoutVoiceReferences(completedVoiceMessageText(input), input.context, input.attachments);
}
