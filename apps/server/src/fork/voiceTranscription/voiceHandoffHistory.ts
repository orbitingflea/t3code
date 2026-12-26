import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";

import { withContextSources } from "../../orchestration-v2/ContextHandoffService.ts";

export function unansweredRetryRunIds(input: {
  readonly run: Pick<OrchestrationV2Run, "ordinal" | "providerThreadId">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly slashCommandMessageIds: ReadonlySet<MessageId>;
}): ReadonlyArray<RunId> {
  const deliveredAttemptIds = new Set(
    input.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const droppedAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => !isDeliveredProviderTurn(turn))
      .map((turn) => turn.runAttemptId),
  );
  const missedRuns = input.runs.filter(
    (source) =>
      source.ordinal < input.run.ordinal &&
      source.providerThreadId === input.run.providerThreadId &&
      (source.status === "failed" ||
        source.status === "interrupted" ||
        (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
      !deliveredAttemptIds.has(source.activeAttemptId),
  );
  if (missedRuns.length === 0) return [];
  const missedRunIds = new Set(missedRuns.map((source) => source.id));
  const runsById = new Map(input.runs.map((source) => [source.id, source]));
  let lastPromptOrdinal = 0;
  for (const attempt of input.attempts) {
    if (
      attempt.providerThreadId !== input.run.providerThreadId ||
      !deliveredAttemptIds.has(attempt.id) ||
      missedRunIds.has(attempt.runId)
    ) {
      continue;
    }
    const source = runsById.get(attempt.runId);
    if (source === undefined || input.slashCommandMessageIds.has(source.userMessageId)) continue;
    lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
  }
  return missedRuns
    .filter((source) => source.ordinal > lastPromptOrdinal)
    .map((source) => source.id);
}

export function unansweredHandoffRunIds(input: {
  readonly threadId: ThreadId;
  readonly run: Pick<OrchestrationV2Run, "ordinal" | "providerThreadId">;
  readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly slashCommandMessageIds: ReadonlySet<MessageId>;
}): ReadonlyArray<RunId> {
  if (input.handoffs.length === 0) return [];
  const result = new Set<RunId>();
  for (const handoff of input.handoffs) {
    if (
      handoff.threadId !== input.threadId ||
      handoff.toProviderThreadId !== input.run.providerThreadId
    ) {
      continue;
    }
    const covered = input.runs.filter(
      (source) =>
        source.ordinal >= handoff.coveredRunOrdinals.from &&
        source.ordinal <= handoff.coveredRunOrdinals.to &&
        source.ordinal < input.run.ordinal &&
        source.providerThreadId !== null &&
        (source.providerThreadId === input.run.providerThreadId ||
          handoff.fromProviderThreadIds.includes(source.providerThreadId)),
    );
    const lastAnswered = Math.max(
      0,
      ...covered
        .filter(
          (source) =>
            source.status === "completed" &&
            !input.slashCommandMessageIds.has(source.userMessageId),
        )
        .map((source) => source.ordinal),
    );
    for (const source of covered) {
      if (
        source.providerThreadId !== input.run.providerThreadId &&
        (source.status === "failed" || source.status === "interrupted") &&
        source.ordinal > lastAnswered
      ) {
        result.add(source.id);
      }
    }
  }
  return [...result];
}

export function unansweredEarlierRunIds(
  targetRun: Pick<OrchestrationV2Run, "ordinal">,
  input: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns?: ReadonlyArray<OrchestrationV2ProviderTurn> | undefined;
    readonly slashCommandMessageIds?: ReadonlySet<MessageId> | undefined;
  },
): ReadonlyArray<RunId> {
  const droppedAttemptIds =
    input.providerTurns === undefined
      ? undefined
      : new Set(
          input.providerTurns
            .filter((turn) => !isDeliveredProviderTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
  const lastAnswered = Math.max(
    0,
    ...input.runs
      .filter(
        (source) =>
          source.ordinal < targetRun.ordinal &&
          source.status === "completed" &&
          !(input.slashCommandMessageIds?.has(source.userMessageId) ?? false),
      )
      .map((source) => source.ordinal),
  );
  return input.runs
    .filter(
      (source) =>
        source.ordinal < targetRun.ordinal &&
        source.ordinal > lastAnswered &&
        (source.status === "failed" ||
          source.status === "interrupted" ||
          (source.status === "cancelled" &&
            (droppedAttemptIds === undefined || droppedAttemptIds.has(source.activeAttemptId)))),
    )
    .map((source) => source.id);
}

export function refreshHandoffVoiceMessages(
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
  refreshedItemsById: ReadonlyMap<
    OrchestrationV2TurnItem["id"],
    Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
  >,
  attachmentsDir: string,
): ReadonlyArray<OrchestrationV2ContextHandoff> {
  if (refreshedItemsById.size === 0 || handoffs.length === 0) return handoffs;
  return handoffs.map((handoff) => {
    if (handoff.history === undefined) return handoff;
    let changed = false;
    const messages = handoff.history.messages.map((entry) => {
      if (entry.kind !== "user_message") return entry;
      const refreshedItem = refreshedItemsById.get(entry.itemId);
      if (refreshedItem === undefined) return entry;
      const rendered = historicalMessage(
        limitCommandOutput(withContextSources(refreshedItem, attachmentsDir)),
      );
      if (rendered === null || rendered.text === entry.text) return entry;
      changed = true;
      return { ...entry, text: rendered.text };
    });
    return changed ? { ...handoff, history: { ...handoff.history, messages } } : handoff;
  });
}
