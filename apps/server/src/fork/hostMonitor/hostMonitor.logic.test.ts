import { describe, expect, it } from "vite-plus/test";

import {
  addProcesses,
  addVitals,
  HISTORY_LIMIT,
  initialHostMonitorState,
  toHostMonitorSnapshot,
  type HostMonitorState,
  type RawProcess,
  type VitalsSample,
} from "./hostMonitor.logic.ts";

const START = 1_700_000_000_000;

function rawProcess(overrides: Partial<RawProcess> & { pid: number }): RawProcess {
  return {
    ppid: 1,
    startTimeTicks: "100",
    uid: 1000,
    user: "dev",
    name: "worker",
    command: "worker",
    uptimeSeconds: 10,
    cgroup: null,
    cpuSeconds: 0,
    childrenCpuSeconds: 0,
    rssBytes: 1_000,
    ...overrides,
  };
}

const vitalsAt = (state: HostMonitorState, monoMs: number, overrides: Partial<VitalsSample> = {}) =>
  addVitals(
    state,
    {
      monoMs,
      hostname: "host",
      cpu: { overall: { idle: monoMs / 2, total: monoMs }, cores: new Map() },
      memory: { totalBytes: 1_000, availableBytes: 400, activeBytes: 300, cacheBytes: 200 },
      disk: new Map(),
      ...overrides,
    },
    START + monoMs,
  );

const processesAt = (
  state: HostMonitorState,
  monoMs: number,
  processes: ReadonlyArray<RawProcess>,
  cgroups: ReadonlyMap<string, number> = new Map(),
) => addProcesses(state, { monoMs, mounts: [], processes, cgroups }, START + monoMs);

const warm = processesAt(vitalsAt(vitalsAt(initialHostMonitorState, 0), 3_000), 0, []);

const snapshotOf = (state: HostMonitorState) =>
  toHostMonitorSnapshot(state, { sampleIntervalMs: 3_000, serverPid: 10 })!;

const processOf = (state: HostMonitorState, pid: number) =>
  snapshotOf(state).processes.find((process) => process.pid === pid)!;

const steady = (value: number) => ({ live: value, ewma30s: value, ewma5m: value });
const unknown = { live: null, ewma30s: null, ewma5m: null };

