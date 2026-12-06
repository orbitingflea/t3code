import * as Predicate from "effect/Predicate";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";

const ANTIGRAVITY_SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);
const ANTIGRAVITY_WORKFLOW_TITLES = new Set(["Run run_workflow", "Running run_workflow"]);

function isAntigravityDaemonInput(rawInput: unknown): boolean {
  return Predicate.isObject(rawInput) && rawInput.IsDaemon === true;
}

/**
 * Awaited Antigravity tools that outlive foreground idle-wait and hold `session/prompt` open:
 * - `run_command` (`kind === "execute"`) with `IsDaemon !== true`
 * - `schedule` with `IsDaemon !== true`
 * - `run_workflow`
 */
export function antigravityAwaitedToolOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (toolCall.title !== undefined && ANTIGRAVITY_WORKFLOW_TITLES.has(toolCall.title)) {
    return true;
  }
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) {
    return !isAntigravityDaemonInput(toolCall.data.rawInput);
  }
  return toolCall.kind === "execute" && !isAntigravityDaemonInput(toolCall.data.rawInput);
}

/**
 * Fire-and-forget Antigravity daemon tools (`run_command` or `schedule` with `IsDaemon === true`).
 * Excluded from open foreground tools, `terminalizeOpenForegroundTools`, and awaited counts.
 */
export function antigravityToolDaemonOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (!isAntigravityDaemonInput(toolCall.data.rawInput)) return false;
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) {
    return true;
  }
  return toolCall.kind === "execute";
}
