export interface SpokenCallSentenceSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface SpokenCallPlaybackProgress {
  readonly playedSeconds: number;
  readonly totalSeconds: number | null;
}

export interface SpokenCallCutoffResult {
  readonly heardCount: number;
  readonly totalSentences: number;
  readonly cutoffCharIndex: number;
  readonly heardText: string;
  readonly unheardText: string;
}

export interface SpokenCallMessageDisplayParts {
  readonly hasCutoff: boolean;
  readonly heardText: string;
  readonly unheardText: string;
  readonly markerLabel: string;
  readonly inlineDisplayText: string;
}

export function formatSpokenCallMessageDisplay(spokenMessage: {
  readonly status: "speaking" | "completed" | "interrupted";
  readonly text: string;
  readonly heardCount: number;
  readonly totalSentences: number;
  readonly cutoffCharIndex: number;
}): SpokenCallMessageDisplayParts {
  const hasCutoff =
    spokenMessage.status === "interrupted" &&
    spokenMessage.heardCount < spokenMessage.totalSentences;
  const markerLabel = "Stopped here";
  if (!hasCutoff) {
    return {
      hasCutoff: false,
      heardText: "",
      unheardText: spokenMessage.text,
      markerLabel,
      inlineDisplayText: spokenMessage.text,
    };
  }
  const heardText = spokenMessage.text.slice(0, spokenMessage.cutoffCharIndex);
  const unheardText = spokenMessage.text.slice(spokenMessage.cutoffCharIndex);
  return {
    hasCutoff: true,
    heardText,
    unheardText,
    markerLabel,
    inlineDisplayText:
      heardText.length > 0
        ? `${heardText} [${markerLabel}] ${unheardText}`
        : `[${markerLabel}] ${unheardText}`,
  };
}

const SENTENCE_BREAK_RE = /(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*(?=\s+)|[。！？]["'”’）」』]*/gu;
const CLAUSE_BREAK_RE = /[,;:]["'”’)\]]*(?=\s+)|[，；：]["'”’）」』]*/gu;
const FIRST_CLAUSE_MIN_CHARS = 12;
const SENTENCE_HEARD_RATIO_THRESHOLD = 0.85;
const SENTENCE_HEARD_REMAINING_SECONDS_THRESHOLD = 0.25;

export function splitLeadingSpokenClause(sentence: string): ReadonlyArray<string> {
  for (const match of sentence.matchAll(CLAUSE_BREAK_RE)) {
    const end = match.index + match[0].length;
    const head = sentence.slice(0, end).trim();
    if ((head.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < FIRST_CLAUSE_MIN_CHARS) continue;
    const tail = sentence.slice(end).trim();
    if (head && /[\p{L}\p{N}]/u.test(tail)) {
      return [head, tail];
    }
    break;
  }
  return [sentence];
}

/**
 * Splits spoken call text into logical sentences while preserving exact `[start, end)` offsets
 * in the original string so callers can report heard prefixes and place inline cutoff markers.
 */
export function splitSpokenCallSentences(text: string): ReadonlyArray<SpokenCallSentenceSpan> {
  const spans: SpokenCallSentenceSpan[] = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const newlineIndex = text.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    const rawLine = text.slice(lineStart, lineEnd);

    if (rawLine.trim().length > 0) {
      let cursor = 0;
      for (const match of rawLine.matchAll(SENTENCE_BREAK_RE)) {
        const end = match.index + match[0].length;
        const segment = rawLine.slice(cursor, end);
        const leadingWhitespace = segment.length - segment.trimStart().length;
        const trimmed = segment.trim();
        if (trimmed.length > 0) {
          const absStart = lineStart + cursor + leadingWhitespace;
          spans.push({
            text: trimmed,
            start: absStart,
            end: absStart + trimmed.length,
          });
        }
        cursor = end;
      }

      const tail = rawLine.slice(cursor);
      const leadingWhitespace = tail.length - tail.trimStart().length;
      const trimmedTail = tail.trim();
      if (trimmedTail.length > 0) {
        const absStart = lineStart + cursor + leadingWhitespace;
        spans.push({
          text: trimmedTail,
          start: absStart,
          end: absStart + trimmedTail.length,
        });
      }
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  return spans;
}

/**
 * Counts an interrupted sentence as heard once playback has nearly reached its end.
 */
export function shouldCountSentenceHeard(
  progress: SpokenCallPlaybackProgress | null | undefined,
): boolean {
  if (!progress || progress.totalSeconds === null || !Number.isFinite(progress.totalSeconds)) {
    return false;
  }
  if (progress.totalSeconds <= 0 || !Number.isFinite(progress.playedSeconds)) {
    return false;
  }
  const played = Math.max(0, Math.min(progress.playedSeconds, progress.totalSeconds));
  const remaining = progress.totalSeconds - played;
  return (
    played / progress.totalSeconds >= SENTENCE_HEARD_RATIO_THRESHOLD ||
    remaining <= SENTENCE_HEARD_REMAINING_SECONDS_THRESHOLD
  );
}

export function resolveSpokenCallCutoff(
  text: string,
  sentences: ReadonlyArray<SpokenCallSentenceSpan>,
  rawHeardCount: number,
): SpokenCallCutoffResult {
  const totalSentences = sentences.length;
  const heardCount = Math.max(0, Math.min(Math.trunc(rawHeardCount), totalSentences));
  if (totalSentences === 0 || heardCount === 0) {
    return {
      heardCount: 0,
      totalSentences,
      cutoffCharIndex: 0,
      heardText: "",
      unheardText: text,
    };
  }
  if (heardCount >= totalSentences) {
    return {
      heardCount: totalSentences,
      totalSentences,
      cutoffCharIndex: text.length,
      heardText: text,
      unheardText: "",
    };
  }
  const cutoffCharIndex = sentences[heardCount - 1]!.end;
  return {
    heardCount,
    totalSentences,
    cutoffCharIndex,
    heardText: text.slice(0, cutoffCharIndex),
    unheardText: text.slice(cutoffCharIndex),
  };
}
