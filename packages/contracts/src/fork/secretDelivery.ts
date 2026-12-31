import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  CommandId,
  IsoDateTime,
  NodeId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "../baseSchemas.ts";
import { secretRequestPageUrl } from "../secretRequest.ts";

export const DELIVER_SECRET_TOOL_NAME = "deliver_secret" as const;

export const SECRET_DELIVERY_WS_METHODS = {
  read: "fork.secrets.readDelivered",
} as const;

export const SECRET_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const SECRET_DELIVERY_MAX_BYTES = 65_536;

export const OrchestrationV2SecretDeliveryField = Schema.Struct({
  label: TrimmedNonEmptyString,
});
export type OrchestrationV2SecretDeliveryField = typeof OrchestrationV2SecretDeliveryField.Type;

export const OrchestrationV2SecretDeliveryFields = {
  type: Schema.Literal("secret_delivery"),
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  url: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(OrchestrationV2SecretDeliveryField)),
  expiresAt: IsoDateTime,
} as const;

export const OrchestrationV2SecretDeliveryRecordCommand = Schema.Struct({
  type: Schema.Literal("secret_delivery.record"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  turnItemId: TurnItemId,
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  url: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(OrchestrationV2SecretDeliveryField)),
  expiresAt: IsoDateTime,
});
export type OrchestrationV2SecretDeliveryRecordCommand =
  typeof OrchestrationV2SecretDeliveryRecordCommand.Type;

export const DeliverSecretFieldToolInput = Schema.Struct({
  label: Schema.String,
  file: Schema.String,
});

export const DeliverSecretToolInput = Schema.Struct({
  label: Schema.String,
  reason: Schema.String,
  file: Schema.optional(Schema.String),
  fields: Schema.optional(Schema.Array(DeliverSecretFieldToolInput)),
  url: Schema.optional(Schema.String),
  keepFile: Schema.optional(Schema.Boolean),
});
export type DeliverSecretToolInput = typeof DeliverSecretToolInput.Type;

const NonEmptyFilePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => !value.includes("\0"), {
    message: "file path must not contain null bytes",
  }),
);

export const DeliverSecretFieldInput = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  file: NonEmptyFilePath,
});
export type DeliverSecretFieldInput = typeof DeliverSecretFieldInput.Type;

export const DeliverSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  file: Schema.optional(NonEmptyFilePath),
  fields: Schema.optional(
    Schema.Array(DeliverSecretFieldInput).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  ),
  url: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.isMaxLength(2048),
      Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
        message: "url must be an http:// or https:// URL",
      }),
    ),
  ),
  keepFile: Schema.optional(Schema.Boolean),
});
export type DeliverSecretInput = typeof DeliverSecretInput.Type;

export const DeliverSecretResult = Schema.Struct({
  status: Schema.Literal("delivered"),
  turnItemId: TurnItemId,
  expiresAt: IsoDateTime,
  sourceFilesDeleted: Schema.Boolean,
  warning: Schema.optional(Schema.String),
});
export type DeliverSecretResult = typeof DeliverSecretResult.Type;

export const SecretDeliveryReadInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
});
export type SecretDeliveryReadInput = typeof SecretDeliveryReadInput.Type;

export const SecretDeliveryReadResult = Schema.Struct({
  values: Schema.Record(Schema.String, Schema.String),
  expiresAt: IsoDateTime,
});
export type SecretDeliveryReadResult = typeof SecretDeliveryReadResult.Type;

const SECRET_DELIVERY_FAILURE_MESSAGES = {
  load_failed: "Could not load the delivered secret.",
  not_found: "This secret is no longer available.",
  expired: "This secret has expired.",
  read_failed: "Could not read the secret.",
  store_failed: "Could not store the secret.",
  invalid_path: "Secret file must be an absolute path to a regular readable file.",
  file_too_large: "Secret file exceeds the 64 KiB limit.",
  empty_file: "Secret file is empty.",
  record_failed: "Stored the secret, but could not record the card.",
  unavailable: "Secret delivery is unavailable on this server.",
} as const;

export const SecretDeliveryFailureReason = Schema.Literals(
  Object.keys(SECRET_DELIVERY_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_DELIVERY_FAILURE_MESSAGES
  >,
);
export type SecretDeliveryFailureReason = typeof SecretDeliveryFailureReason.Type;

export class SecretDeliveryError extends Schema.TaggedError<SecretDeliveryError>()(
  "SecretDeliveryError",
  {
    reason: SecretDeliveryFailureReason,
    detail: Schema.optional(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? SECRET_DELIVERY_FAILURE_MESSAGES[this.reason];
  }
}

const WsSecretsReadDeliveredRpc = Rpc.make(SECRET_DELIVERY_WS_METHODS.read, {
  payload: SecretDeliveryReadInput,
  success: SecretDeliveryReadResult,
  error: Schema.Union([SecretDeliveryError, EnvironmentAuthorizationError]),
});

export const SECRET_DELIVERY_RPC_AGGREGATES = {
  [SECRET_DELIVERY_WS_METHODS.read]: "secrets",
} as const;

export const WS_SECRET_DELIVERY_RPCS = [WsSecretsReadDeliveredRpc] as const;
