import { formatSpokenCallMessageDisplay } from "@t3tools/shared/fork/spokenCallSentences";
import { SquareIcon, Volume2Icon } from "lucide-react";

import type { TimelineRow } from "../../components/chat/timelineRowContext";
import { MessageAuthorHeading } from "../../components/chat/TimelineRowParts";

/** Text spoken aloud via `voice_speak`, keeping full text readable with an inline cutoff marker if interrupted. */
export function SpokenMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "spoken-message" }>;
}) {
  const { spokenMessage } = row;
  const display = formatSpokenCallMessageDisplay(spokenMessage);

  return (
    <div className="min-w-0 px-1 py-0.5" data-testid="spoken-call-message">
      <MessageAuthorHeading>T3 Code</MessageAuthorHeading>
      {spokenMessage.status === "speaking" ? (
        <div className="mb-0.5 inline-flex items-center gap-1 text-2xs text-muted-foreground">
          <Volume2Icon className="size-3" />
          <span>Speaking</span>
        </div>
      ) : null}
      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
        {display.hasCutoff ? (
          <>
            {display.heardText}
            <span
              data-testid="spoken-call-cutoff-marker"
              className="mx-1.5 inline-flex items-center gap-1 rounded-full border border-warning/35 bg-warning-surface px-1.5 py-0.5 align-middle text-2xs font-medium leading-none text-warning-foreground"
            >
              <SquareIcon className="size-2 fill-current" />
              {display.markerLabel}
            </span>
            {display.unheardText}
          </>
        ) : (
          spokenMessage.text
        )}
      </p>
    </div>
  );
}
