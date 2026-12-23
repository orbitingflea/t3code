import type {
  ComposerContextId,
  LiveVoiceChunkRole,
  MessageId,
  UnknownContextRecord,
} from "@t3tools/contracts";
import { createLiveVoiceContextRecord } from "@t3tools/shared/fork/liveVoicePrompt";

/**
 * Compatibility seam until spoken-call prompt types land in contracts and shared prompt helpers.
 */
export type LiveVoiceReplyMode = "text" | "spoken";

export function createVoiceCallContextRecord(input?: {
  readonly contextId?: ComposerContextId;
  readonly replyMode?: LiveVoiceReplyMode | undefined;
  readonly selectedText?: string | null;
  readonly chunkRole?: LiveVoiceChunkRole | undefined;
  readonly utteranceId?: string | undefined;
  readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
}): UnknownContextRecord {
  const base = createLiveVoiceContextRecord({
    ...(input?.contextId === undefined ? {} : { contextId: input.contextId }),
    ...(input?.selectedText === undefined ? {} : { selectedText: input.selectedText }),
    ...(input?.chunkRole === undefined ? {} : { chunkRole: input.chunkRole }),
    ...(input?.utteranceId === undefined ? {} : { utteranceId: input.utteranceId }),
    ...(input?.precedingMessageIds === undefined
      ? {}
      : { precedingMessageIds: input.precedingMessageIds }),
  });
  if (input?.replyMode !== "spoken") {
    return base;
  }
  const payload =
    typeof base.payload === "object" && base.payload !== null
      ? { ...(base.payload as Record<string, unknown>), replyMode: "spoken" as const }
      : { replyMode: "spoken" as const };
  return { ...base, payload };
}
