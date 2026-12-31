import {
  DELIVER_SECRET_TOOL_NAME,
  DeliverSecretInput,
  DeliverSecretResult,
  DeliverSecretToolInput,
  type SecretDeliveryError,
} from "@t3tools/contracts/fork/secretDelivery";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretDelivery from "./SecretDeliveryService.ts";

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
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SecretDeliveryToolkit = Toolkit.make(DeliverSecretTool);

export const layerHandlers = McpToolAccess.toLayer(
  SecretDeliveryToolkit,
  Effect.gen(function* () {
    const service = yield* SecretDelivery.orUnavailable;
    return {
      [DELIVER_SECRET_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const caller = yield* McpInvocationContext.requireThreadScope(
            scope,
            DELIVER_SECRET_TOOL_NAME,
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
              threadId: caller.thread.threadId,
              providerInstanceId: caller.thread.providerInstanceId,
              input: validated,
            })
            .pipe(Effect.mapError(mapSecretDeliveryError));
        }),
      ),
    };
  }),
);
