import { MessageId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  SpokenCallBlockedReason,
  type SpokenCallError,
  SpokenCallMessageResult,
  VOICE_SPEAK_MAX_TEXT_LENGTH,
  VOICE_SPEAK_TOOL_NAME,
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
import { VoiceDuplexService } from "../voiceDuplex/VoiceDuplexService.ts";
import { mapSpokenCallError } from "./spokenCallFailure.ts";

const isNormalBlockCode = Schema.is(SpokenCallBlockedReason);

const VoiceSpeakTool = Tool.make(VOICE_SPEAK_TOOL_NAME, {
  description:
    "Deliver a reply during a voice call (<spoken_voice_call>) or two-agent voice session (<live_voice_discussion_mode>). Pass the latest user message ID as afterMessageId. Spoken calls gate on user speech and return heard progress on interruption.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_SPEAK_MAX_TEXT_LENGTH)).annotate({
      description: "Reply text (plain spoken text without Markdown, paths, or lists on calls).",
    }),
    afterMessageId: MessageId.annotate({
      description: "Latest user message ID from the voice prompt block.",
    }),
  }),
  success: Schema.Union([
    Schema.Struct({
      spokenMessage: SpokenCallMessageResult,
      message: Schema.String,
    }),
    Schema.Struct({
      blocked: Schema.Literal(true),
      reason: SpokenCallBlockedReason,
      message: Schema.String,
    }),
  ]),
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

export const layerHandlers = McpToolAccess.toLayer(
  SpokenCallToolkit,
  Effect.gen(function* () {
    const duplex = yield* VoiceDuplexService;
    return {
      [VOICE_SPEAK_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        Effect.gen(function* () {
          yield* refuseSendToUserForSubagent(VOICE_SPEAK_TOOL_NAME);
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const caller = yield* McpInvocationContext.requireThreadScope(
            scope,
            VOICE_SPEAK_TOOL_NAME,
          );
          return yield* duplex
            .speak({
              callerThreadId: caller.thread.threadId,
              text: params.text,
              afterMessageId: params.afterMessageId,
            })
            .pipe(
              Effect.catchIf(
                (
                  error: SpokenCallError,
                ): error is SpokenCallError & { readonly code: SpokenCallBlockedReason } =>
                  isNormalBlockCode(error.code),
                (error) =>
                  Effect.succeed({
                    blocked: true as const,
                    reason: error.code,
                    message: error.message,
                  }),
              ),
              Effect.mapError(mapSpokenCallError),
            );
        }),
      ),
    };
  }),
);
