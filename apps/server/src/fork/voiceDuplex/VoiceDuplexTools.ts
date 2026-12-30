import { MessageId, type ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SpokenCallMessageResult, VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import {
  isVoiceFastThreadId,
  VOICE_RELEASE_DRAFT_TOOL_NAME,
  VOICE_SHARE_NOTES_MAX_LENGTH,
  VOICE_SHARE_NOTES_TOOL_NAME,
} from "@t3tools/contracts/fork/voiceDuplex";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  description:
    "Deliver a draft from <voice_updates> to the user word for word. Rejects without delivering if a newer user message arrived or the user is speaking.",
  parameters: Schema.Struct({
    draftId: TrimmedNonEmptyString.annotate({ description: "Draft ID from <voice_updates>." }),
    afterMessageId: MessageId.annotate({ description: "Latest user message ID you were given." }),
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
    "While a quicker agent shares a voice conversation with you, give it background it needs for follow-up questions. The user does not see it. It arrives with the user's next message.",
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
  .annotate(Tool.Title, "Share notes with the voice agent")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

export const VoiceDuplexToolkit = Toolkit.make(ReleaseDraftTool, ShareNotesTool);

const callerVoice = Effect.fn("VoiceDuplexTools.callerVoice")(function* (
  service: Option.Option<VoiceDuplexService["Service"]>,
  toolName: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, toolName);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Voice conversations are unavailable.",
    });
  }
  return { voice: service.value, callerThreadId: thread.threadId };
});

export const layerHandlers = McpToolAccess.toLayer(
  VoiceDuplexToolkit,
  Effect.gen(function* () {
    const service = yield* Effect.serviceOption(VoiceDuplexService);
    return {
      [VOICE_RELEASE_DRAFT_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        callerVoice(service, VOICE_RELEASE_DRAFT_TOOL_NAME).pipe(
          Effect.flatMap(({ voice, callerThreadId }) =>
            voice
              .releaseDraft({ callerThreadId, ...params })
              .pipe(Effect.mapError(mapSpokenCallError)),
          ),
        ),
      ),
      [VOICE_SHARE_NOTES_TOOL_NAME]: McpToolAccess.actsAsCaller((params) =>
        callerVoice(service, VOICE_SHARE_NOTES_TOOL_NAME).pipe(
          Effect.flatMap(({ voice, callerThreadId }) =>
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

/** The fast voice agent can only talk. Nothing else on this server is listed for it or answers it. */
export const voiceToolVisible = (tool: string, threadId: ThreadId | undefined): boolean =>
  threadId !== undefined && isVoiceFastThreadId(threadId)
    ? FAST_VOICE_TOOLS.has(tool)
    : tool !== VOICE_RELEASE_DRAFT_TOOL_NAME;
