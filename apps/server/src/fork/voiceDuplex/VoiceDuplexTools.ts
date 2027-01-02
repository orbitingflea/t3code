import { MessageId, type ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import { SpokenCallMessageResult, VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  isVoiceFastThreadId,
  VOICE_RELEASE_DRAFT_TOOL_NAME,
  VOICE_SHARE_NOTES_MAX_LENGTH,
  VOICE_SHARE_NOTES_TOOL_NAME,
} from "@t3tools/contracts/fork/voiceDuplex";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { mapSpokenCallError } from "../spokenCall/spokenCallFailure.ts";
import { nonSubagentThreadsOnly } from "../subagentSendToUserGuard.ts";
import { VoiceDuplexService } from "./VoiceDuplexService.ts";

const ReleaseDraftTool = Tool.make(VOICE_RELEASE_DRAFT_TOOL_NAME, {
  description: "Deliver a draft from <voice_updates> word for word.",
  parameters: Schema.Struct({
    draftId: TrimmedNonEmptyString,
    afterMessageId: MessageId,
  }),
  success: Schema.Struct({ spokenMessage: SpokenCallMessageResult, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Deliver a voice draft")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

const ShareNotesTool = Tool.make(VOICE_SHARE_NOTES_TOOL_NAME, {
  description:
    "Give the quicker agent in a voice conversation background for follow-ups. The user does not see it.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(VOICE_SHARE_NOTES_MAX_LENGTH)),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Share voice notes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

export const VoiceDuplexToolkit = Toolkit.make(ReleaseDraftTool, ShareNotesTool);

const callerThreadIdOf = Effect.fn("VoiceDuplexTools.callerThreadIdOf")(function* (
  toolName: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, toolName);
  return thread.threadId;
});

export const layerHandlers = McpToolAccess.toLayer(
  VoiceDuplexToolkit,
  Effect.gen(function* () {
    const voice = yield* VoiceDuplexService;
    return {
      [VOICE_RELEASE_DRAFT_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        callerThreadIdOf(VOICE_RELEASE_DRAFT_TOOL_NAME).pipe(
          Effect.flatMap((callerThreadId) =>
            voice
              .releaseDraft({ callerThreadId, ...params })
              .pipe(Effect.mapError(mapSpokenCallError)),
          ),
        ),
      ),
      [VOICE_SHARE_NOTES_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        callerThreadIdOf(VOICE_SHARE_NOTES_TOOL_NAME).pipe(
          Effect.flatMap((callerThreadId) =>
            voice
              .shareNotes({ callerThreadId, text: params.text })
              .pipe(Effect.mapError(mapSpokenCallError)),
          ),
          Effect.as({ message: "Shared. The user does not see it." }),
        ),
      ),
    };
  }),
);

const FAST_VOICE_TOOLS: ReadonlySet<string> = new Set([
  VOICE_SPEAK_TOOL_NAME,
  VOICE_RELEASE_DRAFT_TOOL_NAME,
]);

/**
 * Gates voice tool visibility by runner track and speaking policy.
 * `prefix_speak_silent` runners receive no speech tools; fast `tool_only` runners receive only
 * speech/draft tools, and non-fast runners never receive the draft tool.
 */
export const voiceToolVisible = (
  tool: string,
  threadId: ThreadId | undefined,
  speakingPolicy?: LogicalSpeakingPolicy | undefined,
): boolean => {
  const isFast = threadId !== undefined && isVoiceFastThreadId(threadId);
  if (speakingPolicy === "prefix_speak_silent") {
    return isFast ? false : !FAST_VOICE_TOOLS.has(tool);
  }
  return isFast ? FAST_VOICE_TOOLS.has(tool) : tool !== VOICE_RELEASE_DRAFT_TOOL_NAME;
};
