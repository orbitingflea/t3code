import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as BashLimits from "./BashLimits.ts";
import { makeJobScopeGuard } from "./BashScope.ts";

const MiB = 1024 * 1024;

interface FakeCgroup {
  populated: boolean;
  maxEvents: number;
  oomKills: number;
  refaultFile: number;
  anonBytes: number;
  kernelBytes: number;
  fileBytes: number;
  fileMappedBytes: number;
  shmemBytes: number;
  memoryMax: string;
  psiFullTotalUs: number;
}

const makeCgroup = (overrides: Partial<FakeCgroup> = {}): FakeCgroup => ({
  populated: true,
  maxEvents: 0,
  oomKills: 0,
  refaultFile: 0,
  anonBytes: 54 * MiB,
  kernelBytes: 1 * MiB,
  fileBytes: 9 * MiB,
  fileMappedBytes: 9 * MiB,
  shmemBytes: 0,
  memoryMax: String(64 * MiB),
  psiFullTotalUs: 0,
  ...overrides,
});

function renderCgroupFile(cg: FakeCgroup, file: string): string {
  switch (file) {
    case "memory.events":
      return `low 0\nhigh 0\nmax ${cg.maxEvents}\noom ${cg.oomKills}\noom_kill ${cg.oomKills}\noom_group_kill 0\n`;
    case "memory.stat":
      return [
        `anon ${cg.anonBytes}`,
        `file ${cg.fileBytes}`,
        `kernel ${cg.kernelBytes}`,
        `shmem ${cg.shmemBytes}`,
        `file_mapped ${cg.fileMappedBytes}`,
        `workingset_refault_file ${cg.refaultFile}`,
      ].join("\n");
    case "memory.max":
      return `${cg.memoryMax}\n`;
    case "memory.pressure":
      return `some avg10=0.00 avg60=0.00 avg300=0.00 total=${cg.psiFullTotalUs}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${cg.psiFullTotalUs}\n`;
    case "cgroup.events":
      return `populated ${cg.populated ? 1 : 0}\nfrozen 0\n`;
    default:
      return "";
  }
}

