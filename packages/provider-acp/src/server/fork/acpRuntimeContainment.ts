import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import type { AcpProcessGroupTerminationError } from "../AcpSessionRuntime.ts";

const DEFAULT_EXIT_WAIT_MS = 5_000;
const DEFAULT_REAP_SCOPE_TIMEOUT_MS = 5_000;
const wallClock = Clock.Clock.defaultValue();

export function makeAcpRuntimeContainment(input: {
  readonly child: Pick<ChildProcessSpawner.ChildProcessHandle, "exitStatus">;
  readonly scopeUnit: string | undefined;
  readonly agentScope: AgentScopeShape;
  readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError> | undefined;
  readonly exitTimeoutMs?: number | undefined;
  readonly reapTimeoutMs?: number | undefined;
  readonly useWallClock?: boolean | undefined;
}): Effect.Effect<void, EffectAcpErrors.AcpError | AcpProcessGroupTerminationError> {
  const exitTimeoutMs = input.exitTimeoutMs ?? DEFAULT_EXIT_WAIT_MS;
  const reapTimeoutMs = input.reapTimeoutMs ?? DEFAULT_REAP_SCOPE_TIMEOUT_MS;
  const effect = Effect.gen(function* () {
    const exitStatus = yield* input.child.exitStatus.pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed waiting for ACP child process to terminate during containment.",
            cause,
          }),
      ),
      Effect.timeoutOption(Duration.millis(exitTimeoutMs)),
    );
    if (Option.isNone(exitStatus)) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: `Timed out after ${exitTimeoutMs}ms waiting for ACP child process to exit.`,
        cause: undefined,
      });
    }
    if (input.scopeUnit !== undefined) {
      if (input.agentScope.reapScope !== undefined) {
        const reaped = yield* input.agentScope.reapScope(input.scopeUnit, reapTimeoutMs);
        if (!reaped) {
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: `Timed out reaping ACP systemd scope ${input.scopeUnit}.`,
            cause: undefined,
          });
        }
      } else {
        yield* input.agentScope.stop(input.scopeUnit);
      }
      return;
    }
    if (input.terminateProcessGroup !== undefined) {
      yield* input.terminateProcessGroup;
    }
  });
  return input.useWallClock === false
    ? effect
    : Effect.provideService(effect, Clock.Clock, wallClock);
}
