import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { AnytaskState } from "@t3tools/contracts/fork/anytaskDashboard";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { memo, useSyncExternalStore } from "react";

import { useSidebarVisibility } from "../../components/ui/sidebar";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { anytaskBoardAtom, anytaskThreadRollupAtom, EMPTY_ANYTASK_INPUT } from "./anytaskState";

type DisplayAnytaskState = Exclude<AnytaskState, "todo">;

// Match Discord's single-code-point emoji prefixes without U+FE0F variation selectors.
const ANYTASK_STATUS_EMOJI: Readonly<Record<DisplayAnytaskState, string>> = {
  blocked: "\u{1f514}",
  in_progress: "\u23e9",
  done: "\u2705",
};

const EMPTY_THREAD_ROLLUP_ATOM = Atom.make<Readonly<Record<string, AnytaskState>>>({}).pipe(
  Atom.withLabel("environment-data:anytask-thread-rollup:empty"),
);

const IDLE_POLL_MOUNT_ATOM = Atom.make(null).pipe(
  Atom.withLabel("environment-data:anytask-board:idle"),
);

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
      : IDLE_POLL_MOUNT_ATOM,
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
    canReadFilesystem ? anytaskThreadRollupAtom(environmentId) : EMPTY_THREAD_ROLLUP_ATOM,
    (rollup): DisplayAnytaskState | null => {
      const value = Object.hasOwn(rollup, threadId) ? rollup[threadId] : undefined;
      return value === "blocked" || value === "in_progress" || value === "done" ? value : null;
    },
  );
  if (state === null) return null;
  return (
    <span
      aria-hidden="true"
      data-slot="sidebar-thread-task-status"
      data-task-state={state}
    >{`${ANYTASK_STATUS_EMOJI[state]} `}</span>
  );
});
