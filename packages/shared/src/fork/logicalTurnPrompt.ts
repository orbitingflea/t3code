import {
  ComposerContextId,
  type OrchestrationMessageContext,
  type UnknownContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  LOGICAL_TURN_CONTEXT_KIND,
  LogicalTurnContextPayload,
  type LogicalSpeakingPolicy,
  RUNNER_BOARD_TOOL_NAME,
  RUNNER_POST_TOOL_NAME,
  RUNNER_UPDATE_TOOL_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SEND_TO_USER_TOOL_NAME } from "../toolOutput.ts";
import { appendLiveVoicePromptContext, extractLiveVoiceContext } from "./liveVoicePrompt.ts";
import {
  escapeUpdateText,
  speakingPolicyOfLiveVoice,
  SPOKEN_CALL_SILENT_REPLY,
} from "./voiceDuplexPrompt.ts";

const LOGICAL_TURN_CONTEXT_ID = ComposerContextId.make("fork_logical_turn");
const ROSTER_TASK_MAX_CHARS = 120;
const MAX_ROSTER_RUNNERS = 20;

const decodePayload = Schema.decodeUnknownOption(LogicalTurnContextPayload);

export function logicalTurnOf(
  context: OrchestrationMessageContext | undefined,
): LogicalTurnContextPayload | null {
  for (const record of context?.records ?? []) {
    if (record.kind !== LOGICAL_TURN_CONTEXT_KIND || !("payload" in record)) continue;
    return Option.getOrNull(decodePayload(record.payload));
  }
  return null;
}

/** Only the server may say how a runner speaks, so what a client claims is dropped. */
export function withLogicalTurn(
  context: OrchestrationMessageContext | undefined,
  payload: LogicalTurnContextPayload | null,
): OrchestrationMessageContext | undefined {
  const records = (context?.records ?? []).filter(({ kind }) => kind !== LOGICAL_TURN_CONTEXT_KIND);
  if (payload === null) {
    return context === undefined || records.length === context.records.length
      ? context
      : { ...context, records };
  }
  const record: UnknownContextRecord = {
    version: 1,
    contextId: LOGICAL_TURN_CONTEXT_ID,
    kind: LOGICAL_TURN_CONTEXT_KIND,
    label: "Runner",
    payload,
  };
  return { ...context, version: 1, records: [...records, record] };
}

/** How the agent that gets this message must address the user in the turn it starts or steers. */
export const speakingPolicyOfContext = (
  context: OrchestrationMessageContext | undefined,
): LogicalSpeakingPolicy =>
  logicalTurnOf(context)?.speakingPolicy ??
  speakingPolicyOfLiveVoice(extractLiveVoiceContext(context));

export interface RosterRunner {
  readonly name: string;
  readonly task: string | null;
}

const firstWords = (text: string) => {
  const line = text.trim().replace(/\s+/gu, " ");
  return line.length <= ROSTER_TASK_MAX_CHARS
    ? line
    : `${line.slice(0, ROSTER_TASK_MAX_CHARS - 1)}…`;
};

export const formatRunnerTask = (task: string): string =>
  `<runner_task>\n${escapeUpdateText(task)}\n</runner_task>`;

/** What one runner of a chat reads with each message: how to speak and who else works here. */
export function formatLogicalTurnPrompt(input: {
  readonly name: string;
  /** Set when the runner starts over and no longer has the message that gave it its work. */
  readonly task: string | null;
  readonly others: ReadonlyArray<RosterRunner>;
}): string {
  const others = input.others
    .slice(0, MAX_ROSTER_RUNNERS)
    .map(({ name, task }) =>
      task === null ? `\`${name}\`` : `\`${name}\` (${escapeUpdateText(firstWords(task))})`,
    );
  const more = input.others.length - others.length;
  const rules = [
    `You are the runner \`${input.name}\`, one of several agents working in one chat. To the user you are all one assistant.`,
    `Only text passed to \`${SEND_TO_USER_TOOL_NAME}\` reaches the user, or to \`${VOICE_SPEAK_TOOL_NAME}\` when a voice note above asks for it. Nobody sees your plain replies; end your turn with only \`${SPOKEN_CALL_SILENT_REPLY}\`.`,
    "If your text is rejected, nothing reached the user. Read what the rejection shows, then send again only if you still have something to add.",
    ...(others.length === 0
      ? []
      : [`Other runners: ${others.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`]),
    `The user does not see \`${RUNNER_POST_TOOL_NAME}\`; it wakes only the runners it mentions. \`${RUNNER_BOARD_TOOL_NAME}\` shows earlier posts. Use \`${RUNNER_UPDATE_TOOL_NAME}\` to subscribe or unsubscribe from direct user messages (with an optional lease length), or to switch a runner's model.`,
  ];
  return [
    `<runner_note>\n${rules.join("\n")}\n</runner_note>`,
    ...(input.task === null ? [] : [formatRunnerTask(input.task)]),
  ].join("\n\n");
}

/** What a runner reads when another one mentions it. */
export const formatRunnerPost = (from: string, text: string): string =>
  `<runner_post from="${from}">\n${escapeUpdateText(text)}\n</runner_post>`;

/** The user-visible conversation a runner has not read yet, oldest first. */
export const formatMissedConversation = (
  lines: ReadonlyArray<string>,
  note = "What the user and the assistant said since you last read this chat.",
): string | null =>
  lines.length === 0
    ? null
    : `<chat_updates note="${note}">\n${lines.map(escapeUpdateText).join("\n\n")}\n</chat_updates>`;

/** What a message's voice and runner records add for the agent, after the user's own words. */
export function appendForkPromptContext(
  ...[text, context, messageId, audioPieces]: Parameters<typeof appendLiveVoicePromptContext>
): string {
  const withVoice = appendLiveVoicePromptContext(text, context, messageId, audioPieces);
  const turn = logicalTurnOf(context);
  return turn === null
    ? withVoice
    : [withVoice, turn.prompt, turn.missed]
        .filter((part) => part !== undefined && part.length > 0)
        .join("\n\n");
}
