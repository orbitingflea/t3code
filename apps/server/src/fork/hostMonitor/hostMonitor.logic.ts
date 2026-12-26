import type {
  HostMonitorHistoryPoint,
  HostMonitorMetricTriplet,
  HostMonitorMount,
  HostMonitorProcess,
  HostMonitorSnapshot,
} from "@t3tools/contracts/fork/hostMonitor";

import type { CpuTimes, DiskTotals, HostMemory, ProcStat } from "./procfs.ts";

export const HISTORY_LIMIT = 60;

/** One counter reading. CPU seconds are cumulative; children are counted once reaped. */
export interface RawProcess extends Omit<
  HostMonitorProcess,
  "isT3Process" | "cpuPercent" | "childrenCpuPercent" | "cgroup" | "rssBytes"
> {
  readonly cgroup: string | null;
  readonly cpuSeconds: number;
  readonly childrenCpuSeconds: number;
  readonly rssBytes: number;
}

export interface VitalsSample {
  readonly monoMs: number;
  readonly hostname: string;
  readonly cpu: ProcStat;
  readonly memory: HostMemory;
  readonly disk: ReadonlyMap<string, DiskTotals>;
}

export interface ProcessSample {
  readonly monoMs: number;
  readonly mounts: ReadonlyArray<HostMonitorMount>;
  readonly processes: ReadonlyArray<RawProcess>;
  /** Cumulative CPU seconds of each leaf cgroup. */
  readonly cgroups: ReadonlyMap<string, number>;
}

/** An exponential average over the time seen so far: `sum / weight`, with `weight` up to 1. */
interface Average {
  readonly sum: number;
  readonly weight: number;
}

interface Metric {
  readonly live: number | null;
  readonly average30s: Average;
  readonly average5m: Average;
}

const NO_AVERAGE: Average = { sum: 0, weight: 0 };
const NO_METRIC: Metric = { live: null, average30s: NO_AVERAGE, average5m: NO_AVERAGE };

function stepAverage(previous: Average, live: number, dtMs: number, halfLifeMs: number): Average {
  const decay = 0.5 ** (dtMs / halfLifeMs);
  return {
    sum: previous.sum * decay + live * (1 - decay),
    weight: previous.weight * decay + (1 - decay),
  };
}

function stepMetric(previous: Metric | undefined, live: number | null, dtMs: number): Metric {
  if (live === null) return NO_METRIC;
  const { average30s, average5m } = previous ?? NO_METRIC;
  return {
    live,
    average30s: stepAverage(average30s, live, dtMs, 30_000),
    average5m: stepAverage(average5m, live, dtMs, 300_000),
  };
}

function toTriplet(metric: Metric, digits: number): HostMonitorMetricTriplet {
  const factor = 10 ** digits;
  const round = (value: number | null) =>
    value === null ? null : Math.round(value * factor) / factor;
  const average = ({ sum, weight }: Average) => round(weight === 0 ? metric.live : sum / weight);
  return {
    live: round(metric.live),
    ewma30s: average(metric.average30s),
    ewma5m: average(metric.average5m),
  };
}

interface VitalsState {
  readonly sample: VitalsSample;
  readonly cpuTotal: Metric;
  readonly cores: ReadonlyMap<number, Metric>;
  readonly memoryUsedBytes: Metric;
  readonly memoryUsedFraction: Metric;
  readonly diskReadBytesPerSec: Metric;
  readonly diskWriteBytesPerSec: Metric;
  readonly history: ReadonlyArray<HostMonitorHistoryPoint>;
}

interface ProcessState {
  readonly raw: RawProcess;
  readonly cpuPercent: Metric;
  readonly childrenCpuPercent: Metric;
  readonly rssBytes: Metric;
}

interface ProcessesState {
  /** False for the first sample, which has no previous reading to compute CPU from. */
  readonly compared: boolean;
  readonly sample: ProcessSample;
  readonly processes: ReadonlyMap<string, ProcessState>;
  readonly cgroups: ReadonlyMap<string, Metric>;
}

export interface HostMonitorState {
  readonly version: number;
  readonly sampledAt: number;
  readonly vitals: VitalsState | null;
  readonly processes: ProcessesState | null;
}

export const initialHostMonitorState: HostMonitorState = {
  version: 0,
  sampledAt: 0,
  vitals: null,
  processes: null,
};

function busyFraction(previous: CpuTimes | null | undefined, next: CpuTimes | null) {
  if (!previous || !next) return null;
  const total = next.total - previous.total;
  const idle = next.idle - previous.idle;
  // Counters go back after a CPU goes offline and returns; skip that interval.
  return total <= 0 || idle < 0 || idle > total ? null : 1 - idle / total;
}

