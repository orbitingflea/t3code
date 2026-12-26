import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { makeLinuxSampler } from "./linuxSampler.ts";

const PF_KTHREAD = 0x00200000;

function statLine(pid: number, comm: string, ppid: number, start: number, flags = 0x400100) {
  const fields = Array.from({ length: 50 }, () => "0");
  fields[0] = "S";
  fields[1] = String(ppid);
  fields[6] = String(flags);
  fields.splice(11, 4, "200", "100", "30", "20");
  fields[19] = String(start);
  return `${pid} (${comm}) ${fields.join(" ")}\n`;
}

const fakeHost = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-monitor-" });
  const mount = (id: number, device: string, path: string, type: string, source: string) =>
    `${id} 1 ${device} / ${path} rw - ${type} ${source} rw\n`;
  const files: Record<string, string> = {
    "proc/stat":
      "cpu  100 0 50 800 50 0 0 0 9 9\ncpu0 60 0 20 400 20 0 0 0\ncpu3 40 0 30 400 30\nintr 1 2\n",
    "proc/meminfo":
      "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 400 kB\nBuffers: 10 kB\nCached: 200 kB\nSwapCached: 1 kB\nActive: 300 kB\nActive(anon): 5 kB\n",
    "proc/diskstats": [
      "   8  0 sda 10 0 4 0 10 0 8 0 0 0 0",
      "   8  1 sda1 10 0 4 0 10 0 8 0 0 0 0",
      " 259  0 nvme0n1 10 0 6 0 10 0 2 0 0 0 0",
      " 259  1 nvme0n1p1 10 0 6 0 10 0 2 0 0 0 0",
      " 253  0 dm-0 10 0 6 0 10 0 2 0 0 0 0",
      "",
    ].join("\n"),
    "proc/uptime": "1000.50 2000.00\n",
    "proc/self/mountinfo":
      mount(20, "8:1", `${root}/etc-hosts`, "ext4", "/dev/sda1") +
      mount(21, "8:1", `${root}/data\\040disk`, "ext4", "/dev/sda1") +
      mount(22, "8:1", `${root}/data\\040disk/bind/mount`, "ext4", "/dev/sda1") +
      mount(23, "0:50", `${root}/nfs`, "nfs4", "server:/x") +
      mount(24, "8:2", `${root}/covered`, "ext4", "/dev/sda2") +
      mount(25, "0:51", `${root}/covered`, "tmpfs", "tmpfs"),
    "etc-hosts": "",
    "data disk/bind/mount/file": "",
    "proc/1/stat": statLine(1, "init", 0, 1),
    "proc/1/status": "Name:\tinit\nUid:\t0\t0\t0\t0\nVmRSS:\t      12 kB\n",
    "proc/1/cgroup": "0::/user.slice\n",
    "proc/4/stat": statLine(4, "kworker", 2, 1, PF_KTHREAD),
    "proc/5/stat": statLine(5, "broken", 1, 1).replace(")", ""),
    "proc/50/stat": statLine(50, "a) b (c", 1, 50_000),
    "proc/50/status": "Uid:\t4242\t0\t0\t0\n",
    "proc/50/cmdline": "python3\0-m\0pytest\0",
    "proc/50/cgroup": "1:cpu:/old\n0::/user.slice/agent.scope\n",
    "proc/60/stat": statLine(60, "outside", 1, 200_000),
    "proc/60/cmdline": "x".repeat(600),
    "proc/60/cgroup": "0::/../other\n",
    "cgroup/user.slice/cpu.stat": "usage_usec 9000000\n",
    "cgroup/user.slice/agent.scope/cpu.stat": "usage_usec 2500000\nuser_usec 1\n",
  };
  for (const [path, text] of Object.entries(files)) {
    yield* fs.makeDirectory(`${root}/${path.slice(0, path.lastIndexOf("/"))}`, { recursive: true });
    yield* fs.writeFileString(`${root}/${path}`, text);
  }
  const sampler = makeLinuxSampler({ procRoot: `${root}/proc`, cgroupRoot: `${root}/cgroup` });
  return { root, sampler };
});

it.layer(NodeServices.layer)("makeLinuxSampler", (it) => {
  it.effect("reads host counters", () =>
    Effect.gen(function* () {
      const { sampler } = yield* fakeHost;
      const vitals = yield* sampler.vitals;
      expect(vitals.cpu.overall).toEqual({ idle: 850, total: 1000 });
      expect([...vitals.cpu.cores]).toEqual([
        [0, { idle: 420, total: 500 }],
        [3, { idle: 430, total: 500 }],
      ]);
      expect(vitals.memory).toEqual({
        totalBytes: 1000 * 1024,
        availableBytes: 400 * 1024,
        activeBytes: 300 * 1024,
        cacheBytes: 210 * 1024,
      });
      expect([...vitals.disk]).toEqual([
        ["sda", { readBytes: 2048, writeBytes: 4096 }],
        ["nvme0n1", { readBytes: 3072, writeBytes: 1024 }],
      ]);
    }),
  );

  it.effect("reads user processes and the CPU of their leaf cgroups", () =>
    Effect.gen(function* () {
      const { sampler } = yield* fakeHost;
      const { processes, cgroups } = yield* sampler.processes;
      expect(processes.map((process) => process.pid)).toEqual([1, 50, 60]);
      expect(processes[0]).toMatchObject({ uid: 0, user: "root", rssBytes: 12 * 1024 });
      expect(processes[1]).toEqual({
        pid: 50,
        ppid: 1,
        startTimeTicks: "50000",
        uid: 4242,
        user: "4242",
        name: "a) b (c",
        command: "python3 -m pytest",
        uptimeSeconds: 500,
        cgroup: "/user.slice/agent.scope",
        cpuSeconds: 3,
        childrenCpuSeconds: 0.5,
        rssBytes: 0,
      });
      expect(processes[2]).toMatchObject({ uid: null, user: null, cgroup: null, uptimeSeconds: 0 });
      expect(processes[2]!.command).toBe(`${"x".repeat(511)}…`);
      expect([...cgroups]).toEqual([["/user.slice/agent.scope", 2.5]]);
    }),
  );

  it.effect("lists each visible local disk once, by its shortest directory mount", () =>
    Effect.gen(function* () {
      const { root, sampler } = yield* fakeHost;
      const { mounts } = yield* sampler.processes;
      expect(mounts).toHaveLength(1);
      expect(mounts[0]).toMatchObject({ mountPoint: `${root}/data disk`, device: "/dev/sda1" });
      expect(mounts[0]!.totalBytes).toBeGreaterThan(0);
    }),
  );
});
