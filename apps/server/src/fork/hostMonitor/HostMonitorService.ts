import type {
  GetHostMonitorSnapshotInput,
  GetHostMonitorSnapshotResult,
} from "@t3tools/contracts/fork/hostMonitor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import {
  addProcesses,
  addVitals,
  initialHostMonitorState,
  toHostMonitorSnapshot,
} from "./hostMonitor.logic.ts";
import { makeLinuxSampler, type HostSampler } from "./linuxSampler.ts";

const SAMPLE_INTERVAL_MS = 3_000;
const IDLE_PROCESS_INTERVAL_MS = 30_000;
const ACTIVE_WINDOW_MS = 15_000;
const REFRESH_WAIT = "5 seconds";
const UNSUPPORTED_REASON = "System monitor is only supported on Linux hosts.";

export interface HostMonitorShape {
  readonly getSnapshot: (
    input: GetHostMonitorSnapshotInput,
  ) => Effect.Effect<GetHostMonitorSnapshotResult>;
}

export class HostMonitorService extends Context.Service<HostMonitorService, HostMonitorShape>()(
  "t3/fork/hostMonitor/HostMonitorService",
) {}

const unavailable: HostMonitorShape = {
  getSnapshot: () => Effect.succeed({ kind: "unavailable", reason: UNSUPPORTED_REASON }),
};

/**
 * Samples vitals every 3 s. Processes cost far more to read, so they are sampled every 30 s, and
 * every 3 s only while a client keeps asking for snapshots.
 */
export const makeWithSampler = Effect.fn("HostMonitorService.make")(function* (options: {
  readonly sampler: HostSampler;
  readonly serverPid: number;
}) {
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const sampling = yield* Semaphore.make(1);
  let state = initialHostMonitorState;
  let lastRequestMs = Number.NEGATIVE_INFINITY;

  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  const processesOlderThan = (ageMs: number) =>
    state.processes === null || nowMs() - state.processes.sample.monoMs >= ageMs;

  const sampleVitals = Effect.map(options.sampler.vitals, (sample) => {
    state = addVitals(state, sample, clock.currentTimeMillisUnsafe());
  });
  const sampleProcessesOlderThan = (ageMs: number) =>
    Effect.suspend(() =>
      processesOlderThan(ageMs)
        ? Effect.map(options.sampler.processes, (sample) => {
            state = addProcesses(state, sample, clock.currentTimeMillisUnsafe());
          })
        : Effect.void,
    );

  /** Runs one sample at a time. Sampling lasts the server lifetime, so it stays out of traces. */
  const runSample = (sample: Effect.Effect<void>) =>
    sampling
      .withPermits(1)(sample)
      .pipe(
        Effect.catchCause((cause) => Effect.logWarning("Host monitor sample failed", { cause })),
        Effect.withTracerEnabled(false),
      );

  const tick = Effect.andThen(
    sampleVitals,
    Effect.suspend(() =>
      sampleProcessesOlderThan(
        state.processes?.compared && nowMs() - lastRequestMs >= ACTIVE_WINDOW_MS
          ? IDLE_PROCESS_INTERVAL_MS
          : SAMPLE_INTERVAL_MS,
      ),
    ),
  );
  yield* runSample(tick).pipe(
    Effect.andThen(Effect.sleep(SAMPLE_INTERVAL_MS)),
    Effect.forever,
    Effect.forkScoped,
  );

  const getSnapshot: HostMonitorShape["getSnapshot"] = Effect.fnUntraced(function* (input) {
    lastRequestMs = nowMs();
    if (state.processes !== null && processesOlderThan(2 * SAMPLE_INTERVAL_MS)) {
      // The scan outlives this request, so concurrent callers share it and a slow disk only
      // delays the answer.
      const refresh = yield* runSample(sampleProcessesOlderThan(2 * SAMPLE_INTERVAL_MS)).pipe(
        Effect.forkIn(scope),
      );
      yield* Fiber.await(refresh).pipe(Effect.timeoutOption(REFRESH_WAIT));
    }
    if (input.sinceVersion === state.version) {
      return { kind: "unchanged", version: state.version };
    }
    const snapshot = toHostMonitorSnapshot(state, {
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      serverPid: options.serverPid,
    });
    return snapshot === null ? { kind: "warmingUp" } : { kind: "snapshot", snapshot };
  });

  return HostMonitorService.of({ getSnapshot });
});

const make = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return HostMonitorService.of(unavailable);
  return yield* makeWithSampler({ sampler: makeLinuxSampler(), serverPid: process.pid });
});

export const layer = Layer.effect(HostMonitorService, make);

/** Server test layers that do not build this service still answer, as an unavailable host. */
export const orUnavailable = Effect.serviceOption(HostMonitorService).pipe(
  Effect.map(Option.getOrElse(() => HostMonitorService.of(unavailable))),
);
