import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { DetailRoutes } from "../../routes.ts";

export interface TerminalOutputNavigationState {
  readonly index: number;
  readonly routes: ReadonlyArray<{
    readonly name: string;
    readonly params?: unknown;
  }>;
}

/**
 * Read-only thread views that can safely be popped when returning to the thread composer after
 * attaching terminal output. Editor/form screens (e.g. `ThreadReviewComment`, `GitCommit`, PR/issue
 * editors) are intentionally excluded so unsaved input is never discarded.
 */
const READ_ONLY_THREAD_ROUTES = new Set<string>([
  "ThreadTerminal",
  "ThreadFiles",
  "ThreadFile",
  "ThreadReview",
  "ThreadAgents",
  "ThreadBackgroundWork",
  "ThreadAttachment",
  "ZipEntry",
  "HtmlRender",
  "McpApp",
  "ThreadBrowserPreview",
  "ThreadDevicePreview",
  "ThreadLocalPreview",
  "VideoPreview",
  "ImagePreview",
  "GitOverview",
  "GitBranches",
  "ThreadPullRequests",
]);

/**
 * Computes how many routes to pop from `ThreadTerminalOutput` to return to the target `Thread`
 * route when only read-only thread screens sit in between (such as `ThreadFiles` and
 * `ThreadTerminal`). Falls back to popping past `ThreadTerminal` (or just this sheet) when an
 * editor/form screen or no matching `Thread` route sits in between.
 */
export function resolveTerminalOutputReturnPopCount(
  state: TerminalOutputNavigationState,
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
): number {
  const threadIndex = state.routes.findLastIndex((route, index) => {
    if (index >= state.index || route.name !== "Thread") return false;
    const routeParams = route.params as DetailRoutes["Thread"] | undefined;
    return (
      routeParams?.environmentId === target.environmentId &&
      routeParams?.threadId === target.threadId
    );
  });
  if (threadIndex >= 0) {
    const intermediateRoutes = state.routes.slice(threadIndex + 1, state.index);
    if (intermediateRoutes.every((route) => READ_ONLY_THREAD_ROUTES.has(route.name))) {
      return state.index - threadIndex;
    }
  }
  const overTerminalRoute =
    state.index > 0 && state.routes[state.index - 1]?.name === "ThreadTerminal";
  return Math.min(state.index, overTerminalRoute ? 2 : 1);
}
