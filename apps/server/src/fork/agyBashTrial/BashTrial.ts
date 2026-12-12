import { linkOriginIsFenced, type ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";

// Only opt in instances verified to have direct and proxy MCP access. Terminal-only
// accounts need the native shell to reach T3 at all.
export const bashTrialEnabled = (env: NodeJS.ProcessEnv, instanceId: ProviderInstanceId) =>
  env.T3CODE_AGY_BASH_INSTANCES?.split(",").some((id) => id.trim() === instanceId) === true;

export const makeBashTrial = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
  return Effect.fnUntraced(function* (scope: McpInvocationContext.McpInvocationScope) {
    const { thread, runtimeModeCeiling } = scope;
    if (
      !thread ||
      !registry ||
      !store ||
      !bashTrialEnabled(env, thread.providerInstanceId) ||
      (runtimeModeCeiling !== undefined && runtimeModeCeiling !== "full-access")
    )
      return false;
    const provider = (yield* registry.getProviders).find(
      (p) => p.instanceId === thread.providerInstanceId,
    );
    if (provider?.driver !== "antigravity") return false;
    const shell = yield* store
      .getThreadShell(thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return (
      shell !== null &&
      shell.providerInstanceId === thread.providerInstanceId &&
      shell.runtimeMode === "full-access" &&
      shell.interactionMode === "default" &&
      shell.archivedAt === null &&
      shell.deletedAt === null &&
      (shell.linkOrigin === undefined || !linkOriginIsFenced(shell.linkOrigin))
    );
  });
});

export const bashTrialOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined && scope.bashTrial === true;
};

export const legacyBackgroundStartOnly = () =>
  McpInvocationContext.hiddenFromOutsideClients() && !bashTrialOnly();
