import type { HostMonitorMount } from "@t3tools/contracts/fork/hostMonitor";

export interface CpuTimes {
  readonly idle: number;
  readonly total: number;
}

export interface ProcStat {
  readonly overall: CpuTimes | null;
  readonly cores: ReadonlyMap<number, CpuTimes>;
}

export function parseProcStat(text: string): ProcStat {
  let overall: CpuTimes | null = null;
  const cores = new Map<number, CpuTimes>();
  for (const [, core, fields] of text.matchAll(/^cpu(\d*)\s+(.+)$/gm)) {
    // user nice system idle iowait irq softirq steal; guest time is already inside user and nice.
    const values = fields!.trim().split(/\s+/).slice(0, 8).map(Number);
    const times = {
      idle: values[3]! + (values[4] ?? 0),
      total: values.reduce((sum, value) => sum + value, 0),
    };
    if (core === "") overall = times;
    else cores.set(Number(core), times);
  }
  return { overall, cores };
}

function parseKilobyteFields(text: string): ReadonlyMap<string, number> {
  const values = new Map<string, number>();
  for (const [, key, kilobytes] of text.matchAll(/^(\w+):\s+(\d+) kB$/gm)) {
    values.set(key!, Number(kilobytes) * 1024);
  }
  return values;
}

export interface HostMemory {
  readonly totalBytes: number;
  readonly availableBytes: number | null;
  readonly activeBytes: number | null;
  readonly cacheBytes: number | null;
}

export function parseProcMeminfo(text: string): HostMemory {
  const values = parseKilobyteFields(text);
  const cached = values.get("Cached");
  return {
    totalBytes: values.get("MemTotal") ?? 0,
    availableBytes: values.get("MemAvailable") ?? null,
    activeBytes: values.get("Active") ?? null,
    cacheBytes: cached === undefined ? null : cached + (values.get("Buffers") ?? 0),
  };
}

/** Local disk filesystems; network, FUSE and virtual filesystems are left out by construction. */
const LOCAL_FILESYSTEMS = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "apfs",
  "hfsplus",
  "bcachefs",
]);

export interface MountEntry extends Pick<HostMonitorMount, "mountPoint" | "device"> {
  readonly deviceId: string;
}

function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Local filesystem mounts, shortest path first, so `/` leads its device. The last mount on a path
 * hides the earlier ones. An OverlayFS counts only at `/`, the root of a container; elsewhere it is
 * another container's root seen from the host.
 */
export function parseProcMountinfo(text: string): ReadonlyArray<MountEntry> {
  const byMountPoint = new Map<string, MountEntry & { readonly fsType: string }>();
  for (const line of text.split("\n")) {
    const [head, tail] = line.split(" - ");
    if (tail === undefined) continue;
    const [, , deviceId, , mountPoint] = head!.split(" ");
    const [fsType, device] = tail.split(" ");
    if (!deviceId || !mountPoint || !fsType || !device) continue;
    byMountPoint.set(mountPoint, {
      mountPoint: decodeMountField(mountPoint),
      device: decodeMountField(device),
      deviceId,
      fsType,
    });
  }
  return [...byMountPoint.values()]
    .filter(
      ({ fsType, mountPoint }) =>
        LOCAL_FILESYSTEMS.has(fsType) || (fsType === "overlay" && mountPoint === "/"),
    )
    .toSorted((left, right) => left.mountPoint.length - right.mountPoint.length);
}

/** Devices stacked on other listed disks, or with no disk under them. */
const VIRTUAL_BLOCK_DEVICE = /^(loop|ram|dm-|md|sr|zram|bcache)/;

export interface DiskTotals {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** Keeps whole disks only. The kernel names a partition `sda1`, or `nvme0n1p1` after a digit. */
export function parseProcDiskstats(text: string): ReadonlyMap<string, DiskTotals> {
  const devices = new Map<string, DiskTotals>();
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    if (name === undefined || fields.length < 10 || VIRTUAL_BLOCK_DEVICE.test(name)) continue;
    // `/proc/diskstats` counts 512-byte sectors whatever the device's block size.
    devices.set(name, {
      readBytes: Number(fields[5]) * 512,
      writeBytes: Number(fields[9]) * 512,
    });
  }
  return new Map(
    [...devices].filter(([name]) => {
      const disk = /^(.*\d)p\d+$/.exec(name)?.[1] ?? /^(.*\D)\d+$/.exec(name)?.[1];
      return disk === undefined || !devices.has(disk);
    }),
  );
}

const PF_KTHREAD = 0x00200000;

export interface PidStat {
  readonly name: string;
  readonly ppid: number;
  readonly isKernelThread: boolean;
  readonly cpuTicks: number;
  readonly childrenCpuTicks: number;
  readonly startTimeTicks: string;
}

export function parseProcPidStat(text: string): PidStat | null {
  // `comm` may hold spaces and parentheses, so it spans the first `(` to the last `)`.
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  const fields = text.slice(close + 2).split(" ");
  const startTimeTicks = fields[19];
  if (open === -1 || startTimeTicks === undefined) return null;
  return {
    name: text.slice(open + 1, close),
    ppid: Number(fields[1]),
    isKernelThread: (Number(fields[6]) & PF_KTHREAD) !== 0,
    cpuTicks: Number(fields[11]) + Number(fields[12]),
    childrenCpuTicks: Number(fields[13]) + Number(fields[14]),
    startTimeTicks,
  };
}

export interface PidStatus {
  readonly uid: number | null;
  readonly rssBytes: number;
}

export function parseProcPidStatus(text: string): PidStatus {
  const uid = /^Uid:\s+(\d+)/m.exec(text)?.[1];
  return {
    uid: uid === undefined ? null : Number(uid),
    rssBytes: parseKilobyteFields(text).get("VmRSS") ?? 0,
  };
}

/** The unified cgroup v2 path, or `null` when the process sits outside this cgroup namespace. */
export function parseProcPidCgroup(text: string): string | null {
  const path = /^0::(\/.*)$/m.exec(text)?.[1];
  return path === undefined || path.split("/").includes("..") ? null : path;
}

export function parseCgroupCpuSeconds(text: string): number | null {
  const usec = /^usage_usec (\d+)$/m.exec(text)?.[1];
  return usec === undefined ? null : Number(usec) / 1_000_000;
}

export function parsePasswd(text: string): ReadonlyMap<number, string> {
  const users = new Map<number, string>();
  for (const line of text.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && uid && !users.has(Number(uid))) users.set(Number(uid), name);
  }
  return users;
}

const MAX_COMMAND_CHARS = 512;

/** The full command line, as `htop` shows it, or `comm` when that is empty. */
export function formatCommandLine(cmdline: string, comm: string): string {
  const command = cmdline.replaceAll("\0", " ").trim();
  if (command === "") return comm;
  return command.length <= MAX_COMMAND_CHARS
    ? command
    : `${command.slice(0, MAX_COMMAND_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
