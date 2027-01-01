import { MessageId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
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

const VoiceSpeakTool = Tool.make(VOICE_SPEAK_TOOL_NAME, {
  description:
    "Deliver a reply during a live voice call (<spoken_voice_call>) or two-agent voice/meeting session (<live_voice_discussion_mode>). Pass the latest user message ID as afterMessageId. On spoken calls, rejects without playing if a newer user message arrived or the user is speaking and returns heard sentence progress on interruption; in two-agent text voice and meetings, newer user speech does not block delivery, only unread speech from the other agent does.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_SPEAK_MAX_TEXT_LENGTH)).annotate({
      description:
        "Reply text to deliver (plain spoken text with no Markdown, paths, or lists on spoken calls).",
    }),
    afterMessageId: MessageId.annotate({
      description:
        "Latest user message ID from <spoken_voice_call> or <live_voice_discussion_mode>.",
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
            .pipe(Effect.mapError(mapSpokenCallError));
        }),
      ),
    };
  }),
);
