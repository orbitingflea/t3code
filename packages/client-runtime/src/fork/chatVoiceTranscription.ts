import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  type RetryChatVoiceTranscriptionInput,
  VOICE_TRANSCRIPTION_WS_METHODS,
  type VoiceMessageTranscriptEntry,
  type VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { completedVoiceMessageText } from "@t3tools/shared/fork/voiceTranscription";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "../state/runtime.ts";
import { withoutVoiceReferences } from "../userMessage.ts";

type VoiceMessageTextInput = {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
};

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

/** Drops surrounding blank lines from a voice message's text piece without stripping code indentation. */
export function trimVoiceTextSegment(segment: {
  readonly start: number;
  readonly text: string;
}): string {
  const leadingBreak = /^(?:[ \t]*\r?\n)+/.exec(segment.text)?.[0] ?? "";
  const body = segment.text.slice(leadingBreak.length).trimEnd();
  if (segment.start === 0) return body;
  if (leadingBreak.length === 0) return body.replace(/^[ \t]+/, "");
  const hasBlankLine = leadingBreak.indexOf("\n") !== leadingBreak.lastIndexOf("\n");
  if (hasBlankLine && !/^[ \t]+(?:[-*+]|\d+[.)])[ \t]/.test(body)) return body;
  const indent = /^[ \t]+/.exec(body)?.[0];
  if (!indent) return body;
  const lines = body.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.startsWith(indent)) lines[i] = line.slice(indent.length);
    else if (!/^[ \t]*\r?$/.test(line)) break;
  }
  return lines.join("\n");
}

/** A user message as words: finished transcripts stand in for their recordings. */
export function voiceMessageDisplayText(input: VoiceMessageTextInput): string {
  return withoutVoiceReferences(completedVoiceMessageText(input), input.context, input.attachments);
}

/** A user message for clipboard paste: finished transcripts replace their recordings; unfinished ones keep their references. */
export function voiceMessageCopyText(input: VoiceMessageTextInput): string {
  if (input.voiceTranscripts === undefined) return input.text;
  const completed: Record<string, VoiceMessageTranscriptEntry> = {};
  for (const [id, entry] of Object.entries(input.voiceTranscripts)) {
    if (entry.status === "completed") completed[id] = entry;
  }
  return completedVoiceMessageText({ ...input, voiceTranscripts: completed });
}
