import type { ThreadId } from "@t3tools/contracts/baseSchemas";

/** A session without T3's MCP server still tells its processes which thread they belong to. */
export const withAcpThreadId = <
  Context extends { readonly processEnvironment?: NodeJS.ProcessEnv },
>(
  context: Context,
  threadId: ThreadId,
): Context => ({
  ...context,
  processEnvironment: { T3CODE_THREAD_ID: threadId, ...context.processEnvironment },
});
