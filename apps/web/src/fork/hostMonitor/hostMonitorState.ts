import { useAtomValue } from "@effect/atom-react";
import {
  createHostMonitorViewAtoms,
  IDLE_HOST_MONITOR_VIEW_ATOM,
} from "@t3tools/client-runtime/fork/host-monitor-state";
import type { HostMonitorView } from "@t3tools/client-runtime/fork/host-monitor-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime";

const hostMonitorViewAtom = createHostMonitorViewAtoms(connectionAtomRuntime);

/** The host monitor answer for `environmentId`, polled while read; `null` stops polling. */
export function useHostMonitorSnapshot(environmentId: EnvironmentId | null): HostMonitorView {
  return useAtomValue(
    environmentId === null ? IDLE_HOST_MONITOR_VIEW_ATOM : hostMonitorViewAtom(environmentId),
  );
}
