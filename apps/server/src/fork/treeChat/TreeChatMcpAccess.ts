import {
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";

export const TREE_CHAT_DIRECT_TOOLS = [
  TREE_CHAT_REPLY_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
] as const;

/** `McpSchema.EnabledWhen` for Tree Chat tools: enabled only for thread callers when `T3CODE_TREE_CHAT_PANEL` is on. */
export const treeChatThreadsOnly = (): boolean => {
  if (!isTreeChatPanelEnvEnabled()) return false;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined;
};
