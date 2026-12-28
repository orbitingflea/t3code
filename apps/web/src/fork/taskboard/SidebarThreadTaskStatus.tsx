import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
  formatAnytaskThreadStatusPrefix,
  resolveDisplayAnytaskState,
} from "@t3tools/client-runtime/fork/anytask-thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { memo } from "react";

import { useEnvironmentScope } from "../../state/session";
import { anytaskThreadRollupAtom } from "./anytaskState";

/** Displays a bound thread's rolled-up anytask status emoji before its sidebar title. */
export const SidebarThreadTaskStatusPrefix = memo(function SidebarThreadTaskStatusPrefix({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const state = useAtomValue(
    canReadFilesystem ? anytaskThreadRollupAtom(environmentId) : EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
    (rollup) => resolveDisplayAnytaskState(rollup, threadId),
  );
  const prefix = formatAnytaskThreadStatusPrefix(state);
  if (state === null || prefix === null) return null;
  return (
    <span aria-hidden="true" data-slot="sidebar-thread-task-status" data-task-state={state}>
      {prefix}
    </span>
  );
});

/** A sidebar row's title; the layout editor's sample rows have no live task status. */
export function SidebarThreadTitle(props: {
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;
  readonly preview?: boolean | undefined;
}) {
  const { environmentId, id, title } = props.thread;
  return (
    <>
      {props.preview ? null : (
        <SidebarThreadTaskStatusPrefix environmentId={environmentId} threadId={id} />
      )}
      {title}
    </>
  );
}
