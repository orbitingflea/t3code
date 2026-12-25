import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { HOST_MONITOR_WS_METHODS } from "@t3tools/contracts/fork/hostMonitor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import { HostMonitorService, layer, makeWithSampler, orUnavailable } from "./HostMonitorService.ts";
import type { HostSampler } from "./linuxSampler.ts";

const monotonicMs = Effect.clockWith((clock) =>
  Effect.sync(() => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)),
);

/** A host at a steady 50% CPU that records when its processes are read. */
function fakeSampler(beforeProcesses: Effect.Effect<void> = Effect.void) {
  const processReads: number[] = [];
  const sampler: HostSampler = {
    vitals: Effect.map(monotonicMs, (monoMs) => ({
      monoMs,
      hostname: "host",
      cpu: { overall: { idle: monoMs / 2, total: monoMs }, cores: new Map() },
      memory: { totalBytes: 100, availableBytes: 50, activeBytes: null, cacheBytes: null },
      disk: new Map(),
    })),
    processes: Effect.gen(function* () {
      const monoMs = yield* monotonicMs;
      processReads.push(monoMs);
      yield* beforeProcesses;
      return { monoMs, mounts: [], processes: [], cgroups: new Map() };
    }),
  };
  return { sampler, processReads };
}

const start = (sampler: HostSampler) =>
  Effect.gen(function* () {
    const service = yield* makeWithSampler({ sampler, serverPid: 1 });
    yield* Effect.yieldNow;
    return service;
  });

describe("HostMonitorService", () => {
  it.effect("warms up, then answers by version", () =>
    Effect.gen(function* () {
      const service = yield* start(fakeSampler().sampler);
      expect(yield* service.getSnapshot({})).toEqual({ kind: "warmingUp" });

      yield* TestClock.adjust("3 seconds");
      const answer = yield* service.getSnapshot({});
      if (answer.kind !== "snapshot") return expect.fail(answer.kind);
      expect(answer.snapshot.cpuTotal.live).toBe(0.5);

      const { version } = answer.snapshot;
      expect(yield* service.getSnapshot({ sinceVersion: version })).toEqual({
        kind: "unchanged",
        version,
      });
    }),
  );

  it.effect("reads processes every 30 s while idle and every 3 s while watched", () =>
    Effect.gen(function* () {
      const { sampler, processReads } = fakeSampler();
      const service = yield* start(sampler);
      yield* TestClock.adjust("45 seconds");
      expect(processReads).toEqual([0, 3_000, 33_000]);

      yield* service.getSnapshot({});
      expect(processReads).toEqual([0, 3_000, 33_000, 45_000]);

      yield* TestClock.adjust("30 seconds");
      expect(processReads.slice(4)).toEqual([48_000, 51_000, 54_000, 57_000]);
    }),
  );

  it.effect("shares one refresh between callers and finishes it after a caller leaves", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let gated = false;
      const { sampler, processReads } = fakeSampler(
        Effect.suspend(() => (gated ? Deferred.await(gate) : Effect.void)),
      );
      const service = yield* start(sampler);
      yield* TestClock.adjust("10 seconds");
      gated = true;

      const leaving = yield* Effect.forkChild(service.getSnapshot({}));
      const staying = yield* Effect.forkChild(service.getSnapshot({}));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(leaving);
      yield* Deferred.succeed(gate, undefined);

      expect((yield* Fiber.join(staying)).kind).toBe("snapshot");
      expect(processReads).toEqual([0, 3_000, 10_000]);
    }),
  );

  it.effect("answers with the last snapshot when a refresh hangs", () =>
    Effect.gen(function* () {
      let hangs = false;
      const { sampler } = fakeSampler(Effect.suspend(() => (hangs ? Effect.never : Effect.void)));
      const service = yield* start(sampler);
      yield* TestClock.adjust("10 seconds");
      hangs = true;

      const answer = yield* Effect.forkChild(service.getSnapshot({}));
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(answer)).kind).toBe("snapshot");
    }),
  );

  it.effect("keeps sampling after a failed sample", () =>
    Effect.gen(function* () {
      const { sampler } = fakeSampler();
      let failures = 1;
      const service = yield* start({
        ...sampler,
        vitals: Effect.suspend(() => (failures-- > 0 ? Effect.die("boom") : sampler.vitals)),
      });
      yield* TestClock.adjust("6 seconds");
      expect((yield* service.getSnapshot({})).kind).toBe("snapshot");
    }),
  );

  it.effect("answers as unavailable off Linux or when the layer is absent", () =>
    Effect.gen(function* () {
      const offLinux = yield* HostMonitorService.pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      for (const service of [offLinux, yield* orUnavailable]) {
        expect((yield* service.getSnapshot({})).kind).toBe("unavailable");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("requires environment maintain access", () => {
    expect(requiredScopeForRpcMethod(HOST_MONITOR_WS_METHODS.getSnapshot)).toBe(
      "environment:maintain",
    );
  });
});
