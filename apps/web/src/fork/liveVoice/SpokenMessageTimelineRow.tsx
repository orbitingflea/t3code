import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { spokenCallMessageMarkdown } from "@t3tools/shared/fork/spokenCallSentences";
import { Volume2Icon } from "lucide-react";
import { use } from "react";

import { TimelineRowCtx, type TimelineRow } from "../../components/chat/timelineRowContext";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
} from "../../components/chat/TimelineRowParts";
import ChatMarkdown from "../../components/ChatMarkdown";

/** Text spoken aloud via `voice_speak`, keeping full text readable with an inline cutoff marker if interrupted. */
export function SpokenMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "spoken-message" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const { spokenMessage } = row;

  return (
    <div className="min-w-0 px-1 py-0.5" data-testid="spoken-call-message">
      <MessageAuthorHeading>T3 Code</MessageAuthorHeading>
      {spokenMessage.status === "speaking" ? (
        <div className="mb-0.5 inline-flex items-center gap-1 text-2xs text-muted-foreground">
          <Volume2Icon className="size-3" />
          <span>Speaking</span>
        </div>
      ) : null}
      <div data-thread-find-text="true">
        <ChatMarkdown
          text={spokenCallMessageMarkdown(spokenMessage)}
          assistantReply
          previewMarkdownFences
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          lineBreaks={shouldPreserveAssistantLineBreaks(spokenMessage.text)}
          skills={ctx.skills}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onImageExpand={ctx.onImageExpand}
        />
      </div>
    </div>
  );
}
