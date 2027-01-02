import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";
import { markdownVisibleText } from "@t3tools/shared/fork/markdownVisibleText";

/** The last message counts as shown to its end within this distance. */
const END_TOLERANCE = 24;

interface VerticalFrame {
  readonly y: number;
  readonly height: number;
}

interface WindowFrame extends VerticalFrame {
  readonly x: number;
}

interface SafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface MeasuredMessageTextSegment {
  readonly textTop: number;
  readonly textBottom: number;
  readonly readMarkdown: () => string;
}

export function resolveMessageTextBounds(
  rowFrame: VerticalFrame,
  textFrame: VerticalFrame | undefined,
): { readonly textTop: number; readonly textBottom: number } {
  const valid =
    textFrame !== undefined &&
    textFrame.height > 0 &&
    textFrame.y >= rowFrame.y - 1 &&
    textFrame.y + textFrame.height <= rowFrame.y + rowFrame.height + 1;
  return valid
    ? { textTop: textFrame.y, textBottom: textFrame.y + textFrame.height }
    : { textTop: 0, textBottom: 0 };
}

export function resolveMessageTextSegments(
  rowFrame: VerticalFrame,
  segments: ReadonlyArray<{
    readonly frame: VerticalFrame | undefined;
    readonly readMarkdown: () => string;
  }>,
): ReadonlyArray<MeasuredMessageTextSegment> {
  return segments.flatMap(({ frame, readMarkdown }) => {
    const { textTop, textBottom } = resolveMessageTextBounds(rowFrame, frame);
    return textBottom > textTop ? [{ textTop, textBottom, readMarkdown }] : [];
  });
}

function hasSafeAreaInset(insets: SafeAreaInsets): boolean {
  return insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0;
}

/**
 * Detached list cells measure at `(0, 0)` with zero safe-area insets. Keep `y === 0` rows only
 * when window position or safe-area insets positively prove window attachment.
 */
export function isRowAttachedToWindow(input: {
  readonly screenX: number;
  readonly rowFrame: WindowFrame;
  readonly safeAreaInsets: SafeAreaInsets;
}): boolean {
  const { screenX, rowFrame, safeAreaInsets } = input;
  if (rowFrame.height <= 0) return false;
  if (rowFrame.y !== 0) return true;
  if (screenX > 1) return rowFrame.x >= screenX - 1;
  return Math.abs(rowFrame.x) > 1 || hasSafeAreaInset(safeAreaInsets);
}

interface MeasuredMessage {
  readonly key: string;
  readonly top: number;
  readonly bottom: number;
  /** Vertical bounds of the message's text when the row also shows images or controls. */
  readonly textTop?: number;
  readonly textBottom?: number;
  /** Measured text segments when a row interleaves text with non-text controls. */
  readonly textSegments?: ReadonlyArray<MeasuredMessageTextSegment>;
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
    .flatMap((row) =>
      row.textSegments !== undefined
        ? row.textSegments
        : [
            {
              textTop: row.textTop ?? row.top,
              textBottom: row.textBottom ?? row.bottom,
              readMarkdown: row.readMarkdown,
            },
          ],
    )
    .filter(
      ({ textTop, textBottom }) => textBottom > top && textTop < bottom && textBottom > textTop,
    )
    .sort((a, b) => a.textTop - b.textTop)
    .map(({ textTop, textBottom, readMarkdown }) => {
      const text = markdownVisibleText(readMarkdown());
      const at = (y: number) =>
        Math.round(Math.min(1, Math.max(0, (y - textTop) / (textBottom - textTop))) * text.length);
      return text.slice(at(top), at(bottom));
    })
    .filter((part) => part.length > 0)
    .join("\n");
  const last = rows.find((row) => row.key === lastKey);
  return {
    shows: last !== undefined && last.bottom <= bottom + END_TOLERANCE ? "latest" : "earlier",
    visibleText,
  };
}
