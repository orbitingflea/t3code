import {
  CHAT_REPLY_EDIT_TOOL_NAME,
  CHAT_REPLY_TOOL_NAME,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

export const CHAT_REPLY_DIRECT_TOOLS = [CHAT_REPLY_TOOL_NAME, CHAT_REPLY_EDIT_TOOL_NAME] as const;

/** `McpSchema.EnabledWhen` for Classic non-subagent thread tools hidden from outside clients, Chat threads, and delegated subagents. */
export const classicThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return (
    scope === undefined ||
    (scope.thread !== undefined && scope.chatThread !== true && scope.thread.subagent !== true)
  );
};

/** `McpSchema.EnabledWhen` for native Chat thread tools hidden from outside clients and Classic threads. */
export const chatThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined && scope.chatThread === true;
};

export const CHAT_THREAD_ONLY_GUARDS = [classicThreadsOnly, chatThreadsOnly] as const;

export const refuseSendToUserForThread = Effect.fn("ChatMcpAccess.refuseSendToUserForThread")(
  function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread !== undefined && scope.chatThread === true) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Use `chat_reply` in Chat threads instead of `send_to_user`.",
      });
    }
    if (scope.thread !== undefined && scope.thread.subagent === true) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "`send_to_user` is not available in delegated subagent threads. Put your result in your final reply.",
      });
    }
  },
);

export function resolveAgentTopLevelThreadChat(input: {
  readonly chat?: boolean | undefined;
  readonly delegatedFrom?: unknown;
  readonly workflowRun?: unknown;
}): { readonly chat?: boolean } {
  if (input.delegatedFrom !== undefined) return {};
  if (input.workflowRun !== undefined) {
    return input.chat === undefined ? {} : { chat: input.chat };
  }
  return { chat: input.chat ?? true };
}
