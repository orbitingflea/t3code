import type { AgentScopeReapResult } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface ReapScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly populated: boolean | undefined;
  readonly controlGroup?: string | undefined;
}

export interface ReapAgentScopeDeps {
  readonly readScope: (unit: string) => Effect.Effect<ReapScopeState | undefined>;
  readonly writeCgroupKill: (controlGroup: string) => Effect.Effect<boolean>;
  readonly sendSigkill: (unit: string) => Effect.Effect<boolean>;
  readonly pollIntervalMs?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

const DEFAULT_REAP_TIMEOUT_MS = 5_000;
const DEFAULT_REAP_POLL_INTERVAL_MS = 50;

function isScopeGoneOrEmpty(state: ReapScopeState): boolean {
  return (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed" ||
    state.populated === false
  );
}

export const reapAgentScope = Effect.fn("ForkAntigravityForegroundIdle.reapAgentScope")(function* (
  deps: ReapAgentScopeDeps,
  unit: string,
  timeoutMs?: number,
): Effect.fn.Return<AgentScopeReapResult> {
  if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) {
    return { reaped: false, hadLiveProcesses: false };
  }
  const initial = yield* deps.readScope(unit);
  if (initial !== undefined && isScopeGoneOrEmpty(initial)) {
    return { reaped: true, hadLiveProcesses: false };
  }
  const hadLiveProcesses = initial?.populated === true;

  const controlGroup = initial?.controlGroup ?? "";
  const killedByCgroup =
    controlGroup.length > 0 ? yield* deps.writeCgroupKill(controlGroup) : false;
  if (!killedByCgroup) {
    yield* deps.sendSigkill(unit);
  }

  const budgetMs = Math.max(0, timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_REAP_TIMEOUT_MS);
  const pollMs = Math.max(1, deps.pollIntervalMs ?? DEFAULT_REAP_POLL_INTERVAL_MS);
  const deadline = (yield* Clock.currentTimeMillis) + budgetMs;

  while (true) {
    const state = yield* deps.readScope(unit);
    if (state !== undefined && isScopeGoneOrEmpty(state)) {
      return { reaped: true, hadLiveProcesses };
    }
    const now = yield* Clock.currentTimeMillis;
    if (now >= deadline) return { reaped: false, hadLiveProcesses };
    yield* Effect.sleep(Duration.millis(Math.min(pollMs, deadline - now)));
  }
});
