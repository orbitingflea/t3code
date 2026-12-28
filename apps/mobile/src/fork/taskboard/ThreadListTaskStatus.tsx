import { useAtomValue } from "@effect/atom-react";
import {
  createAnytaskBoardAtoms,
  EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
  resolveAnytaskThreadStatusPrefix,
} from "@t3tools/client-runtime/fork/anytask-thread-status";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentScope } from "../../state/session";

const { anytaskThreadRollupAtom } = createAnytaskBoardAtoms(connectionAtomRuntime, {
  rollupOnly: true,
});

/** Returns a bound thread's rolled-up anytask status emoji prefix, or null when absent or unauthorized. */
export function useThreadTaskStatusPrefix(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  enabled = true,
): string | null {
  const canReadFilesystem = useEnvironmentScope(
    enabled ? environmentId : null,
    AuthFilesystemReadScope,
  );
  return useAtomValue(
    canReadFilesystem ? anytaskThreadRollupAtom(environmentId) : EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
    (rollup) => resolveAnytaskThreadStatusPrefix(rollup, threadId),
  );
}
