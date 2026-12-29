import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";

export function notificationAcceptanceRunIds(
  parentRunId: RunId,
  messageRunId: RunId | null,
): readonly [RunId] | readonly [RunId, RunId] {
  return messageRunId !== null && messageRunId !== parentRunId
    ? [parentRunId, messageRunId]
    : [parentRunId];
}

export function isSteeredDeliveryTargetInterrupted(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "runId"> | undefined,
): boolean {
  if (message?.runId == null) return false;
  const targetRun = runs.find((run) => run.id === message.runId);
  return (
    targetRun !== undefined &&
    targetRun.userMessageId !== message.id &&
    targetRun.status === "interrupted"
  );
}
