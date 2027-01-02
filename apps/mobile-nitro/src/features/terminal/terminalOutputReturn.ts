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
 * Computes how many routes to pop from `ThreadTerminalOutput` to return to the target `Thread`
 * route, skipping intermediate screens such as `Files` and `ThreadTerminal`. Falls back to popping
 * past `ThreadTerminal` (or just this sheet) when no matching `Thread` route is in the stack.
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
    return state.index - threadIndex;
  }
  const overTerminalRoute =
    state.index > 0 && state.routes[state.index - 1]?.name === "ThreadTerminal";
  return Math.min(state.index, overTerminalRoute ? 2 : 1);
}
