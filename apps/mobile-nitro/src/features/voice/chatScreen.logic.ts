import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";
import { markdownVisibleText } from "@t3tools/shared/fork/markdownVisibleText";

/** The last message counts as shown to its end within this distance. */
const END_TOLERANCE = 24;

interface MeasuredMessage {
  readonly key: string;
  readonly top: number;
  readonly bottom: number;
  readonly readMarkdown: () => string;
}

/**
 * Describes the messages between `top` and `bottom`. Native text does not say which of its
 * characters are visible, so a message that is cut off gives the same share of its text.
 */
export function describeChatScreen(input: {
  readonly top: number;
  readonly bottom: number;
  readonly lastKey: string | undefined;
  readonly rows: ReadonlyArray<MeasuredMessage>;
}): LiveVoiceScreen {
  const { top, bottom, lastKey, rows } = input;
  if (lastKey === undefined) return { shows: "nothing" };
  const visibleText = rows
    .filter((row) => row.bottom > top && row.top < bottom && row.bottom > row.top)
    .sort((a, b) => a.top - b.top)
    .map((row) => {
      const text = markdownVisibleText(row.readMarkdown());
      const at = (y: number) =>
        Math.round(Math.min(1, Math.max(0, (y - row.top) / (row.bottom - row.top))) * text.length);
      return text.slice(at(top), at(bottom));
    })
    .join("\n");
  const last = rows.find((row) => row.key === lastKey);
  return {
    shows: last !== undefined && last.bottom <= bottom + END_TOLERANCE ? "latest" : "earlier",
    visibleText,
  };
}
