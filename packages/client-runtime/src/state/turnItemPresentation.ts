import type { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SHARE_NOTES_TOOL_NAME } from "@t3tools/contracts/fork/voiceDuplex";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isSilentSpokenCallReply,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { speakingPolicyOfContext } from "@t3tools/shared/fork/logicalTurnPrompt";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/** Plain assistant items preceded by a `tool_only` message in the same run, so they stay hidden. */
export function toolOnlyHiddenItemIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<OrchestrationV2TurnItem["id"]> {
  const policyByRun = new Map<OrchestrationV2Run["id"], LogicalSpeakingPolicy>();
  const hiddenIds = new Set<OrchestrationV2TurnItem["id"]>();
  for (const { item } of rows) {
    if (item.runId === null) continue;
    if (item.type === "user_message") {
      if (item.steerDropped === true || item.status === "pending") continue;
      policyByRun.set(item.runId, speakingPolicyOfContext(item.context));
    } else if (item.type === "notification") {
      if (item.steerDropped === true || item.status === "pending") continue;
      policyByRun.set(item.runId, item.speakingPolicy ?? "direct");
    } else if (item.type === "assistant_message" && policyByRun.get(item.runId) === "tool_only") {
      hiddenIds.add(item.id);
    }
  }
  return hiddenIds;
}

/** Nothing for the user: a reply withdrawn after a retry, a voice agent's silence, or its notes to the other one. */
export function turnItemIsWithdrawnReply(
  item: OrchestrationV2TurnItem,
  toolOnlyHiddenIds?: ReadonlySet<OrchestrationV2TurnItem["id"]>,
): boolean {
  if (item.type === "dynamic_tool") {
    return resolveT3McpToolId(item.toolName) === VOICE_SHARE_NOTES_TOOL_NAME;
  }
  if (item.type !== "assistant_message" || item.attachments?.length) return false;
  if (toolOnlyHiddenIds?.has(item.id)) return true;
  if (item.text.length === 0) return item.status === "cancelled";
  return (
    isSilentSpokenCallReply(item.text) ||
    (item.streaming && SPOKEN_CALL_SILENT_REPLY.startsWith(item.text.trim()))
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
