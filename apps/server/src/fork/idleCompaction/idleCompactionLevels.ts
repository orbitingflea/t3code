import {
  AntigravitySettings,
  ClaudeSettings,
  resolveIdleCompaction,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  AUTO_WINDOW_COMPACTION_ID_PREFIX,
  COMPACT_WHEN_IDLE_DEFAULTS,
  COMPACT_WHEN_IDLE_MAX,
  type IdleCompactionLevel,
  parseAntigravityAutoCompactWindow,
  parseCompactWhenIdleCount,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
} from "@t3tools/contracts/fork/idleCompactionLevels";
import { compactIdleChoice } from "@t3tools/contracts/fork/compactIdleChoice";
import { MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import type { LastUserInput } from "./lastUserInput.ts";

/**
 * Provider compaction policy: Claude compacts before cache expiry or after an idle wait;
 * Antigravity compacts right after a completed turn once context usage reaches `minTokens`.
 */
export type IdleCompactionPolicy =
  | {
      readonly driver: "claudeAgent";
      /** Compact only while the cache is warm and the next scheduled run would miss it. */
      readonly onlyBeforeScheduledRun: boolean;
      readonly cacheMinTokens: number;
      readonly idle: { readonly afterMs: number; readonly minTokens: number } | null;
    }
  | {
      readonly driver: "antigravity";
      readonly onlyBeforeScheduledRun: false;
      readonly minTokens: number;
    };

export const DEFAULT_IDLE_COMPACTION_POLICY = {
  driver: "claudeAgent",
  onlyBeforeScheduledRun: false,
  cacheMinTokens: COMPACT_WHEN_IDLE_DEFAULTS.cacheTokens,
  idle: null,
} satisfies IdleCompactionPolicy;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

/** Compaction policy for a thread's provider instance, or null when auto-compaction does not apply. */
export function resolveIdleCompactionPolicy(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): IdleCompactionPolicy | null {
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const driver = instance?.driver ?? instanceId;
  if (driver === "claudeAgent") {
    const mode = resolveIdleCompaction(settings, instanceId);
    if (mode === "off") return null;
    if (mode !== "beforeCacheExpires") {
      return { ...DEFAULT_IDLE_COMPACTION_POLICY, onlyBeforeScheduledRun: true };
    }
    const override = decodeClaudeSettings(instance?.config ?? {}).pipe(
      Option.map((config) => config.idleCompaction),
      Option.getOrElse(() => "default" as const),
    );
    return {
      driver: "claudeAgent",
      onlyBeforeScheduledRun: false,
      cacheMinTokens:
        parseCompactWhenIdleCount(
          settings.compactBeforeCacheExpiresTokens,
          COMPACT_WHEN_IDLE_MAX.tokens,
        ) ?? COMPACT_WHEN_IDLE_DEFAULTS.cacheTokens,
      idle:
        override === "default" && compactIdleChoice(settings) === "whenIdle"
          ? {
              afterMs:
                (parseCompactWhenIdleCount(
                  settings.compactWhenIdleMinutes,
                  COMPACT_WHEN_IDLE_MAX.minutes,
                ) ?? COMPACT_WHEN_IDLE_DEFAULTS.minutes) * 60_000,
              minTokens:
                parseCompactWhenIdleCount(
                  settings.compactWhenIdleTokens,
                  COMPACT_WHEN_IDLE_MAX.tokens,
                ) ?? COMPACT_WHEN_IDLE_DEFAULTS.tokens,
            }
          : null,
    };
  }
  if (driver === "antigravity") {
    const autoCompactWindow = decodeAntigravitySettings(instance?.config ?? {}).pipe(
      Option.map((config) => config.autoCompactWindow),
      Option.getOrElse(() => ""),
    );
    const minTokens = parseAntigravityAutoCompactWindow(autoCompactWindow);
    return minTokens === null
      ? null
      : { driver: "antigravity", onlyBeforeScheduledRun: false, minTokens };
  }
  return null;
}

/** When compaction should start under `policy`, or null when neither level applies. */
export function idleCompactionStart(
  policy: IdleCompactionPolicy,
  thread: {
    readonly nowMs: number;
    readonly usedTokens: number;
    readonly contextUsedTokens: number;
    /** Null when no message or answer on the thread came from a user or a bot. */
    readonly lastUserInputMs: number | null;
    /** When the cache level would start; null when the cache expiry is unknown or past. */
    readonly beforeCacheExpiresMs: number | null;
  },
): {
  readonly startMs: number;
  readonly level: Exclude<IdleCompactionLevel, "onReturn">;
} | null {
  if (policy.driver === "antigravity") {
    return thread.contextUsedTokens >= policy.minTokens
      ? { startMs: thread.nowMs, level: "autoWindow" as const }
      : null;
  }
  const cache =
    thread.usedTokens >= policy.cacheMinTokens && thread.beforeCacheExpiresMs !== null
      ? { startMs: thread.beforeCacheExpiresMs, level: "beforeCacheExpires" as const }
      : null;
  const idle =
    policy.idle !== null &&
    thread.usedTokens >= policy.idle.minTokens &&
    thread.lastUserInputMs !== null
      ? { startMs: thread.lastUserInputMs + policy.idle.afterMs, level: "whileIdle" as const }
      : null;
  if (cache === null || idle === null) return cache ?? idle;
  return idle.startMs < cache.startMs ? idle : cache;
}

/**
 * Whether idle auto-compaction must wait until pending background work finishes.
 * Antigravity keeps commands, timers, workflows, and native subagents alive across `/compact`.
 */
export const idleCompactionWaitsForBackgroundWork = (policy: IdleCompactionPolicy): boolean =>
  policy.driver !== "antigravity";

/**
 * Compaction waits while a delegated task's result is on its way, because delivering the result
 * starts a run. That run checks again when it completes.
 */
export const idleCompactionHeld = (run: OrchestrationV2Run) =>
  run.delegatedCompletion?.delivery != null;

/**
 * How long a due compaction waits for a background copy that is still being prepared. Only the
 * cache level loses its purpose at the cache expiry; the other levels wait for the copy to settle.
 */
export const idleCompactionCopyWait = (
  window: { readonly level: IdleCompactionLevel; readonly endMs: number },
  nowMs: number,
): Duration.Duration =>
  window.level === "beforeCacheExpires" ? Duration.millis(window.endMs - nowMs) : Duration.infinity;

/** The last user input, read only for a policy whose idle level counts from it. */
export const lastUserInputForPolicy = (
  lastUserInput: LastUserInput["Service"],
  policy: IdleCompactionPolicy,
  threadId: ThreadId,
) =>
  policy.driver === "claudeAgent" && policy.idle !== null
    ? lastUserInput.atMs(threadId)
    : Effect.succeed(null);

/**
 * Waits for the latest run's turn-end checkpoint capture, true when the thread must be checked
 * again. A failed capture does not report the run a second time, so Antigravity cannot rely on
 * that report to compact.
 */
export const idleCompactionAwaitedCapture = (
  orchestrator: Pick<OrchestratorV2["Service"], "awaitLatestRunCapture">,
  policy: IdleCompactionPolicy,
  threadId: ThreadId,
) =>
  policy.driver === "antigravity"
    ? orchestrator.awaitLatestRunCapture(threadId)
    : Effect.succeed(false);

export const idleCompactionMessageId = (
  level: Exclude<IdleCompactionLevel, "onReturn">,
  threadId: ThreadId,
  runId: RunId,
) =>
  MessageId.make(
    `${
      level === "whileIdle"
        ? WHILE_IDLE_COMPACTION_ID_PREFIX
        : level === "autoWindow"
          ? AUTO_WINDOW_COMPACTION_ID_PREFIX
          : "idle-compact:"
    }${threadId}:${runId}`,
  );
