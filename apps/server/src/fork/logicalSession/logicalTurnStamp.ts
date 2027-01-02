import {
  type LogicalSessionRunner,
  PRIMARY_RUNNER_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import {
  formatLogicalTurnPrompt,
  formatMissedConversation,
  formatRunnerTask,
  logicalTurnOf,
  withLogicalTurn,
} from "@t3tools/shared/fork/logicalTurnPrompt";
import { formatVoiceDuplexUpdates } from "@t3tools/shared/fork/voiceDuplexPrompt";
import * as Effect from "effect/Effect";

import { defersInlineContext } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import { isProviderCommand } from "../../orchestration-v2/runOutput.ts";
import { updatesThatFit } from "../voiceDuplex/voiceDuplexContext.ts";
import { relaySourceMessageIdOf } from "./logicalRunnerMessages.ts";
import { makeLogicalSessionStore, seenKey } from "./LogicalSessionStore.ts";

type DispatchMessage = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** Starts the user's answer to a card, which belongs to the work that asked. */
const ASYNC_ANSWER_MESSAGE_ID_PREFIX = "async-answer:";

// A context record holds 64,000 characters, with room left for the rules and a long task.
const MAX_MISSED_CHARS = 40_000;

interface Missed {
  readonly text: string | null;
  readonly keys: ReadonlyArray<string>;
}

const NOTHING_MISSED: Missed = { text: null, keys: [] };

/**
 * Adds to each message for a chat's runner how it must speak and what it has not read yet. Every
 * way to wake an agent passes here: users, other runners, finished tasks, schedules, and restarts.
 */
export const makeLogicalTurnStamp = Effect.gen(function* () {
  const store = yield* makeLogicalSessionStore;

  const missedByWorker = Effect.fn("LogicalTurnStamp.missedByWorker")(function* (
    runner: LogicalSessionRunner,
    command: DispatchMessage,
    startsOut: boolean,
  ) {
    const relayOf = relaySourceMessageIdOf(runner.runnerId, command.messageId) ?? null;
    const unread = yield* store.unreadConversation({
      runner,
      exceptMessageId: relayOf,
      startsOut,
    });
    return {
      text: formatMissedConversation(
        unread.lines,
        startsOut
          ? "The latest part of this chat, from before you joined."
          : unread.truncated
            ? "What was said since you last read this chat. The rest follows later."
            : undefined,
      ),
      keys: [...unread.keys, ...(relayOf === null ? [] : [seenKey.item(relayOf)])],
    } satisfies Missed;
  });

  const missedUpdates = Effect.fn("LogicalTurnStamp.missedUpdates")(function* (
    runner: LogicalSessionRunner,
    directedOnly: boolean,
  ) {
    const { updates } = yield* store.undelivered(runner.threadId, runner.runnerId);
    const unread = updatesThatFit(
      directedOnly ? updates.filter(({ directed }) => directed) : updates,
    );
    return {
      text: formatVoiceDuplexUpdates(unread.map(({ update }) => update)),
      keys: unread.map(({ seq }) => seenKey.update(seq)),
    } satisfies Missed;
  });

  const stampRunnerMessage = Effect.fn("LogicalTurnStamp.stamp")(function* <
    C extends DispatchMessage,
  >(command: C) {
    const plain = (): C => {
      const context = withLogicalTurn(command.context, null);
      return context === command.context ? command : { ...command, context };
    };
    const runner = yield* store.resolveRunnerByPhysicalThread(command.threadId);
    if (runner === undefined || runner.role === "fast" || runner.status === "removed") {
      return plain();
    }
    if (command.steerFollowUpOfRunId !== undefined) return command;
    yield* store.activateRunner(runner);
    const workers = yield* store.listWorkers(runner.threadId);
    if (workers.length === 0) return plain();
    const isWorker = runner.role === "worker";
    // The user wrote in the runner's own thread, so the reply belongs there.
    const isOwnThreadMessage =
      isWorker &&
      command.createdBy === "user" &&
      !command.messageId.startsWith(ASYNC_ANSWER_MESSAGE_ID_PREFIX) &&
      relaySourceMessageIdOf(runner.runnerId, command.messageId) === undefined;
    const message = { ...command, role: "user" };
    if (isProviderCommand(message) || command.idleCompaction !== undefined) return plain();

    const isBareWake = defersInlineContext(message);
    const startsOut = isWorker && !isBareWake && (yield* store.startsOut(runner));
    const startsOver = startsOut && (yield* store.hasUserMessage(runner.physicalThreadId));
    if (isOwnThreadMessage && !startsOver) return plain();
    const conversation = isBareWake
      ? NOTHING_MISSED
      : isWorker
        ? yield* missedByWorker(runner, command, startsOut)
        : NOTHING_MISSED;
    const updates =
      isBareWake || extractLiveVoiceContext(command.context)?.duplex !== undefined
        ? NOTHING_MISSED
        : yield* missedUpdates(runner, isWorker);
    yield* store.markSeen({
      threadId: runner.threadId,
      runnerId: runner.runnerId,
      keys: [...conversation.keys, ...updates.keys],
      viaMessageId: command.messageId,
    });

    const earlier = logicalTurnOf(command.context)?.missed ?? null;
    const now = [conversation.text, updates.text].filter((text) => text !== null).join("\n\n");
    // A message that is sent again still carries what its first copy marked as read.
    const missed =
      earlier === null || earlier.length + now.length > MAX_MISSED_CHARS
        ? now
        : [earlier, now].filter((text) => text !== "").join("\n\n");
    const others = [
      ...(isWorker ? [{ name: PRIMARY_RUNNER_NAME, task: null }] : []),
      ...workers.filter(({ runnerId }) => runnerId !== runner.runnerId),
    ];
    return {
      ...command,
      ...(startsOver ? { freshContext: true } : {}),
      context: withLogicalTurn(command.context, {
        ...(isOwnThreadMessage
          ? { speakingPolicy: "direct", prompt: formatRunnerTask(runner.task ?? "") }
          : {
              speakingPolicy: "tool_only",
              prompt: formatLogicalTurnPrompt({
                name: runner.name,
                task: startsOver ? runner.task : null,
                others,
              }),
            }),
        ...(missed === "" ? {} : { missed }),
      }),
    };
  });

  return <C extends DispatchMessage>(command: C): Effect.Effect<C> =>
    stampRunnerMessage(command).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not tell a runner what it missed", {
          threadId: command.threadId,
          cause,
        }).pipe(Effect.as(command)),
      ),
    );
});
