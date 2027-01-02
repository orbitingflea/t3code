import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

export class T3BashUnavailableError extends Schema.TaggedError<T3BashUnavailableError>()(
  "T3BashUnavailableError",
  {},
) {
  override get message(): string {
    return "T3 Bash is unavailable. No command started.";
  }
}

export const BASH_PROXY_DIRECT_TOOLS = ["bash"] as const;

export const BASH_PROVIDERS = {
  claudeAgent: { disallowedTools: ["Bash", "PowerShell", "Monitor"] },
  codex: { threadConfig: { "features.shell_tool": false } },
  antigravity: {
    guidance:
      "Use T3 `bash` for commands and `schedule_task` for schedules (direct, `call_mcp_tool` or `tool_call`).",
  },
} as const;

type BashThread = Pick<
  OrchestrationV2AppThread,
  "providerInstanceId" | "archivedAt" | "deletedAt" | "linkOrigin"
>;

const isLocalThread = (thread: BashThread, instanceId: ProviderInstanceId) =>
  thread.providerInstanceId === instanceId &&
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

export const canOfferBash = (
  driver: string,
  instanceId: ProviderInstanceId,
  thread: BashThread,
  env: NodeJS.ProcessEnv,
) =>
  Object.hasOwn(BASH_PROVIDERS, driver) &&
  isLocalThread(thread, instanceId) &&
  // Terminal-only accounts need their native shell to reach MCP.
  !env.T3CODE_BASH_EXCLUDED_INSTANCES?.split(",").some((id) => id.trim() === instanceId);

export const usesBash = (
  session: { readonly capabilities?: ReadonlySet<string> } | undefined,
  policy:
    | Pick<ProviderAdapterRuntimePolicy, "runtimeMode" | "interactionMode" | "maxRuntimeMode">
    | undefined,
) =>
  session?.capabilities?.has("bash") === true &&
  policy?.runtimeMode === "full-access" &&
  policy.interactionMode === "default" &&
  (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access");

// Credentials survive mode changes. Recheck the live thread for every list and call.
export const makeLimitBashAccess = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
  return Effect.fnUntraced(function* (
    scope: McpInvocationContext.McpInvocationScope,
    preloadedShell?: OrchestrationV2ThreadShell | null,
  ) {
    const { thread, runtimeModeCeiling } = scope;
    if (!scope.capabilities.has("bash")) return scope.capabilities;
    const denied = new Set(scope.capabilities);
    denied.delete("bash");
    if (!thread || (preloadedShell === undefined && !store)) return denied;
    if (runtimeModeCeiling !== undefined && runtimeModeCeiling !== "full-access") return denied;
    const shell =
      preloadedShell !== undefined
        ? preloadedShell
        : yield* store!.getThreadShell(thread.threadId).pipe(Effect.orElseSucceed(() => null));
    return shell !== null &&
      isLocalThread(shell, thread.providerInstanceId) &&
      usesBash(scope, {
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        maxRuntimeMode: runtimeModeCeiling,
      })
      ? scope.capabilities
      : denied;
  });
});

export const unifiedBashOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined && scope.capabilities.has("bash");
};

export const legacyBackgroundStartOnly = () =>
  McpInvocationContext.hiddenFromOutsideClients() && !unifiedBashOnly();

const MAX_TRACKED_MCP_SESSIONS = 256;

interface BashMcpListedTracker {
  seq: number;
  readonly epochs: Map<string, number>;
}

const bashMcpListedTrackers = new WeakMap<McpProviderSessions["Service"], BashMcpListedTracker>();

export const recordBashMcpListed = (
  sessions: McpProviderSessions["Service"],
  providerSessionId: string,
): void => {
  let tracker = bashMcpListedTrackers.get(sessions);
  if (tracker === undefined) {
    tracker = { seq: 0, epochs: new Map() };
    bashMcpListedTrackers.set(sessions, tracker);
  }
  tracker.seq += 1;
  tracker.epochs.delete(providerSessionId);
  tracker.epochs.set(providerSessionId, tracker.seq);
  for (const oldest of tracker.epochs.keys()) {
    if (tracker.epochs.size <= MAX_TRACKED_MCP_SESSIONS) break;
    tracker.epochs.delete(oldest);
  }
};

export const bashMcpListedEpoch = (
  sessions: McpProviderSessions["Service"],
  providerSessionId: string,
): number => bashMcpListedTrackers.get(sessions)?.epochs.get(providerSessionId) ?? 0;
