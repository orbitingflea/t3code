import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import { VOICE_RELEASE_DRAFT_TOOL_NAME } from "@t3tools/contracts/fork/voiceDuplex";
import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_EXPAND_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
} from "@t3tools/contracts/fork/treeChat";

export const TREE_CHAT_DIRECT_TOOLS = [
  TREE_CHAT_REPLY_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_EXPAND_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
] as const;

export const SPOKEN_CALL_DIRECT_TOOLS = [
  VOICE_SPEAK_TOOL_NAME,
  VOICE_RELEASE_DRAFT_TOOL_NAME,
] as const;

/** Tools the prompts tell an agent to call by name, so a client that defers tools still lists them. */
export const FORK_DIRECT_TOOLS = [
  ...SPOKEN_CALL_DIRECT_TOOLS,
  ...TREE_CHAT_DIRECT_TOOLS,
  // The plain replies of an agent that shares its chat reach nobody.
  "send_to_user",
] as const;