describe("BashScope memory thrashing guard", () => {
  it.effect(
    "kills a scope after sustained file-refault thrashing and reports oom-thrash until cleared",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const unit = "t3code-job-thrash01.scope";
          const cg = makeCgroup();
          const killed: Array<string> = [];
          const forgotten: Array<string> = [];

          const guard = makeJobScopeGuard({
            systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
            layerScope: scope,
            resolveSliceControlGroup: Effect.succeed("/slice"),
            readScope: () => Effect.undefined,
            readCgroupFile: (controlGroup, file) =>
              Effect.sync(() =>
                controlGroup === `/slice/${unit}` ? renderCgroupFile(cg, file) : "",
              ),
            writeCgroupKill: (controlGroup) =>
              Effect.sync(() => {
                killed.push(controlGroup);
                cg.populated = false;
                return true;
              }),
            sendSigkill: () => Effect.succeed(false),
            classifyScope: () => "gone",
            forget: (_systemctl, target) => Effect.sync(() => void forgotten.push(target)),
          });

          yield* guard.watch(unit, 64);

          // Baseline tick when hitting memory.max + 2 thrashing ticks must not kill yet.
          for (let i = 0; i < 3; i += 1) {
            cg.maxEvents += 200;
            cg.refaultFile += 5000;
            yield* TestClock.adjust("1 second");
          }
          expect(killed).toEqual([]);
          expect(yield* guard.exitReason(unit, false)).toBeUndefined();

          // Third consecutive thrashing interval triggers cgroup.kill and records oom-thrash.
          cg.maxEvents += 200;
          cg.refaultFile += 5000;
          yield* TestClock.adjust("1 second");

          expect(killed).toEqual([`/slice/${unit}`]);
          expect(yield* guard.exitReason(unit, false)).toBe("oom-thrash");
          expect(forgotten).toEqual([]);

          const message = BashLimits.formatBashLimitFailure("oom-thrash", {
            timeoutSeconds: 1800,
            maxTimeoutSeconds: 86400,
            memoryMiB: 2048,
            maxMemoryMiB: 4096,
          });
          expect(message).toBe(
            "Command killed: exceeded memory limit (2048 MiB, sustained memory thrashing; host ceiling 4096 MiB). Retry with a higher memoryMiB up to 4096.",
          );

          expect(yield* guard.exitReason(unit, true)).toBe("oom-thrash");
          expect(forgotten).toEqual([unit]);
          expect(yield* guard.exitReason(unit, false)).toBeUndefined();
        }),
      ),
  );

  it.effect("kills a scope on sustained memory PSI full stalls while hitting memory.max", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const unit = "t3code-job-psistall.scope";
        const cg = makeCgroup({
          anonBytes: 10 * MiB,
          fileBytes: 50 * MiB,
          fileMappedBytes: 0,
        });
        const killed: Array<string> = [];

        const guard = makeJobScopeGuard({
          systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
          layerScope: scope,
          resolveSliceControlGroup: Effect.succeed("/slice"),
          readScope: () => Effect.undefined,
          readCgroupFile: (controlGroup, file) =>
            Effect.sync(() =>
              controlGroup === `/slice/${unit}` ? renderCgroupFile(cg, file) : "",
            ),
          writeCgroupKill: (controlGroup) =>
            Effect.sync(() => {
              killed.push(controlGroup);
              cg.populated = false;
              return true;
            }),
          sendSigkill: () => Effect.succeed(false),
          classifyScope: () => "gone",
          forget: () => Effect.void,
        });

        yield* guard.watch(unit, 64);

        for (let i = 0; i < 4; i += 1) {
          cg.maxEvents += 50;
          cg.psiFullTotalUs += 650_000;
          yield* TestClock.adjust("1 second");
        }

        expect(killed).toEqual([`/slice/${unit}`]);
        expect(yield* guard.exitReason(unit, true)).toBe("oom-thrash");
      }),
    ),
  );

  it.effect(
    "ignores cold refaults below memory.max, streaming file reads, transient spikes, and lifted caps",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const killed: Array<string> = [];
          const cgroups = new Map<string, FakeCgroup>([
            // Cold refaults from a prior job while memory.events.max stays 0.
            ["t3code-job-cold.scope", makeCgroup()],
            // Single-pass sequential stream hitting memory.max with zero refaults.
            ["t3code-job-stream.scope", makeCgroup()],
            // Multi-pass sequential read() of large files with low anon/mapped footprint.
            [
              "t3code-job-multipass.scope",
              makeCgroup({
                anonBytes: 4 * MiB,
                kernelBytes: 1 * MiB,
                fileBytes: 58 * MiB,
                fileMappedBytes: 0,
              }),
            ],
            // Mapped shmem appears in both file_mapped and shmem; must not double-count above 75%.
            [
              "t3code-job-mapped-shmem.scope",
              makeCgroup({
                anonBytes: 4 * MiB,
                kernelBytes: 1 * MiB,
                fileBytes: 58 * MiB,
                fileMappedBytes: 24 * MiB,
                shmemBytes: 24 * MiB,
              }),
            ],
            // Transient 2-second spike followed by recovery.
            ["t3code-job-transient.scope", makeCgroup()],
            // Operator lifts memory.max to unlimited ("max").
            ["t3code-job-lifted.scope", makeCgroup({ memoryMax: "max" })],
          ]);

          const guard = makeJobScopeGuard({
            systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
            layerScope: scope,
            resolveSliceControlGroup: Effect.succeed("/slice"),
            readScope: () => Effect.undefined,
            readCgroupFile: (controlGroup, file) =>
              Effect.sync(() => {
                const unit = controlGroup.slice("/slice/".length);
                const cg = cgroups.get(unit);
                return cg === undefined ? "" : renderCgroupFile(cg, file);
              }),
            writeCgroupKill: (controlGroup) =>
              Effect.sync(() => {
                killed.push(controlGroup);
                return true;
              }),
            sendSigkill: () => Effect.succeed(false),
            classifyScope: () => "gone",
            forget: () => Effect.void,
          });

          for (const unit of cgroups.keys()) {
            yield* guard.watch(unit, 64);
          }

          for (let tick = 1; tick <= 6; tick += 1) {
            cgroups.get("t3code-job-cold.scope")!.refaultFile += 10_000;
            cgroups.get("t3code-job-stream.scope")!.maxEvents += 300;
            const multipass = cgroups.get("t3code-job-multipass.scope")!;
            multipass.maxEvents += 300;
            multipass.refaultFile += 10_000;
            const mappedShmem = cgroups.get("t3code-job-mapped-shmem.scope")!;
            mappedShmem.maxEvents += 300;
            mappedShmem.refaultFile += 10_000;
            const transient = cgroups.get("t3code-job-transient.scope")!;
            if (tick !== 4) {
              transient.maxEvents += 200;
              transient.refaultFile += 5_000;
            }
            const lifted = cgroups.get("t3code-job-lifted.scope")!;
            lifted.maxEvents += 200;
            lifted.refaultFile += 5_000;
            yield* TestClock.adjust("1 second");
          }

          expect(killed).toEqual([]);
          for (const unit of cgroups.keys()) {
            expect(yield* guard.exitReason(unit, true)).toBeUndefined();
          }
        }),
      ),
  );

  it.effect("awaits an in-flight thrash kill before exitReason resolves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const unit = "t3code-job-race.scope";
        const cg = makeCgroup();
        const killStarted = yield* Deferred.make<void>();
        const releaseKill = yield* Deferred.make<void>();

        const guard = makeJobScopeGuard({
          systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
          layerScope: scope,
          resolveSliceControlGroup: Effect.succeed("/slice"),
          readScope: () => Effect.undefined,
          readCgroupFile: (controlGroup, file) =>
            Effect.sync(() =>
              controlGroup === `/slice/${unit}` ? renderCgroupFile(cg, file) : "",
            ),
          writeCgroupKill: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(killStarted, undefined);
              yield* Deferred.await(releaseKill);
              cg.populated = false;
              return true;
            }),
          sendSigkill: () => Effect.succeed(false),
          classifyScope: () => "gone",
          forget: () => Effect.void,
        });

        yield* guard.watch(unit, 64);
        for (let i = 0; i < 4; i += 1) {
          cg.maxEvents += 200;
          cg.refaultFile += 5_000;
          yield* TestClock.adjust("1 second");
        }

        yield* Deferred.await(killStarted);
        const reasonFiber = yield* Effect.forkChild(guard.exitReason(unit, false));
        yield* Deferred.succeed(releaseKill, undefined);
        expect(yield* Fiber.join(reasonFiber)).toBe("oom-thrash");
        expect(yield* guard.exitReason(unit, true)).toBe("oom-thrash");
      }),
    ),
  );

  it.effect("keeps monitoring and retries if both kill attempts transiently fail", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const unit = "t3code-job-retry.scope";
        const cg = makeCgroup();
        let killAttempts = 0;

        const guard = makeJobScopeGuard({
          systemd: Effect.succeed({ systemctl: "/bin/systemctl" }),
          layerScope: scope,
          resolveSliceControlGroup: Effect.succeed("/slice"),
          readScope: () => Effect.undefined,
          readCgroupFile: (controlGroup, file) =>
            Effect.sync(() =>
              controlGroup === `/slice/${unit}` ? renderCgroupFile(cg, file) : "",
            ),
          writeCgroupKill: () => Effect.succeed(false),
          sendSigkill: () =>
            Effect.sync(() => {
              killAttempts += 1;
              if (killAttempts < 2) return false;
              cg.populated = false;
              return true;
            }),
          classifyScope: () => "gone",
          forget: () => Effect.void,
        });

        yield* guard.watch(unit, 64);
        for (let i = 0; i < 4; i += 1) {
          cg.maxEvents += 200;
          cg.refaultFile += 5_000;
          yield* TestClock.adjust("1 second");
        }
        expect(killAttempts).toBe(1);
        expect(yield* guard.exitReason(unit, false)).toBeUndefined();

        cg.maxEvents += 200;
        cg.refaultFile += 5_000;
        yield* TestClock.adjust("1 second");
        expect(killAttempts).toBe(2);
        expect(yield* guard.exitReason(unit, true)).toBe("oom-thrash");
      }),
    ),
  );
});
