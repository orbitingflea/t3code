import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  ANYTASK_MOBILE_POLL_INTERVAL_MS,
  ANYTASK_ROLLUP_ONLY_INPUT,
  createAnytaskBoardAtoms,
  type DisplayAnytaskState,
  EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
  IDLE_ANYTASK_POLL_MOUNT_ATOM,
  resolveDisplayAnytaskState,
} from "@t3tools/client-runtime/fork/anytask-thread-status";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { memo } from "react";
import { Image, View } from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";
import blockedIcon from "./blocked.svg";
import doneIcon from "./done.svg";
import inProgressIcon from "./in-progress.svg";

const TASK_STATUS_ICONS: Readonly<Record<DisplayAnytaskState, ImageLoader>> = {
  blocked: blockedIcon,
  in_progress: inProgressIcon,
  done: doneIcon,
};

const TASK_STATUS_BADGE_WRAP_LAYOUT = {
  height: 23,
  justifyContent: "center" as const,
  flexShrink: 0,
} as const;

const TASK_STATUS_BADGE_IMAGE_LAYOUT = {
  width: 15,
  height: 15,
} as const;

const TASK_STATUS_BADGE_DIM_STYLE = { opacity: 0.55 } as const;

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

/** Polls lightweight anytask thread rollups for connected, authorized environments while visible in foreground. */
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

/** Returns a bound thread's rolled-up displayable anytask status, or null when absent or unauthorized. */
export function useThreadTaskStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  enabled = true,
): DisplayAnytaskState | null {
  const canReadFilesystem = useEnvironmentScope(
    enabled ? environmentId : null,
    AuthFilesystemReadScope,
  );
  return useAtomValue(
    canReadFilesystem ? anytaskThreadRollupAtom(environmentId) : EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
    (rollup) => resolveDisplayAnytaskState(rollup, threadId),
  );
}

/** Decorative task-status emoji badge rendered as an Image so VoiceOver and TalkBack announce only the raw title. */
export const ThreadTaskStatusBadge = memo(function ThreadTaskStatusBadge(props: {
  readonly state: DisplayAnytaskState;
  readonly dimmed?: boolean;
}) {
  return (
    <View layout={TASK_STATUS_BADGE_WRAP_LAYOUT}>
      <Image
        image={TASK_STATUS_ICONS[props.state]}
        resizeMode="contain"
        layout={TASK_STATUS_BADGE_IMAGE_LAYOUT}
        {...(props.dimmed ? { style: TASK_STATUS_BADGE_DIM_STYLE } : {})}
      />
    </View>
  );
});
