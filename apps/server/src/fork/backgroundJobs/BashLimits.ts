import type { AgentScopeExitReason } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class BashLimitError extends Schema.TaggedError<BashLimitError>()("BashLimitError", {
  message: Schema.String,
}) {}

export interface ResolvedBashLimits {
  readonly timeoutSeconds: number;
  readonly maxTimeoutSeconds: number;
  readonly memoryMiB: number;
  readonly maxMemoryMiB: number;
}

function ceiling(value: string | undefined, fallback: number) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n * 1024 * 1024 <= Number.MAX_SAFE_INTEGER
    ? n
    : fallback;
}

export const resolveBashLimits = Effect.fn("BashLimits.resolve")(function* (
  env: NodeJS.ProcessEnv,
  input: { readonly timeout?: number | undefined; readonly memoryMiB?: number | undefined },
) {
  const maxTimeoutSeconds = ceiling(env.T3CODE_BASH_TIMEOUT_MAX_SEC, 86400);
  const maxMemoryMiB = ceiling(env.T3CODE_BASH_MEMORY_MAX_MIB, 4096);
  const timeoutSeconds = input.timeout ?? Math.min(1800, maxTimeoutSeconds);
  const memoryMiB = input.memoryMiB ?? Math.min(2048, maxMemoryMiB);
  if (timeoutSeconds > maxTimeoutSeconds)
    return yield* new BashLimitError({
      message: `Requested timeout (${timeoutSeconds}s) exceeds host ceiling (${maxTimeoutSeconds}s). Retry with timeout <= ${maxTimeoutSeconds}.`,
    });
  if (memoryMiB > maxMemoryMiB)
    return yield* new BashLimitError({
      message: `Requested memoryMiB (${memoryMiB} MiB) exceeds host ceiling (${maxMemoryMiB} MiB). Retry with memoryMiB <= ${maxMemoryMiB}.`,
    });
  return { timeoutSeconds, maxTimeoutSeconds, memoryMiB, maxMemoryMiB };
});

export function formatBashLimitFailure(
  reason: AgentScopeExitReason,
  input: ResolvedBashLimits,
): string {
  if (reason === "timeout") {
    const ceiling = input.maxTimeoutSeconds;
    if (input.timeoutSeconds < ceiling) {
      return `Command killed: exceeded timeout limit (${input.timeoutSeconds}s; host ceiling ${ceiling}s). Retry with a higher timeout up to ${ceiling}.`;
    }
    return `Command killed: exceeded timeout limit (${input.timeoutSeconds}s; host ceiling ${ceiling}s). Already at host ceiling; timeout cannot exceed ${ceiling}.`;
  }

  const ceiling = input.maxMemoryMiB;
  const detail =
    reason === "oom-thrash"
      ? `${input.memoryMiB} MiB, sustained memory thrashing; host ceiling ${ceiling} MiB`
      : `${input.memoryMiB} MiB; host ceiling ${ceiling} MiB`;
  if (input.memoryMiB < ceiling) {
    return `Command killed: exceeded memory limit (${detail}). Retry with a higher memoryMiB up to ${ceiling}.`;
  }
  return `Command killed: exceeded memory limit (${detail}). Already at host ceiling; memoryMiB cannot exceed ${ceiling}.`;
}
