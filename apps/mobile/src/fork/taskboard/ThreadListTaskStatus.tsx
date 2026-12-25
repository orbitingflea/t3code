import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  ANYTASK_MOBILE_POLL_INTERVAL_MS,
  ANYTASK_ROLLUP_ONLY_INPUT,
  createAnytaskBoardAtoms,
  EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
  IDLE_ANYTASK_POLL_MOUNT_ATOM,
  resolveAnytaskThreadStatusPrefix,
} from "@t3tools/client-runtime/fork/anytask-thread-status";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { memo } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useAppForeground } from "../../lib/appState";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";

const { anytaskBoardAtom, anytaskThreadRollupAtom } = createAnytaskBoardAtoms(
  connectionAtomRuntime,
  {
    input: ANYTASK_ROLLUP_ONLY_INPUT,
    pollIntervalMs: ANYTASK_MOBILE_POLL_INTERVAL_MS,
  },
);

const EnvironmentAnytaskBoardPoller = memo(function EnvironmentAnytaskBoardPoller({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  useAtomMount(
    canReadFilesystem
      ? anytaskBoardAtom({ environmentId, input: ANYTASK_ROLLUP_ONLY_INPUT })
      : IDLE_ANYTASK_POLL_MOUNT_ATOM,
  );
  return null;
});

/** Polls anytask board snapshots for connected, authorized environments while the thread list is visible in the foreground. */
export const ThreadListAnytaskRollupSync = memo(function ThreadListAnytaskRollupSync({
  visible,
}: {
  readonly visible: boolean;
}) {
  const appForeground = useAppForeground();
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  if (!visible || !appForeground) return null;
  return (
    <>
      {connectedEnvironmentIds.map((environmentId) => (
        <EnvironmentAnytaskBoardPoller key={environmentId} environmentId={environmentId} />
      ))}
    </>
  );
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
