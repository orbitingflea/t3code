import type {
  HostMonitorMode,
  HostMonitorMount,
  HostMonitorSnapshot,
} from "@t3tools/contracts/fork/hostMonitor";

import {
  metricValue,
  type ProcessGroupMode,
  type ProcessSortBy,
  type SortDirection,
} from "./hostMonitor.ts";

const HOST_MONITOR_UNAVAILABLE_TEXT = "System monitor is unavailable on this host.";

export const HOST_MONITOR_COLLECTING_TEXT = "Collecting system metrics...";
export const NO_MATCHING_PROCESSES_TEXT = "No matching processes.";
export const PROCESS_ENDED_TEXT = "This process is no longer running.";
export const PROCESS_TREE_TITLE = "Process tree";
export const PROCESS_FILTER_PLACEHOLDER = "Filter processes...";

export const HOST_MONITOR_MODES: ReadonlyArray<{
  readonly value: HostMonitorMode;
  readonly label: string;
}> = [
  { value: "live", label: "Live" },
  { value: "ewma30s", label: "30s" },
  { value: "ewma5m", label: "5m" },
];

export const PROCESS_GROUP_MODES: ReadonlyArray<{
  readonly value: ProcessGroupMode;
  readonly label: string;
}> = [
  { value: "processes", label: "Processes" },
  { value: "programs", label: "Programs" },
  { value: "cgroups", label: "Cgroups" },
];

/** No new sample for this many sample intervals means the server sampler has stalled. */
const STALE_AFTER_SAMPLES = 5;
const MAX_MOUNTS = 3;

/** A snapshot and when this client received it. */
export interface ReceivedSnapshot {
  readonly snapshot: HostMonitorSnapshot;
  readonly receivedAt: number;
}

export type HostMonitorView =
  | { readonly status: "loading" | "warmingUp"; readonly stale: boolean }
  | { readonly status: "unavailable"; readonly reason: string; readonly stale: boolean }
  | (ReceivedSnapshot & {
      readonly status: "ready";
      /** Whether the latest poll failed. */
      readonly stale: boolean;
    });

type SnapshotIdentity = Pick<HostMonitorSnapshot, "version" | "sampledAt">;

export function resolveSnapshotReceivedAt(
  previous: { readonly snapshot: SnapshotIdentity; readonly receivedAt: number } | null,
  snapshot: SnapshotIdentity,
  observedAt: number,
): number {
  return previous !== null &&
    previous.receivedAt > 0 &&
    previous.snapshot.version === snapshot.version &&
    previous.snapshot.sampledAt === snapshot.sampledAt
    ? previous.receivedAt
    : observedAt;
}

/** Whether `shown` may be out of date: the latest poll failed or the sampler stopped. */
export function isSnapshotStale(
  shown: ReceivedSnapshot,
  pollFailed: boolean,
  now: number,
): boolean {
  return (
    pollFailed || now - shown.receivedAt > STALE_AFTER_SAMPLES * shown.snapshot.sampleIntervalMs
  );
}

/**
 * What the monitor shows: the snapshot, or why there is none. `held` stands in while paused and
 * until the first answer after resuming.
 */
export function resolveShownSnapshot(input: {
  readonly view: HostMonitorView;
  readonly held: ReceivedSnapshot | null;
  readonly paused: boolean;
  /** No environment to ask, or this client may not read it. */
  readonly unreadable: boolean;
}): { readonly shown: ReceivedSnapshot | null; readonly unavailableText: string | null } {
  const { view, held, paused } = input;
  const live = view.status === "ready" ? view : view.status === "loading" ? held : null;
  const shown = paused ? held : live;
  // A failed first request has no snapshot to show; polling keeps retrying behind this text.
  if (input.unreadable || (shown === null && view.stale)) {
    return { shown: null, unavailableText: HOST_MONITOR_UNAVAILABLE_TEXT };
  }
  return { shown, unavailableText: view.status === "unavailable" ? view.reason : null };
}

export interface ProcessSort {
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
}

export const DEFAULT_PROCESS_SORT: ProcessSort = { sortBy: "cpu", sortDir: "desc" };

/** The sort after choosing a column: CPU and memory stay highest first, the others flip. */
export function nextProcessSort(current: ProcessSort, chosen: ProcessSortBy): ProcessSort {
  if (chosen === "cpu" || chosen === "memory") return { sortBy: chosen, sortDir: "desc" };
  if (chosen === current.sortBy) {
    return { sortBy: chosen, sortDir: current.sortDir === "asc" ? "desc" : "asc" };
  }
  return { sortBy: chosen, sortDir: chosen === "uptime" ? "desc" : "asc" };
}

export function formatProcessCount(mode: ProcessGroupMode, count: number): string {
  if (mode === "programs") return count === 1 ? "1 program" : `${count} programs`;
  if (mode === "cgroups") return count === 1 ? "1 cgroup" : `${count} cgroups`;
  return count === 1 ? "1 process" : `${count} processes`;
}

export function processColumnLabel(inTree: boolean, mode: ProcessGroupMode): string {
  if (inTree || mode === "processes") return "Process";
  return mode === "programs" ? "Program" : "Cgroup";
}

export type LoadLevel = "idle" | "normal" | "warning" | "critical";

/** `cpu` counts one full core as 100. */
export function processCpuLevel(cpu: number | null): LoadLevel {
  if (cpu === null || cpu < 0.05) return "idle";
  if (cpu >= 150) return "critical";
  return cpu >= 75 ? "warning" : "normal";
}

export function processMemoryLevel(rss: number, memoryTotalBytes: number): LoadLevel {
  if (memoryTotalBytes <= 0) return "normal";
  const fraction = rss / memoryTotalBytes;
  if (fraction >= 0.4) return "critical";
  return fraction >= 0.2 ? "warning" : "normal";
}

export function memoryUsage(snapshot: HostMonitorSnapshot, mode: HostMonitorMode) {
  const used = metricValue(snapshot.memoryUsedBytes, mode);
  const total = snapshot.memoryTotalBytes;
  return { used, total, fraction: used === null || total <= 0 ? null : used / total };
}

export function mountFraction(mount: HostMonitorMount | undefined): number | null {
  return mount === undefined || mount.totalBytes <= 0 ? null : mount.usedBytes / mount.totalBytes;
}

/** The mounts worth showing: the root first, then the largest. */
export function shownMounts(
  mounts: ReadonlyArray<HostMonitorMount>,
): ReadonlyArray<HostMonitorMount> {
  return [...mounts]
    .sort((left, right) =>
      left.mountPoint === "/"
        ? -1
        : right.mountPoint === "/"
          ? 1
          : right.totalBytes - left.totalBytes,
    )
    .slice(0, MAX_MOUNTS);
}
