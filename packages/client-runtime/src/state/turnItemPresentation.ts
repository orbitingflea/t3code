import {
  type LogicalSpeakingPolicy,
  RUNNER_CREATE_TOOL_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SHARE_NOTES_TOOL_NAME } from "@t3tools/contracts/fork/voiceDuplex";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  extractLiveVoiceContext,
  isSilentSpokenCallReply,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { speakingPolicyOfContext } from "@t3tools/shared/fork/logicalTurnPrompt";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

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

interface RunReplyVisibility {
  readonly policy: LogicalSpeakingPolicy;
  readonly allowsSilent: boolean;
}

function isSilentAssistantReply(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
): boolean {
  return (
    item.text.length > 0 &&
    (isSilentSpokenCallReply(item.text) ||
      (item.streaming && SPOKEN_CALL_SILENT_REPLY.startsWith(item.text.trim())))
  );
}

/** Plain assistant items suppressed by a run's speaking policy or spoken-call silence filter. */
export function toolOnlyHiddenItemIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<OrchestrationV2TurnItem["id"]> {
  const visibilityByRun = new Map<OrchestrationV2Run["id"], RunReplyVisibility>();
  const hiddenIds = new Set<OrchestrationV2TurnItem["id"]>();
  for (const { item } of rows) {
    if (item.runId === null) continue;
    if (item.type === "user_message") {
      if (item.steerDropped === true || item.status === "pending") continue;
      const policy = speakingPolicyOfContext(item.context);
      const liveVoice = extractLiveVoiceContext(item.context);
      visibilityByRun.set(item.runId, {
        policy,
        allowsSilent:
          policy !== "direct" ||
          (liveVoice !== null && liveVoice.surface !== "typed" && liveVoice.replyMode === "spoken"),
      });
    } else if (item.type === "notification") {
      if (item.steerDropped === true || item.status === "pending") continue;
      const policy = item.speakingPolicy ?? "direct";
      const previous = visibilityByRun.get(item.runId);
      visibilityByRun.set(item.runId, {
        policy,
        allowsSilent: policy !== "direct" || previous?.allowsSilent !== false,
      });
    } else if (
      item.deferredWork !== undefined ||
      (item.type === "dynamic_tool" &&
        item.status === "completed" &&
        resolveT3McpToolId(item.toolName) === RUNNER_CREATE_TOOL_NAME &&
        !compactDynamicToolOutput(item.output)?.isError)
    ) {
      const previous = visibilityByRun.get(item.runId);
      visibilityByRun.set(item.runId, {
        policy: previous?.policy ?? "direct",
        allowsSilent: true,
      });
    } else if (item.type === "assistant_message" && !item.attachments?.length) {
      const visibility = visibilityByRun.get(item.runId);
      if (
        visibility?.policy === "tool_only" ||
        (visibility?.allowsSilent !== false && isSilentAssistantReply(item))
      ) {
        hiddenIds.add(item.id);
      }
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
  return item.text.length === 0 && item.status === "cancelled";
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
