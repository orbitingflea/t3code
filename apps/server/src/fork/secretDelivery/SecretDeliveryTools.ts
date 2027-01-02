import {
  DELIVER_SECRET_TOOL_NAME,
  DeliverSecretInput,
  DeliverSecretResult,
  DeliverSecretToolInput,
  type SecretDeliveryError,
} from "@t3tools/contracts/fork/secretDelivery";
import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../mcp/threadAccess.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretDelivery from "./SecretDeliveryService.ts";

export const makeCanDeliverSecret = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
  return Effect.fnUntraced(function* (
    scope: Pick<McpInvocationContext.McpInvocationScope, "thread" | "runtimeModeCeiling">,
    preloadedShell?: OrchestrationV2ThreadShell | null,
  ) {
    if (scope.thread === undefined) return false;
    if (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access") {
      return false;
    }
    if (preloadedShell === undefined && store === undefined) return undefined;
    const shell =
      preloadedShell !== undefined
        ? preloadedShell
        : yield* store!
            .getThreadShell(scope.thread.threadId)
            .pipe(Effect.orElseSucceed(() => null));
    return (
      shell !== null &&
      shell.deletedAt === null &&
      shell.archivedAt === null &&
      shell.providerInstanceId === scope.thread.providerInstanceId &&
      shell.runtimeMode === "full-access" &&
      shell.interactionMode === "default" &&
      (shell.linkOrigin === undefined || !linkOriginIsFenced(shell.linkOrigin))
    );
  });
});

const decodeDeliverSecretInput = Schema.decodeUnknownEffect(DeliverSecretInput);

function mapSecretDeliveryError(error: SecretDeliveryError): OrchestratorMcpFailure {
  switch (error.reason) {
    case "invalid_path":
    case "file_too_large":
    case "empty_file":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
}

const DeliverSecretTool = Tool.make(DELIVER_SECRET_TOOL_NAME, {
  description:
    "Deliver secret(s) from file(s) in a 24h private card. Deletes files unless keepFile is true.",
  parameters: DeliverSecretToolInput,
  success: DeliverSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Deliver a secret to the user")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.deliverSecretThreadsOnly);

export const SecretDeliveryToolkit = Toolkit.make(DeliverSecretTool);

export const layerHandlers = McpToolAccess.toLayer(
  SecretDeliveryToolkit,
  Effect.gen(function* () {
    const service = yield* SecretDelivery.orUnavailable;
    return {
      [DELIVER_SECRET_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          const caller = yield* loadCaller();
          const threadScope = yield* McpInvocationContext.requireThreadScope(
            caller.scope,
            DELIVER_SECRET_TOOL_NAME,
          );
          yield* assertNotLinked(caller, "deliver secrets from local files");
          if (
            caller.scope.runtimeModeCeiling !== undefined &&
            caller.scope.runtimeModeCeiling !== "full-access"
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `Only full-access, non-plan threads can deliver secrets from local files. This environment caps runtime mode at ${caller.scope.runtimeModeCeiling}.`,
            });
          }
          yield* assertFullAccess(
            caller,
            `Only full-access, non-plan threads can deliver secrets from local files. This thread is in ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
          );
          const validated = yield* decodeDeliverSecretInput(params).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: cause.message,
                }),
            ),
          );
          return yield* service
            .deliver({
              threadId: threadScope.thread.threadId,
              providerInstanceId: threadScope.thread.providerInstanceId,
              input: validated,
            })
            .pipe(Effect.mapError(mapSecretDeliveryError));
        }),
      ),
    };
  }),
);
