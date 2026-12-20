import * as Schema from "effect/Schema";

export const DELEGATED_TASK_MESSAGE_ID_PREFIX = "message:delegated-task:" as const;

export function isDelegatedTaskMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(DELEGATED_TASK_MESSAGE_ID_PREFIX);
}

export const SessionViewMode = Schema.Literals(["messages", "trace", "activity"]);
export type SessionViewMode = typeof SessionViewMode.Type;

export const SessionViewItemKind = Schema.Literals([
  "user",
  "agent_message",
  "notice",
  "control",
  "assistant",
  "tool_call",
  "tool_result",
  "thinking",
]);
export type SessionViewItemKind = typeof SessionViewItemKind.Type;

export const SessionViewTimelineItemFields = {
  kind: Schema.optional(SessionViewItemKind),
  toolName: Schema.optional(Schema.NullOr(Schema.String)),
  proxyName: Schema.optional(Schema.NullOr(Schema.String)),
  args: Schema.optional(Schema.Unknown),
  callId: Schema.optional(Schema.NullOr(Schema.String)),
  isError: Schema.optional(Schema.NullOr(Schema.Boolean)),
  output: Schema.optional(Schema.NullOr(Schema.String)),
  finalized: Schema.optional(Schema.Boolean),
  fromVoice: Schema.optional(Schema.Boolean),
} as const;

export const DelegateTaskRootContextOptionFields = {
  includeRootContext: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true. Set false to omit root human conversation context.",
    }),
  ),
} as const;

export const DelegateTaskRootContextCommandFields = {
  includeRootContext: Schema.optional(Schema.Literal(false)),
} as const;
