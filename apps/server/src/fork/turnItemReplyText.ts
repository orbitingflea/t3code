import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { spokenCallMessageMarkdown } from "@t3tools/shared/fork/spokenCallSentences";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";

export type ReplyTextTurnItem =
  | {
      readonly type: "assistant_message";
      readonly text: string;
      readonly streaming?: boolean | undefined;
    }
  | {
      readonly type: "dynamic_tool";
      readonly status?: OrchestrationV2TurnItem["status"] | undefined;
      readonly toolName: string | null | undefined;
      readonly input?: unknown;
      readonly output?: unknown;
    }
  | {
      readonly type: Exclude<OrchestrationV2TurnItem["type"], "assistant_message" | "dynamic_tool">;
    };

export interface TurnItemReplyTextOptions {
  /** `"heard"` (default) keeps settled/heard text; `"displayed"` matches what chat renders. */
  readonly mode?: "heard" | "displayed" | undefined;
}

/**
 * Returns the assistant reply text carried by a turn item, whether stored as a plain
 * `assistant_message` or a spoken `dynamic_tool` (`voice_speak`, `voice_release_draft`, or
 * OpenCode Code Mode `execute`). Returns `undefined` for non-reply items.
 */
export function turnItemReplyText(
  item: ReplyTextTurnItem,
  options?: TurnItemReplyTextOptions,
): string | undefined {
  const mode = options?.mode ?? "heard";
  if (item.type === "assistant_message") {
    if (mode === "heard" && item.streaming) return undefined;
    return item.text;
  }
  if (item.type !== "dynamic_tool") return undefined;

  if (mode === "displayed") {
    if (item.status !== undefined && item.status !== "running" && item.status !== "completed") {
      return undefined;
    }
    const spoken = spokenMessageFromToolItem(item);
    return spoken === undefined ? undefined : spokenCallMessageMarkdown(spoken);
  }

  if (item.status !== undefined && item.status !== "completed") return undefined;
  const spoken = spokenMessageFromToolItem(item);
  if (spoken === undefined || spoken.status === "speaking" || spoken.heardCount === 0) {
    return undefined;
  }
  const heard = spoken.text.slice(0, spoken.cutoffCharIndex);
  return heard.trim().length === 0 ? undefined : heard;
}
