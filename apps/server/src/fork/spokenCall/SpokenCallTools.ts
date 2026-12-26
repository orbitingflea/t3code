import { MessageId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  SpokenCallMessageResult,
  VOICE_SPEAK_MAX_TEXT_LENGTH,
  VOICE_SPEAK_TOOL_NAME,
  type SpokenCallError,
} from "@t3tools/contracts/fork/spokenCall";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nonSubagentThreadsOnly, refuseSendToUserForSubagent } from "../subagentSendToUserGuard.ts";
import * as SpokenCallService from "./SpokenCallService.ts";

const VoiceSpeakTool = Tool.make(VOICE_SPEAK_TOOL_NAME, {
  description:
    "Speak aloud during an active live voice call (<spoken_voice_call>). Pass the latest user message ID as afterMessageId. Rejects without playing if a newer user message arrived or the user is speaking; returns heard sentence progress on interruption.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_SPEAK_MAX_TEXT_LENGTH)).annotate({
      description: "Plain spoken text to read aloud verbatim (no Markdown, paths, or lists).",
    }),
    afterMessageId: MessageId.annotate({
      description: "Latest user message ID from <spoken_voice_call>.",
    }),
  }),
  success: Schema.Struct({
    spokenMessage: SpokenCallMessageResult,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Speak aloud on live voice call")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const SpokenCallToolkit = Toolkit.make(VoiceSpeakTool);

const mapSpokenCallError = (error: SpokenCallError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "empty_text" ||
      error.code === "already_speaking" ||
      error.code === "unread_user_message" ||
      error.code === "user_speaking" ||
      error.code === "no_active_call"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

export const layerHandlers = McpToolAccess.toLayer(
  SpokenCallToolkit,
  Effect.gen(function* () {
    const spokenCall = yield* SpokenCallService.orUnavailable;
    return {
      [VOICE_SPEAK_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          yield* refuseSendToUserForSubagent(VOICE_SPEAK_TOOL_NAME);
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const caller = yield* McpInvocationContext.requireThreadScope(
            scope,
            VOICE_SPEAK_TOOL_NAME,
          );
          return yield* spokenCall
            .speak({
              threadId: caller.thread.threadId,
              text: params.text,
              afterMessageId: params.afterMessageId,
            })
            .pipe(Effect.mapError(mapSpokenCallError));
        }),
      ),
    };
  }),
);
