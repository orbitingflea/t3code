import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

export const nonSubagentThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && scope.thread.subagent !== true);
};

export const refuseSendToUserForSubagent = Effect.fn(
  "SubagentSendToUserGuard.refuseSendToUserForSubagent",
)(function* (toolName = "send_to_user") {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread !== undefined && scope.thread.subagent === true) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`${toolName}\` is not available in delegated subagent threads. Put your result in your final reply.`,
    });
  }
});
