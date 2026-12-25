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

interface MonitorSettings {
  readonly mode: HostMonitorMode;
  readonly pausedEnvironmentId: EnvironmentId | null;
  /** The machine picked by hand, which holds until the user opens a thread on another machine. */
  readonly picked: {
    readonly environmentId: EnvironmentId;
    readonly threadEnvironmentId: string | null;
  } | null;
}

/** Shared by the monitor and the process tree opened from it. */
export const monitorSettingsAtom = Atom.make<MonitorSettings>({
  mode: "live",
  pausedEnvironmentId: null,
  picked: null,
}).pipe(Atom.setIdleTTL(0), Atom.withLabel("nitro:host-monitor-settings"));

export function updateMonitorSettings(patch: Partial<MonitorSettings>): void {
  appAtomRegistry.update(monitorSettingsAtom, (settings) => ({ ...settings, ...patch }));
}

/** The machine to monitor: one picked by hand, else that of the last opened thread. */
export function useMonitorEnvironment() {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const picked = useAtomValue(monitorSettingsAtom, (settings) => settings.picked);
  const threadEnvironmentId = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.lastThreadProject?.environmentId ?? null,
  );
  const pickedId =
    picked?.threadEnvironmentId === threadEnvironmentId ? picked.environmentId : undefined;
  const environment =
    environments.find((entry) => entry.environmentId === pickedId) ??
    environments.find((entry) => entry.environmentId === threadEnvironmentId) ??
    environments.find((entry) => entry.connectionState === "connected") ??
    environments[0] ??
    null;
  const pick = (environmentId: EnvironmentId) =>
    updateMonitorSettings({
      picked: { environmentId, threadEnvironmentId },
      pausedEnvironmentId: null,
    });
  return { environments, environment, pick };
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
  const { mode, pausedEnvironmentId } = useAtomValue(monitorSettingsAtom);
  const environment = useAtomValue(
    workspaceConnections.environmentsAtom,
    (environments) => environments.find((entry) => entry.environmentId === environmentId) ?? null,
  );
  const paused = environmentId !== null && pausedEnvironmentId === environmentId;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const denied = useEnvironmentScopeDenied(environmentId, AuthEnvironmentMaintainScope);
  const polling = environmentId !== null && focused && foreground && !paused && !denied;
  const view = useAtomValue(
    polling ? hostMonitorViewAtom(environmentId) : IDLE_HOST_MONITOR_VIEW_ATOM,
  );
  const [held, setHeld] = useState(initial);
  const received = view.status === "ready" ? view : null;
  if (view.status !== "loading" && received !== held) setHeld(received);

  const { shown, unavailableText } = resolveShownSnapshot({
    view,
    held,
    paused,
    unreadable: environmentId === null || denied,
  });
  const offline =
    environment?.connectionState === "offline" ||
    environment?.connectionState === "available" ||
    environment?.connectionState === "error" ||
    environment?.connectionState === "unsupported";
  const message =
    shown === null && offline
      ? `${environment.environmentLabel} is not connected.`
      : (unavailableText ?? (shown === null ? HOST_MONITOR_COLLECTING_TEXT : null));
  return { mode, paused, polling, pollFailed: view.stale, shown, message };
}
