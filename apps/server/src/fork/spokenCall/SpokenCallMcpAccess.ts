import { SPOKEN_CALL_DIRECT_TOOLS } from "@t3tools/provider-core/server/fork/directTools";

export const CLAUDE_READ_ONLY_SPOKEN_CALL_MCP_TOOLS: ReadonlyArray<string> =
  SPOKEN_CALL_DIRECT_TOOLS.map((name) => `mcp__t3-code__${name}`);