/** Counts only disks present in both samples, so hotplug never creates a spike. */
function diskBytesPerSec(
  previous: VitalsSample | undefined,
  next: VitalsSample,
  field: keyof DiskTotals,
): number | null {
  if (previous === undefined || next.monoMs <= previous.monoMs) return null;
  let bytes: number | null = null;
  for (const [device, totals] of next.disk) {
    const before = previous.disk.get(device);
    if (before === undefined || totals[field] < before[field]) continue;
    bytes = (bytes ?? 0) + totals[field] - before[field];
  }
  return bytes === null ? null : (bytes * 1000) / (next.monoMs - previous.monoMs);
}

export function addVitals(
  state: HostMonitorState,
  sample: VitalsSample,
  sampledAt: number,
): HostMonitorState {
  const previous = state.vitals;
  const before = previous?.sample;
  const dtMs = before === undefined ? 0 : sample.monoMs - before.monoMs;
  const { totalBytes, availableBytes } = sample.memory;
  const usedBytes =
    totalBytes === 0 || availableBytes === null ? null : totalBytes - availableBytes;

  const metrics = {
    cpuTotal: stepMetric(
      previous?.cpuTotal,
      busyFraction(before?.cpu.overall, sample.cpu.overall),
      dtMs,
    ),
    memoryUsedFraction: stepMetric(
      previous?.memoryUsedFraction,
      usedBytes === null ? null : usedBytes / totalBytes,
      dtMs,
    ),
    diskReadBytesPerSec: stepMetric(
      previous?.diskReadBytesPerSec,
      diskBytesPerSec(before, sample, "readBytes"),
      dtMs,
    ),
    diskWriteBytesPerSec: stepMetric(
      previous?.diskWriteBytesPerSec,
      diskBytesPerSec(before, sample, "writeBytes"),
      dtMs,
    ),
  };

  return {
    ...state,
    version: state.version + 1,
    sampledAt,
    vitals: {
      ...metrics,
      sample,
      cores: new Map(
        [...sample.cpu.cores].map(([id, times]) => [
          id,
          stepMetric(previous?.cores.get(id), busyFraction(before?.cpu.cores.get(id), times), dtMs),
        ]),
      ),
      memoryUsedBytes: stepMetric(previous?.memoryUsedBytes, usedBytes, dtMs),
      // The first sample only seeds counters; rates exist from the second one on.
      history:
        previous === null
          ? []
          : [
              ...previous.history.slice(1 - HISTORY_LIMIT),
              {
                sampledAt,
                cpu: toTriplet(metrics.cpuTotal, 4),
                memoryUsedFraction: toTriplet(metrics.memoryUsedFraction, 4),
                diskReadBytesPerSec: toTriplet(metrics.diskReadBytesPerSec, 0),
                diskWriteBytesPerSec: toTriplet(metrics.diskWriteBytesPerSec, 0),
              },
            ],
    },
  };
}

function processKey({ pid, startTimeTicks }: RawProcess): string {
  return `${pid}:${startTimeTicks}`;
}

/**
 * Reaping a child adds its whole lifetime CPU to its parent's counter. This is the part already
 * counted while each exited process ran, keyed by the nearest ancestor that is still alive.
 */
function alreadyCountedChildCpu(
  previous: ReadonlyArray<RawProcess>,
  next: ReadonlyArray<RawProcess>,
): ReadonlyMap<string, number> {
  const alive = new Set(next.map(processKey));
  const previousByPid = new Map(previous.map((process) => [process.pid, process]));
  const counted = new Map<string, number>();
  for (const process of previous) {
    if (alive.has(processKey(process))) continue;
    const visited = new Set<RawProcess>([process]);
    let ancestor = previousByPid.get(process.ppid);
    while (ancestor && !alive.has(processKey(ancestor)) && !visited.has(ancestor)) {
      visited.add(ancestor);
      ancestor = previousByPid.get(ancestor.ppid);
    }
    if (ancestor === undefined) continue;
    const key = processKey(ancestor);
    const lifetime = process.cpuSeconds + process.childrenCpuSeconds;
    counted.set(key, (counted.get(key) ?? 0) + lifetime);
  }
  return counted;
}

const counterDelta = (previous: number | undefined, next: number) =>
  previous === undefined || next < previous ? null : next - previous;

