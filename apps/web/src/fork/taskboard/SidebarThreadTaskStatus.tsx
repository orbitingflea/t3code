import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  EMPTY_ANYTASK_THREAD_ROLLUP_ATOM,
  formatAnytaskThreadStatusPrefix,
  IDLE_ANYTASK_POLL_MOUNT_ATOM,
  resolveDisplayAnytaskState,
} from "@t3tools/client-runtime/fork/anytask-thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { memo, useSyncExternalStore } from "react";

import { useSidebarVisibility } from "../../components/ui/sidebar";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { anytaskBoardAtom, anytaskThreadRollupAtom, EMPTY_ANYTASK_INPUT } from "./anytaskState";

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

const EnvironmentAnytaskBoardPoller = memo(function EnvironmentAnytaskBoardPoller({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  useAtomMount(
    canReadFilesystem
      ? anytaskBoardAtom({ environmentId, input: EMPTY_ANYTASK_INPUT })
      : IDLE_ANYTASK_POLL_MOUNT_ATOM,
  );
  return null;
});

/** Polls anytask board snapshots for connected, authorized environments while the sidebar is visible. */
export const SidebarAnytaskRollupSync = memo(function SidebarAnytaskRollupSync() {
  const sidebarVisible = useSidebarVisibility();
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  if (!sidebarVisible || !documentVisible) return null;
  return (
    <>
      {connectedEnvironmentIds.map((environmentId) => (
        <EnvironmentAnytaskBoardPoller key={environmentId} environmentId={environmentId} />
      ))}
    </>
  );
});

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
