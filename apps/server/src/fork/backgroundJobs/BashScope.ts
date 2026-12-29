import type {
  AgentScopeExitReason,
  AgentScopeShape,
  AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type { ScopeState } from "../../process/agentScope.ts";

const MiB = 1024 * 1024;
const THRASH_POLL_INTERVAL = "1 second";
const THRASH_CONSECUTIVE_SAMPLES = 3;
const THRASH_MIN_REFAULT_PAGES_PER_SEC = 128;
const THRASH_MIN_COMMITTED_RATIO = 0.75;
const THRASH_MIN_PSI_FULL_RATIO = 0.5;
const MISSING_SCOPE_STARTUP_TICKS = 5;
const MAX_TRACKED_THRASH_UNITS = 500;

interface ThrashBaseline {
  readonly timeMs: number;
  readonly maxEvents: number;
  readonly refaultFile: number;
  readonly psiFullUs: number | undefined;
}

interface ThrashSnapshot {
  readonly timeMs: number;
  readonly maxEvents: number;
  readonly refaultFile: number;
  readonly psiFullUs: number | undefined;
  readonly committedBytes: number;
  readonly memoryMaxBytes: number;
}

const JOB_SCOPE_UNIT_PATTERN = /^t3code-job-[a-zA-Z0-9_-]+\.scope$/;

function isJobScopeUnit(unit: string): boolean {
  return JOB_SCOPE_UNIT_PATTERN.test(unit);
}

function parseCounter(text: string, key: string): number | undefined {
  const prefix = `${key} `;
  for (const line of text.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const value = Number(line.slice(prefix.length).trim());
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  return undefined;
}

function parsePsiFullTotalUs(text: string): number | undefined {
  for (const line of text.split("\n")) {
    if (!line.startsWith("full ")) continue;
    const match = /\btotal=(\d+)\b/.exec(line);
    if (match === null) return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  return undefined;
}

function parseMemoryMaxBytes(text: string): number | "max" | undefined {
  const trimmed = text.trim();
  if (trimmed === "max") return "max";
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parseCommittedBytes(memoryStat: string): number {
  const anon = parseCounter(memoryStat, "anon") ?? 0;
  const kernel = parseCounter(memoryStat, "kernel") ?? 0;
  const fileMapped = parseCounter(memoryStat, "file_mapped") ?? 0;
  const shmem = parseCounter(memoryStat, "shmem") ?? 0;
  // Mapped shmem pages appear in both file_mapped and shmem; take max to avoid double-counting.
  return anon + kernel + Math.max(fileMapped, shmem);
}

function evaluateThrashInterval(previous: ThrashBaseline, current: ThrashSnapshot) {
  const dtMs = current.timeMs - previous.timeMs;
  if (dtMs <= 0 || current.maxEvents <= previous.maxEvents || current.memoryMaxBytes <= 0) {
    return {
      thrashing: false,
      refaultPagesPerSec: 0,
      psiFullRatio: 0,
    };
  }
  const dtSec = dtMs / 1000;
  const deltaRefault = Math.max(0, current.refaultFile - previous.refaultFile);
  const refaultPagesPerSec = deltaRefault / dtSec;
  const psiFullRatio =
    previous.psiFullUs !== undefined && current.psiFullUs !== undefined
      ? Math.max(0, current.psiFullUs - previous.psiFullUs) / (dtMs * 1000)
      : 0;
  const fileRefaultThrashing =
    current.committedBytes >= current.memoryMaxBytes * THRASH_MIN_COMMITTED_RATIO &&
    refaultPagesPerSec >= THRASH_MIN_REFAULT_PAGES_PER_SEC;
  const psiMemoryStall = psiFullRatio >= THRASH_MIN_PSI_FULL_RATIO;
  return {
    thrashing: fileRefaultThrashing || psiMemoryStall,
    refaultPagesPerSec,
    psiFullRatio,
  };
}

export function applyBashLimits(
  scope: AgentSystemdScope,
  limits: Parameters<AgentScopeShape["wrap"]>[0]["limits"],
  supportsOomPolicy: boolean,
): AgentSystemdScope | undefined {
  if (!limits) return scope;
  if (!supportsOomPolicy) return undefined;
  // Omit --collect until the job has recorded the cause of death.
  return {
    ...scope,
    options: [
      "--property=TimeoutStopSec=1s",
      "--property=MemorySwapMax=0",
      `--property=RuntimeMaxSec=${limits.timeoutSeconds}s`,
      `--property=MemoryMax=${limits.memoryMiB * MiB}`,
      "--property=OOMPolicy=kill",
    ],
  };
}

export interface ThrashKillStore {
  readonly mark: (unit: string) => Effect.Effect<void>;
  readonly has: (unit: string) => Effect.Effect<boolean>;
  readonly clear: (unit: string) => Effect.Effect<void>;
}

export const makeJobScopeGuard = (deps: {
  readonly systemd: Effect.Effect<{ readonly systemctl: string } | undefined>;
  readonly layerScope: Scope.Scope;
  readonly readScope: (systemctl: string, unit: string) => Effect.Effect<ScopeState | undefined>;
  readonly readCgroupFile: (controlGroup: string, file: string) => Effect.Effect<string>;
  readonly writeCgroupKill: (controlGroup: string) => Effect.Effect<boolean>;
  readonly sendSigkill: (systemctl: string, unit: string) => Effect.Effect<boolean>;
  readonly classifyScope: (state: ScopeState) => string;
  readonly forget: (systemctl: string, unit: string) => Effect.Effect<void>;
  readonly resolveSliceControlGroup?: Effect.Effect<string | undefined>;
  readonly thrashStore?: ThrashKillStore;
}) => {
  const watchers = new Map<string, Fiber.Fiber<void, never>>();
  const killing = new Map<string, Deferred.Deferred<void>>();
  const thrashKilled = new Set<string>();

  const rememberThrashKill = (unit: string) => {
    thrashKilled.delete(unit);
    thrashKilled.add(unit);
    if (thrashKilled.size > MAX_TRACKED_THRASH_UNITS) {
      const oldest = thrashKilled.values().next();
      if (oldest.done !== true) thrashKilled.delete(oldest.value);
    }
  };

  const stopWatcher = (unit: string) =>
    Effect.suspend(() => {
      const fiber = watchers.get(unit);
      if (fiber === undefined) return Effect.void;
      watchers.delete(unit);
      return Fiber.interrupt(fiber).pipe(Effect.asVoid);
    });

  const resolveControlGroup = Effect.fnUntraced(function* (systemctl: string, unit: string) {
    const sliceControlGroup =
      deps.resolveSliceControlGroup === undefined
        ? undefined
        : yield* deps.resolveSliceControlGroup;
    if (sliceControlGroup) {
      const candidate = `${sliceControlGroup}/${unit}`;
      const events = yield* deps.readCgroupFile(candidate, "memory.events");
      if (events.length > 0) return { controlGroup: candidate, memoryEvents: events };
    }
    const state = yield* deps.readScope(systemctl, unit);
    if (!state?.controlGroup) return undefined;
    const events = yield* deps.readCgroupFile(state.controlGroup, "memory.events");
    if (events.length === 0) return undefined;
    return { controlGroup: state.controlGroup, memoryEvents: events };
  });

  const monitorUnit = Effect.fnUntraced(function* (unit: string, memoryMiB: number) {
    const scope = yield* deps.systemd;
    if (!scope) return;

    const fallbackMaxBytes = memoryMiB * MiB;
    let controlGroup: string | undefined;
    let missingTicks = 0;
    let prevMaxEvents: number | undefined;
    let baseline: ThrashBaseline | undefined;
    let streak = 0;

    while (true) {
      yield* Effect.sleep(THRASH_POLL_INTERVAL);

      let memoryEvents: string;
      if (controlGroup === undefined) {
        const resolved = yield* resolveControlGroup(scope.systemctl, unit);
        if (resolved === undefined) {
          missingTicks += 1;
          if (missingTicks >= MISSING_SCOPE_STARTUP_TICKS) return;
          continue;
        }
        controlGroup = resolved.controlGroup;
        memoryEvents = resolved.memoryEvents;
      } else {
        memoryEvents = yield* deps.readCgroupFile(controlGroup, "memory.events");
        if (memoryEvents.length === 0) {
          const cgroupEvents = yield* deps.readCgroupFile(controlGroup, "cgroup.events");
          if (parseCounter(cgroupEvents, "populated") === 0) return;
          missingTicks += 1;
          if (missingTicks >= MISSING_SCOPE_STARTUP_TICKS) return;
          baseline = undefined;
          streak = 0;
          continue;
        }
      }

      if (
        (parseCounter(memoryEvents, "oom_kill") ?? 0) > 0 ||
        (parseCounter(memoryEvents, "oom_group_kill") ?? 0) > 0
      ) {
        return;
      }

      const maxEvents = parseCounter(memoryEvents, "max") ?? 0;
      if (prevMaxEvents === undefined) {
        prevMaxEvents = maxEvents;
        if (maxEvents === 0) {
          missingTicks = 0;
          continue;
        }
      } else if (maxEvents <= prevMaxEvents) {
        prevMaxEvents = maxEvents;
        missingTicks = 0;
        baseline = undefined;
        streak = 0;
        continue;
      } else {
        prevMaxEvents = maxEvents;
      }

      const [memoryStat, memoryMaxText, memoryPressure, cgroupEvents] = yield* Effect.all(
        [
          deps.readCgroupFile(controlGroup, "memory.stat"),
          deps.readCgroupFile(controlGroup, "memory.max"),
          deps.readCgroupFile(controlGroup, "memory.pressure"),
          deps.readCgroupFile(controlGroup, "cgroup.events"),
        ],
        { concurrency: 4 },
      );

      if (parseCounter(cgroupEvents, "populated") === 0) return;
      if (memoryStat.length === 0) {
        missingTicks += 1;
        if (missingTicks >= MISSING_SCOPE_STARTUP_TICKS) return;
        baseline = undefined;
        streak = 0;
        continue;
      }
      missingTicks = 0;

      const parsedMax = parseMemoryMaxBytes(memoryMaxText);
      if (parsedMax === "max") {
        baseline = undefined;
        streak = 0;
        continue;
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const snapshot: ThrashSnapshot = {
        timeMs: nowMs,
        maxEvents,
        refaultFile: parseCounter(memoryStat, "workingset_refault_file") ?? 0,
        psiFullUs: parsePsiFullTotalUs(memoryPressure),
        committedBytes: parseCommittedBytes(memoryStat),
        memoryMaxBytes: parsedMax ?? fallbackMaxBytes,
      };

      if (baseline === undefined) {
        baseline = {
          timeMs: snapshot.timeMs,
          maxEvents: snapshot.maxEvents,
          refaultFile: snapshot.refaultFile,
          psiFullUs: snapshot.psiFullUs,
        };
        streak = 0;
        continue;
      }

      const evaluation = evaluateThrashInterval(baseline, snapshot);
      baseline = {
        timeMs: snapshot.timeMs,
        maxEvents: snapshot.maxEvents,
        refaultFile: snapshot.refaultFile,
        psiFullUs: snapshot.psiFullUs,
      };

      if (!evaluation.thrashing) {
        streak = 0;
        continue;
      }

      streak += 1;
      if (streak < THRASH_CONSECUTIVE_SAMPLES) continue;

      const targetControlGroup = controlGroup;
      const done = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const liveEvents = yield* deps.readCgroupFile(targetControlGroup, "cgroup.events");
          if (parseCounter(liveEvents, "populated") === 0) return true;
          const gate = Deferred.makeUnsafe<void>();
          killing.set(unit, gate);
          return yield* Effect.gen(function* () {
            const killed =
              (yield* deps.writeCgroupKill(targetControlGroup)) ||
              (yield* deps.sendSigkill(scope.systemctl, unit));
            if (killed) {
              rememberThrashKill(unit);
              if (deps.thrashStore !== undefined) yield* deps.thrashStore.mark(unit);
              yield* Effect.logWarning("Background job killed: sustained memory thrashing", {
                unit,
                memoryMiB,
                committedBytes: snapshot.committedBytes,
                memoryMaxBytes: snapshot.memoryMaxBytes,
                refaultPagesPerSec: Math.round(evaluation.refaultPagesPerSec),
                psiFullRatio: Number(evaluation.psiFullRatio.toFixed(2)),
              });
            }
            return killed;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (killing.get(unit) === gate) killing.delete(unit);
                Deferred.doneUnsafe(gate, Exit.void);
              }),
            ),
          );
        }),
      );
      if (done) return;
    }
  });

  const watch: NonNullable<AgentScopeShape["watchJobLimits"]> = Effect.fn(
    "AgentScope.watchJobLimits",
  )(function* (unit, memoryMiB) {
    if (!isJobScopeUnit(unit) || watchers.has(unit) || thrashKilled.has(unit)) return;
    if (deps.thrashStore !== undefined && (yield* deps.thrashStore.has(unit))) {
      rememberThrashKill(unit);
      return;
    }
    let finished = false;
    let fiber: Fiber.Fiber<void, never> | undefined;
    fiber = yield* monitorUnit(unit, memoryMiB).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          finished = true;
          if (fiber !== undefined && watchers.get(unit) === fiber) watchers.delete(unit);
        }),
      ),
      Effect.forkIn(deps.layerScope),
    );
    if (!finished) watchers.set(unit, fiber);
  });

  const exitReason: NonNullable<AgentScopeShape["exitReason"]> = Effect.fn("AgentScope.exitReason")(
    function* (unit, clear) {
      if (!isJobScopeUnit(unit)) return undefined;
      if (clear) yield* stopWatcher(unit);
      const inflightKill = killing.get(unit);
      if (inflightKill !== undefined) yield* Deferred.await(inflightKill);
      const scope = yield* deps.systemd;
      const wasThrashKilled =
        thrashKilled.has(unit) ||
        (deps.thrashStore !== undefined && (yield* deps.thrashStore.has(unit)));
      if (wasThrashKilled) {
        if (clear) {
          thrashKilled.delete(unit);
          if (deps.thrashStore !== undefined) yield* deps.thrashStore.clear(unit);
          if (scope) yield* deps.forget(scope.systemctl, unit);
        }
        return "oom-thrash";
      }
      if (!scope) return undefined;
      let lastState: ScopeState | undefined;
      let reason: AgentScopeExitReason | undefined;
      for (let i = 0; i < 20; i++) {
        const state = yield* deps.readScope(scope.systemctl, unit);
        if (!state) return undefined;
        lastState = state;
        if (state.result === "timeout" || state.result === "oom-kill") {
          reason = state.result;
          break;
        }
        if (deps.classifyScope(state) !== "stopping") break;
        yield* Effect.sleep("100 millis");
      }
      if (
        clear &&
        lastState !== undefined &&
        (reason !== undefined ||
          (lastState.loadState === "loaded" &&
            (lastState.activeState === "failed" || lastState.activeState === "deactivating")))
      ) {
        yield* deps.forget(scope.systemctl, unit);
      }
      return reason;
    },
  );

  return { watch, exitReason };
};
