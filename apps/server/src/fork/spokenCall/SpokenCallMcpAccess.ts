import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";

export const SPOKEN_CALL_DIRECT_TOOLS = [VOICE_SPEAK_TOOL_NAME] as const;

export const CLAUDE_READ_ONLY_SPOKEN_CALL_MCP_TOOLS: ReadonlyArray<string> =
  SPOKEN_CALL_DIRECT_TOOLS.map((name) => `mcp__t3-code__${name}`);
