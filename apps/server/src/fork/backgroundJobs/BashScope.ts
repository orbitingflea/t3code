import type { AgentScopeShape, AgentSystemdScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import type { ScopeState } from "../../process/agentScope.ts";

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
      `--property=MemoryMax=${limits.memoryMiB * 1024 * 1024}`,
      "--property=OOMPolicy=kill",
    ],
  };
}

export const makeJobExitReason = (deps: {
  readonly systemd: Effect.Effect<{ readonly systemctl: string } | undefined>;
  readonly readScope: (systemctl: string, unit: string) => Effect.Effect<ScopeState | undefined>;
  readonly classifyScope: (state: ScopeState) => string;
  readonly forget: (systemctl: string, unit: string) => Effect.Effect<void>;
}): NonNullable<AgentScopeShape["exitReason"]> =>
  Effect.fn("AgentScope.exitReason")(function* (unit, clear) {
    if (!unit.startsWith("t3code-job-") || !unit.endsWith(".scope")) return undefined;
    const scope = yield* deps.systemd;
    if (!scope) return undefined;
    let lastState: ScopeState | undefined;
    let reason: "timeout" | "oom-kill" | undefined;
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
  });
