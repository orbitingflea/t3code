import { TREE_CHAT_EXPORT_TOOL_NAME } from "@t3tools/contracts/fork/treeChat";
import { TREE_CHAT_DIRECT_TOOLS } from "@t3tools/provider-core/server/fork/directTools";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";

export const CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS: ReadonlyArray<string> =
  TREE_CHAT_DIRECT_TOOLS.filter((name) => name !== TREE_CHAT_EXPORT_TOOL_NAME).map(
    (name) => `mcp__t3-code__${name}`,
  );

export const treeChatThreadsOnly = (): boolean => {
  if (!isTreeChatPanelEnvEnabled()) return false;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined;
};
