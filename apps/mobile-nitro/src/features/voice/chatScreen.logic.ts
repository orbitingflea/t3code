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

export interface RawMeasuredMessage {
  readonly key: string;
  readonly rowFrame: WindowFrame;
  readonly textFrame: VerticalFrame | undefined;
  readonly safeAreaInsets: SafeAreaInsets;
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

function hasSafeAreaInset(insets: SafeAreaInsets): boolean {
  return insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0;
}

export function resolveAttachedMessageRows(input: {
  readonly screenX: number;
  readonly top: number;
  readonly candidates: ReadonlyArray<RawMeasuredMessage>;
}): ReadonlyArray<MeasuredMessage> {
  const { screenX, top, candidates } = input;
  const attached: MeasuredMessage[] = [];
  const zeroTopUnproven: Array<{
    readonly candidate: RawMeasuredMessage;
    readonly bottom: number;
  }> = [];

  const toMeasured = (candidate: RawMeasuredMessage): MeasuredMessage => {
    const { textTop, textBottom } = resolveMessageTextBounds(
      candidate.rowFrame,
      candidate.textFrame,
    );
    return {
      key: candidate.key,
      top: candidate.rowFrame.y,
      bottom: candidate.rowFrame.y + candidate.rowFrame.height,
      textTop,
      textBottom,
      readMarkdown: candidate.readMarkdown,
    };
  };

  for (const candidate of candidates) {
    const { rowFrame } = candidate;
    if (rowFrame.height <= 0) continue;
    if (rowFrame.y !== 0) {
      attached.push(toMeasured(candidate));
      continue;
    }
    const rowBottom = rowFrame.y + rowFrame.height;
    if (rowBottom <= top) continue;
    if (screenX > 1) {
      if (rowFrame.x >= screenX - 1) attached.push(toMeasured(candidate));
      continue;
    }
    if (Math.abs(rowFrame.x) > 1 || hasSafeAreaInset(candidate.safeAreaInsets)) {
      attached.push(toMeasured(candidate));
      continue;
    }
    zeroTopUnproven.push({ candidate, bottom: rowBottom });
  }

  if (zeroTopUnproven.length === 1) {
    const only = zeroTopUnproven[0]!;
    const overlapsAttached = attached.some((row) => row.top < only.bottom - 1 && row.bottom > 1);
    if (!overlapsAttached) {
      attached.push(toMeasured(only.candidate));
    }
  }

  return attached;
}

interface MeasuredMessage {
  readonly key: string;
  readonly top: number;
  readonly bottom: number;
  /** Vertical bounds of the message's text when the row also shows images or controls. */
  readonly textTop?: number;
  readonly textBottom?: number;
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
    .map((row) => ({
      row,
      textTop: row.textTop ?? row.top,
      textBottom: row.textBottom ?? row.bottom,
    }))
    .filter(
      ({ textTop, textBottom }) => textBottom > top && textTop < bottom && textBottom > textTop,
    )
    .sort((a, b) => a.textTop - b.textTop)
    .map(({ row, textTop, textBottom }) => {
      const text = markdownVisibleText(row.readMarkdown());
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
