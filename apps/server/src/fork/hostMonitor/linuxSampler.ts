// oxlint-disable effecttsgo/node-builtin-import -- one scan reads thousands of /proc files, which is several times cheaper synchronously, and statfs has no Effect API.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { HostMonitorMount } from "@t3tools/contracts/fork/hostMonitor";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProcessSample, RawProcess, VitalsSample } from "./hostMonitor.logic.ts";
import {
  formatCommandLine,
  parseCgroupCpuSeconds,
  parsePasswd,
  parseProcDiskstats,
  parseProcMeminfo,
  parseProcMountinfo,
  parseProcPidCgroup,
  parseProcPidStat,
  parseProcPidStatus,
  parseProcStat,
  type MountEntry,
} from "./procfs.ts";

/** Linux reports these counters in USER_HZ, which is 100 on every architecture Node supports. */
const CLOCK_TICKS_PER_SECOND = 100;
const monotonicMs = Effect.clockWith((clock) =>
  Effect.sync(() => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)),
);
const PROCESS_BATCH_SIZE = 64;
const MOUNT_PROBE_TIMEOUT_MS = 1_000;
const MAX_NODE_PROBES = 2;

export interface HostSampler {
  readonly vitals: Effect.Effect<VitalsSample>;
  readonly processes: Effect.Effect<ProcessSample>;
}

function readText(path: string): string {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

async function isolatedStatfs(path: string) {
  const { stdout } = await execFile("stat", ["-f", "-c", "%S %b %f %a", "--", path], {
    timeout: MOUNT_PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [bsize, blocks, bfree, bavail] = stdout.trim().split(/\s+/);
  return {
    bsize: Number(bsize),
    blocks: Number(blocks),
    bfree: Number(bfree),
    bavail: Number(bavail),
  };
}

async function statMount(entry: MountEntry, isolated: boolean): Promise<HostMonitorMount | null> {
  const path = `${entry.mountPoint}/`;
  const { blocks, bsize, bfree, bavail } = isolated
    ? await isolatedStatfs(path)
    : await NodeFSP.statfs(path);
  const totalBytes = blocks * bsize;
  const freeBytes = bavail > bfree ? 0 : Math.max(0, bavail * bsize);
  const usedBytes = Math.max(0, (blocks - bfree) * bsize);
  if (totalBytes <= 0 || ![totalBytes, freeBytes, usedBytes].every(Number.isSafeInteger))
    return null;
  return { mountPoint: entry.mountPoint, device: entry.device, totalBytes, freeBytes, usedBytes };
}

/** Hung probes cannot be cancelled and each holds one of Node's four default libuv threads. */
function makeMountReader() {
  const probing = new Set<string>();
  return Effect.fnUntraced(function* (entries: ReadonlyArray<MountEntry>) {
    const mounts = new Map<string, HostMonitorMount>();
    for (const entry of entries) {
      if (mounts.has(entry.deviceId) || probing.has(entry.deviceId)) continue;
      const isolated = probing.size >= MAX_NODE_PROBES;
      probing.add(entry.deviceId);
      const mount = yield* Effect.promise(() =>
        statMount(entry, isolated)
          .catch(() => null)
          .finally(() => probing.delete(entry.deviceId)),
      ).pipe(Effect.timeoutOption(MOUNT_PROBE_TIMEOUT_MS), Effect.map(Option.getOrNull));
      if (mount !== null) mounts.set(entry.deviceId, mount);
    }
    return [...mounts.values()].toSorted((left, right) =>
      left.mountPoint.localeCompare(right.mountPoint),
    );
  });
}

/** Cumulative CPU seconds of each observed cgroup without an observed descendant. */
function readLeafCgroups(
  cgroupRoot: string,
  processes: ReadonlyArray<RawProcess>,
): ReadonlyMap<string, number> {
  const observed = new Set<string>();
  const parents = new Set(["/"]);
  for (const { cgroup } of processes) {
    if (cgroup === null || observed.has(cgroup)) continue;
    observed.add(cgroup);
    for (let path = NodePath.dirname(cgroup); path !== "/"; path = NodePath.dirname(path)) {
      parents.add(path);
    }
  }
  const cpuSeconds = new Map<string, number>();
  for (const path of observed) {
    if (parents.has(path)) continue;
    const seconds = parseCgroupCpuSeconds(readText(`${cgroupRoot}${path}/cpu.stat`));
    if (seconds !== null) cpuSeconds.set(path, seconds);
  }
  return cpuSeconds;
}

export function makeLinuxSampler(options?: {
  readonly procRoot: string;
  readonly cgroupRoot: string;
}): HostSampler {
  const { procRoot, cgroupRoot } = options ?? {
    procRoot: "/proc",
    cgroupRoot: "/sys/fs/cgroup",
  };
  const users = parsePasswd(readText("/etc/passwd"));
  const readMounts = makeMountReader();

  const readProcess = (pid: string, systemUptimeSeconds: number): RawProcess | null => {
    const base = `${procRoot}/${pid}`;
    const stat = parseProcPidStat(readText(`${base}/stat`));
    if (stat === null || stat.isKernelThread) return null;
    const { uid, rssBytes } = parseProcPidStatus(readText(`${base}/status`));
    const startedSeconds = Number(stat.startTimeTicks) / CLOCK_TICKS_PER_SECOND;
    return {
      pid: Number(pid),
      ppid: stat.ppid,
      startTimeTicks: stat.startTimeTicks,
      uid,
      user: uid === null ? null : (users.get(uid) ?? String(uid)),
      name: stat.name,
      command: formatCommandLine(readText(`${base}/cmdline`), stat.name),
      uptimeSeconds: Number.isNaN(systemUptimeSeconds)
        ? null
        : Math.max(0, Math.floor(systemUptimeSeconds - startedSeconds)),
      cgroup: parseProcPidCgroup(readText(`${base}/cgroup`)),
      cpuSeconds: stat.cpuTicks / CLOCK_TICKS_PER_SECOND,
      childrenCpuSeconds: stat.childrenCpuTicks / CLOCK_TICKS_PER_SECOND,
      rssBytes,
    };
  };

  return {
    vitals: Effect.map(monotonicMs, (monoMs) => ({
      monoMs,
      hostname: NodeOS.hostname(),
      cpu: parseProcStat(readText(`${procRoot}/stat`)),
      memory: parseProcMeminfo(readText(`${procRoot}/meminfo`)),
      disk: parseProcDiskstats(readText(`${procRoot}/diskstats`)),
    })),
    processes: Effect.gen(function* () {
      const mounts = yield* readMounts(parseProcMountinfo(readText(`${procRoot}/self/mountinfo`)));
      // Read the clock after mount probing, which may wait on a slow disk.
      const monoMs = yield* monotonicMs;
      const systemUptimeSeconds = Number.parseFloat(readText(`${procRoot}/uptime`));
      const pids = NodeFS.readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
      const processes: RawProcess[] = [];
      for (const [index, pid] of pids.entries()) {
        const process = readProcess(pid, systemUptimeSeconds);
        if (process !== null) processes.push(process);
        // Let requests run between batches.
        if (index % PROCESS_BATCH_SIZE === PROCESS_BATCH_SIZE - 1) yield* Effect.yieldNow;
      }
      return { monoMs, mounts, processes, cgroups: readLeafCgroups(cgroupRoot, processes) };
    }),
  };
}
