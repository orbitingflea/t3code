import { useAtomValue } from "@effect/atom-react";
import {
  createHostMonitorViewAtoms,
  IDLE_HOST_MONITOR_VIEW_ATOM,
} from "@t3tools/client-runtime/fork/host-monitor-state";
import {
  HOST_MONITOR_COLLECTING_TEXT,
  type ReceivedSnapshot,
  resolveShownSnapshot,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostMonitorMode } from "@t3tools/contracts/fork/hostMonitor";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScopeDenied } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";

const hostMonitorViewAtom = createHostMonitorViewAtoms(connectionAtomRuntime);

interface HostMonitorState {
  readonly mode: HostMonitorMode;
  /** The machine last chosen, and the sample it is paused on. Choosing another ends the pause. */
  readonly machine: {
    readonly environmentId: EnvironmentId;
    readonly pausedOn: ReceivedSnapshot | null;
  } | null;
}

/** Kept while no screen reads it: a thread chooses the machine before the tab opens. */
const hostMonitorStateAtom = Atom.make<HostMonitorState>({ mode: "live", machine: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:host-monitor-state"),
);

export function setMonitorMode(mode: HostMonitorMode): void {
  appAtomRegistry.update(hostMonitorStateAtom, (state) => ({ ...state, mode }));
}

/** Monitors a machine from now on: that of a thread as it comes into view, or one picked by hand. */
export function monitorMachine(environmentId: EnvironmentId): void {
  appAtomRegistry.update(hostMonitorStateAtom, (state) =>
    state.machine?.environmentId === environmentId
      ? state
      : { ...state, machine: { environmentId, pausedOn: null } },
  );
}

export function pauseMonitor(environmentId: EnvironmentId, pausedOn: ReceivedSnapshot): void {
  appAtomRegistry.update(hostMonitorStateAtom, (state) => ({
    ...state,
    machine: { environmentId, pausedOn },
  }));
}

export function resumeMonitor(environmentId: EnvironmentId): void {
  appAtomRegistry.update(hostMonitorStateAtom, (state) => ({
    ...state,
    machine: { environmentId, pausedOn: null },
  }));
}

/** The machine last chosen. Until there is one, that of the last thread before the app started. */
export function useMonitorEnvironment() {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const chosenId = useAtomValue(hostMonitorStateAtom, (state) => state.machine?.environmentId);
  const lastThreadId = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.lastThreadProject?.environmentId,
  );
  const environment =
    environments.find((entry) => entry.environmentId === chosenId) ??
    environments.find((entry) => entry.environmentId === lastThreadId) ??
    environments.find((entry) => entry.connectionState === "connected") ??
    environments[0] ??
    null;
  return { environments, environment };
}

/** The snapshot a process tree starts from, so it opens filled in and keeps a paused sample. */
let treeSnapshot: { environmentId: EnvironmentId; received: ReceivedSnapshot } | null = null;

export function keepSnapshotForTree(environmentId: EnvironmentId, received: ReceivedSnapshot) {
  treeSnapshot = { environmentId, received };
}

export function snapshotForTree(environmentId: EnvironmentId): ReceivedSnapshot | null {
  return treeSnapshot?.environmentId === environmentId ? treeSnapshot.received : null;
}

/** The snapshot to show for one machine, polled only while its screen is in view and not paused. */
export function useMonitorSnapshot(
  environmentId: EnvironmentId | null,
  initial: ReceivedSnapshot | null = null,
) {
  const { mode, machine } = useAtomValue(hostMonitorStateAtom);
  const environment = useAtomValue(
    workspaceConnections.environmentsAtom,
    (environments) => environments.find((entry) => entry.environmentId === environmentId) ?? null,
  );
  const pausedOn = machine?.environmentId === environmentId ? machine.pausedOn : null;
  const paused = pausedOn !== null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const denied = useEnvironmentScopeDenied(environmentId, AuthEnvironmentMaintainScope);
  const polling = environmentId !== null && focused && foreground && !paused && !denied;
  const view = useAtomValue(
    polling ? hostMonitorViewAtom(environmentId) : IDLE_HOST_MONITOR_VIEW_ATOM,
  );
  const [held, setHeld] = useState(initial ?? pausedOn);
  const received = view.status === "ready" ? view : null;
  if (view.status !== "loading" && received !== held) setHeld(received);

  const { shown, unavailableText } = resolveShownSnapshot({
    view,
    held,
    paused,
    unreadable: environmentId === null || denied,
  });
  const disconnected =
    environment !== null &&
    environment.connectionState !== "connected" &&
    environment.connectionState !== "connecting";
  const message =
    shown === null && disconnected
      ? `${environment.environmentLabel} is not connected.`
      : (unavailableText ?? (shown === null ? HOST_MONITOR_COLLECTING_TEXT : null));
  return { mode, paused, polling, pollFailed: view.stale, shown, message };
}