export function addProcesses(
  state: HostMonitorState,
  sample: ProcessSample,
  sampledAt: number,
): HostMonitorState {
  const previous = state.processes;
  const dtMs = previous === null ? 0 : sample.monoMs - previous.sample.monoMs;
  const toPercent = (cpuSeconds: number | null) =>
    cpuSeconds === null || dtMs <= 0 ? null : (cpuSeconds / dtMs) * 100_000;

  const cgroupDeltas = new Map(
    [...sample.cgroups].map(([path, seconds]) => [
      path,
      counterDelta(previous?.sample.cgroups.get(path), seconds),
    ]),
  );
  const alreadyCounted = alreadyCountedChildCpu(previous?.sample.processes ?? [], sample.processes);
  const deltas = sample.processes.map((raw) => {
    const key = processKey(raw);
    const before = previous?.processes.get(key);
    const children = counterDelta(before?.raw.childrenCpuSeconds, raw.childrenCpuSeconds);
    return {
      key,
      raw,
      before,
      self: counterDelta(before?.raw.cpuSeconds, raw.cpuSeconds),
      children: children === null ? null : Math.max(0, children - (alreadyCounted.get(key) ?? 0)),
    };
  });

  const sums = new Map<string, { self: number; children: number }>();
  for (const { raw, self, children } of deltas) {
    if (raw.cgroup === null) continue;
    const sum = sums.get(raw.cgroup) ?? { self: 0, children: 0 };
    sum.self += self ?? 0;
    sum.children += children ?? 0;
    sums.set(raw.cgroup, sum);
  }
  /** Reaped CPU can never exceed what the cgroup itself used beyond its live processes. */
  const childrenScale = (cgroup: string | null) => {
    const used = cgroup === null ? null : (cgroupDeltas.get(cgroup) ?? null);
    const sum = cgroup === null ? undefined : sums.get(cgroup);
    if (used === null || sum === undefined || sum.children === 0) return 1;
    return Math.min(1, Math.max(0, used - sum.self) / sum.children);
  };

  return {
    ...state,
    version: state.version + 1,
    sampledAt,
    processes: {
      compared: previous !== null,
      sample,
      processes: new Map(
        deltas.map(({ key, raw, before, self, children }) => [
          key,
          {
            raw,
            cpuPercent: stepMetric(before?.cpuPercent, toPercent(self), dtMs),
            childrenCpuPercent: stepMetric(
              before?.childrenCpuPercent,
              toPercent(children === null ? null : children * childrenScale(raw.cgroup)),
              dtMs,
            ),
            rssBytes: stepMetric(before?.rssBytes, raw.rssBytes, before === undefined ? 0 : dtMs),
          },
        ]),
      ),
      cgroups: new Map(
        [...cgroupDeltas].map(([path, seconds]) => [
          path,
          stepMetric(previous?.cgroups.get(path), toPercent(seconds), dtMs),
        ]),
      ),
    },
  };
}

function collectDescendants(
  processes: ReadonlyArray<RawProcess>,
  rootPid: number,
): ReadonlySet<number> {
  const children = Map.groupBy(processes, (process) => process.ppid);
  const found = new Set([rootPid]);
  // A Set iterates over entries added during the loop, so this walks the whole tree.
  for (const pid of found) {
    for (const child of children.get(pid) ?? []) found.add(child.pid);
  }
  return found;
}

/** The wire snapshot, or `null` until both samples have a previous reading to compare with. */
export function toHostMonitorSnapshot(
  state: HostMonitorState,
  context: { readonly sampleIntervalMs: number; readonly serverPid: number },
): HostMonitorSnapshot | null {
  const { vitals, processes } = state;
  if (vitals === null || !processes?.compared || vitals.history.length === 0) return null;
  const { hostname, cpu, memory } = vitals.sample;
  const t3Pids = collectDescendants(processes.sample.processes, context.serverPid);

  return {
    version: state.version,
    sampledAt: state.sampledAt,
    sampleIntervalMs: context.sampleIntervalMs,
    hostname,
    platform: "linux",
    cpuCount: cpu.cores.size,
    cpuTotal: toTriplet(vitals.cpuTotal, 4),
    cpuCores: [...vitals.cores].map(([id, metric]) => ({ id, utilization: toTriplet(metric, 4) })),
    memoryTotalBytes: memory.totalBytes,
    memoryUsedBytes: toTriplet(vitals.memoryUsedBytes, 0),
    memoryAvailableBytes: memory.availableBytes,
    memoryActiveBytes: memory.activeBytes,
    memoryCacheBytes: memory.cacheBytes,
    mounts: processes.sample.mounts,
    diskReadBytesPerSec: toTriplet(vitals.diskReadBytesPerSec, 0),
    diskWriteBytesPerSec: toTriplet(vitals.diskWriteBytesPerSec, 0),
    history: vitals.history,
    processes: [...processes.processes.values()].map(
      ({ raw, cpuPercent, childrenCpuPercent, rssBytes }) => ({
        pid: raw.pid,
        ppid: raw.ppid,
        startTimeTicks: raw.startTimeTicks,
        uid: raw.uid,
        user: raw.user,
        name: raw.name,
        command: raw.command,
        uptimeSeconds: raw.uptimeSeconds,
        cgroup: raw.cgroup,
        isT3Process: t3Pids.has(raw.pid),
        cpuPercent: toTriplet(cpuPercent, 1),
        childrenCpuPercent: toTriplet(childrenCpuPercent, 1),
        rssBytes: toTriplet(rssBytes, 0),
      }),
    ),
    cgroups: [...processes.cgroups].map(([path, metric]) => ({
      path,
      cpuPercent: toTriplet(metric, 1),
    })),
  };
}
