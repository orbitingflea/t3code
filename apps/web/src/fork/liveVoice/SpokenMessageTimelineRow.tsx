import { SPOKEN_REPLY_SPEAKING_LABEL } from "@t3tools/client-runtime/fork/copy";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { spokenCallMessageMarkdown } from "@t3tools/shared/fork/spokenCallSentences";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import { use } from "react";

import { AssistantCitationSource } from "../../components/chat/AssistantCitationSource";
import { threadLinkOrigins } from "../../components/chat/MarkdownThreadLink";
import { toastReadAloudError } from "../../components/chat/ReadAloudButton";
import { AssistantMessageMeta } from "../../components/chat/TimelineAssistantRows";
import { TimelineRowCtx, type TimelineRow } from "../../components/chat/timelineRowContext";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
} from "../../components/chat/TimelineRowParts";
import ChatMarkdown from "../../components/ChatMarkdown";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
} from "../../speech/readAloudHighlight";

/** Text spoken aloud via `voice_speak`, keeping full text readable with an inline cutoff marker if interrupted. */
export function SpokenMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "spoken-message" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const { spokenMessage } = row;
  const speaking = spokenMessage.status === "speaking";
  const renderedMarkdown = spokenCallMessageMarkdown(spokenMessage, {
    appOrigins: threadLinkOrigins(ctx.threadRef?.environmentId ?? null),
  });
  const speechMatchesRendered = renderedMarkdown === spokenMessage.text;
  const readAloudId = `${ctx.routeThreadKey}:${row.id}`;

  return (
    <div className="relative min-w-0 px-1 py-0.5" data-testid="spoken-call-message">
      <MessageAuthorHeading>T3 Code</MessageAuthorHeading>
      {speaking ? (
        <div className="mb-0.5 inline-flex items-center gap-1 text-2xs text-muted-foreground">
          <Volume2Icon className="size-3" />
          <span>{SPOKEN_REPLY_SPEAKING_LABEL}</span>
        </div>
      ) : null}
      <div
        data-thread-find-text="true"
        ref={speechMatchesRendered ? readAloudHighlightRoot(readAloudId) : undefined}
        onMouseMove={
          speechMatchesRendered
            ? (event) => hoverReadAloudWord(readAloudId, event.nativeEvent)
            : undefined
        }
        onMouseLeave={speechMatchesRendered ? () => clearReadAloudHover(readAloudId) : undefined}
        onClick={
          speechMatchesRendered && !speaking
            ? (event) => {
                const reading = jumpReadAloudOnClick(
                  readAloudId,
                  spokenMessage.text,
                  event.nativeEvent,
                );
                if (reading)
                  void reading.then(() =>
                    toastReadAloudError(readAloudId, gt`Could not read aloud`),
                  );
              }
            : undefined
        }
      >
        <AssistantCitationSource
          messageId={MessageId.make(row.id)}
          {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
          itemKey={row.id}
          request={ctx.citationRequest}
          listRef={ctx.listRef}
        >
          <ChatMarkdown
            text={renderedMarkdown}
            assistantReply
            speechOffsets={ctx.readAloudEnabled && !speaking && speechMatchesRendered}
            previewMarkdownFences
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            lineBreaks={shouldPreserveAssistantLineBreaks(spokenMessage.text)}
            skills={ctx.skills}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
            onUseArtifactTemplate={ctx.onUseArtifactTemplate}
            onRunShellCommand={ctx.onRunShellCommand}
            onImageExpand={ctx.onImageExpand}
          />
        </AssistantCitationSource>
      </div>
      {!speaking ? (
        <AssistantMessageMeta
          className="mt-1.5"
          projectedItem={row.projectedItem}
          message={{
            id: MessageId.make(row.id),
            role: "assistant",
            text: spokenMessage.text,
            runId: row.projectedItem?.item.runId ?? null,
            streaming: false,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          }}
          showCopyButton
          copyStreaming={false}
        />
      ) : null}
    </div>
  );
}