describe("host monitor state", () => {
  it("has a snapshot once rates have two readings to compare", () => {
    const first = processesAt(vitalsAt(initialHostMonitorState, 0), 0, []);
    const vitalsOnly = vitalsAt(first, 3_000);
    expect(snapshotOf(first)).toBeNull();
    expect(snapshotOf(vitalsOnly)).toBeNull();
    const snapshot = snapshotOf(processesAt(vitalsOnly, 3_000, []));
    expect(snapshot.sampledAt).toBe(START + 3_000);
    expect(snapshot.cpuTotal).toEqual(steady(0.5));
    expect(snapshot.memoryUsedBytes).toEqual(steady(600));
    expect(snapshot.history).toHaveLength(1);
  });

  it("resumes memory averages after a missing total", () => {
    const missing = vitalsAt(processesAt(warm, 3_000, []), 6_000, {
      memory: { totalBytes: 0, availableBytes: 0, activeBytes: null, cacheBytes: null },
    });
    expect(snapshotOf(missing).memoryUsedBytes).toEqual(unknown);
    const recovered = snapshotOf(vitalsAt(missing, 9_000));
    expect(recovered.history.at(-2)?.memoryUsedFraction).toEqual(unknown);
    expect(recovered.history.at(-1)?.memoryUsedFraction).toEqual(steady(0.6));
  });

  it("averages by elapsed time, so uneven intervals do not bias a steady load", () => {
    let state = warm;
    for (const monoMs of [0, 3_000, 33_000, 36_000]) {
      state = processesAt(state, monoMs, [rawProcess({ pid: 7, cpuSeconds: monoMs / 4_000 })]);
    }
    expect(processOf(state, 7).cpuPercent).toEqual(steady(25));

    // One half-life at 100% after a long 0% load leaves the 30 s average halfway.
    state = processesAt(warm, 0, [rawProcess({ pid: 7 })]);
    state = processesAt(state, 3_000_000, [rawProcess({ pid: 7 })]);
    state = processesAt(state, 3_030_000, [rawProcess({ pid: 7, cpuSeconds: 30 })]);
    expect(processOf(state, 7).cpuPercent).toMatchObject({ live: 100, ewma30s: 50 });
  });

  it("drops rates when a counter goes back, and treats a reused pid as a new process", () => {
    let state = processesAt(warm, 0, [
      rawProcess({ pid: 7, cpuSeconds: 5 }),
      rawProcess({ pid: 8, cpuSeconds: 5 }),
      rawProcess({ pid: 9 }),
    ]);
    state = processesAt(state, 3_000, [
      rawProcess({ pid: 7, cpuSeconds: 1 }),
      rawProcess({ pid: 8, cpuSeconds: 6, startTimeTicks: "900" }),
    ]);
    expect(snapshotOf(state).processes.map((process) => process.pid)).toEqual([7, 8]);
    expect(processOf(state, 7).cpuPercent).toEqual(unknown);
    expect(processOf(state, 8).cpuPercent).toEqual(unknown);
  });

  it("compares disk counters per device across added and removed disks", () => {
    const disk = (entries: Record<string, number>) => ({
      disk: new Map(
        Object.entries(entries).map(([name, bytes]) => [
          name,
          { readBytes: bytes, writeBytes: bytes * 2 },
        ]),
      ),
    });
    let state = processesAt(
      vitalsAt(initialHostMonitorState, 0, disk({ sda: 0, usb: 9_000_000 })),
      0,
      [],
    );
    state = processesAt(vitalsAt(state, 1_000, disk({ sda: 500, sdb: 7_000_000 })), 1_000, []);
    expect(snapshotOf(state)).toMatchObject({
      diskReadBytesPerSec: { live: 500 },
      diskWriteBytesPerSec: { live: 1_000 },
    });
  });

  it("tags the server and its descendants, even when pids form a cycle", () => {
    const state = processesAt(warm, 0, [
      rawProcess({ pid: 10, ppid: 12 }),
      rawProcess({ pid: 11, ppid: 10 }),
      rawProcess({ pid: 12, ppid: 11 }),
      rawProcess({ pid: 13, ppid: 1 }),
    ]);
    const t3 = snapshotOf(state).processes.filter((process) => process.isT3Process);
    expect(t3.map((process) => process.pid)).toEqual([10, 11, 12]);
  });

  it("keeps a rolling history", () => {
    let state = processesAt(warm, 3_000, []);
    for (let i = 2; i < HISTORY_LIMIT + 10; i += 1) state = vitalsAt(state, i * 3_000);
    const { history, sampledAt } = snapshotOf(state);
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history.at(-1)!.sampledAt).toBe(sampledAt);
  });

  it("counts only new CPU when a parent reaps long-lived descendants", () => {
    const first = processesAt(warm, 0, [
      rawProcess({ pid: 10, cpuSeconds: 1, childrenCpuSeconds: 4 }),
      rawProcess({ pid: 11, ppid: 10, cpuSeconds: 5, childrenCpuSeconds: 2 }),
      rawProcess({ pid: 12, ppid: 11, cpuSeconds: 10, childrenCpuSeconds: 1 }),
    ]);
    // Reaping adds the 18 s both descendants had already used, plus 1.8 s of new work.
    const second = processesAt(first, 3_000, [
      rawProcess({ pid: 10, cpuSeconds: 1.3, childrenCpuSeconds: 4 + 18 + 1.8 }),
      rawProcess({ pid: 11, startTimeTicks: "999" }),
    ]);
    expect(processOf(second, 10).cpuPercent.live).toBe(10);
    expect(processOf(second, 10).childrenCpuPercent!.live).toBe(60);
    expect(processOf(second, 11).childrenCpuPercent!.live).toBeNull();
  });

  it("caps reaped CPU at what the cgroup used beyond its live processes", () => {
    const cgroup = "/user.slice/agent.scope";
    const first = processesAt(
      warm,
      0,
      [rawProcess({ pid: 10, cgroup }), rawProcess({ pid: 11, cgroup })],
      new Map([[cgroup, 10]]),
    );
    const second = processesAt(
      first,
      3_000,
      [
        rawProcess({ pid: 10, cgroup, cpuSeconds: 0.6, childrenCpuSeconds: 3 }),
        rawProcess({ pid: 11, cgroup, cpuSeconds: 0.6, childrenCpuSeconds: 1.5 }),
      ],
      new Map([[cgroup, 13]]),
    );
    expect(snapshotOf(second).cgroups).toEqual([{ path: cgroup, cpuPercent: steady(100) }]);
    expect(processOf(second, 10).childrenCpuPercent!.live).toBe(40);
    expect(processOf(second, 11).childrenCpuPercent!.live).toBe(20);

    const recreated = processesAt(second, 6_000, [], new Map([[cgroup, 0.5]]));
    expect(snapshotOf(recreated).cgroups).toEqual([{ path: cgroup, cpuPercent: unknown }]);
  });
});
