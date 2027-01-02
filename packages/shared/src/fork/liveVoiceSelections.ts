import {
  LIVE_VOICE_MAX_SELECTED_TEXT_CHARS,
  LIVE_VOICE_MAX_SELECTIONS,
  type LiveVoiceContextPayload,
  type LiveVoiceSelection,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";

import { disarmSlashCommands } from "../model.ts";
import { withoutWebhookUrlToken } from "./webhookUrlToken.ts";

/** Leaves room in a message's context for the updates two voice agents exchange. */
const MAX_TOTAL_SELECTED_TEXT_CHARS = 12_000;
const OMISSION_NOTE_CHARS = 40;
const EXCERPT_SIDE_CHARS = 50;
const MARK_EXCERPT_SIDE_CHARS = 25;

export const headOf = (text: string, chars: number) =>
  text.slice(0, chars).replace(/[\uD800-\uDBFF]$/u, "");
export const tailOf = (text: string, chars: number) =>
  text.slice(-chars).replace(/^[\uDC00-\uDFFF]/u, "");

export function normalizeLiveVoiceSelectedText(raw: string | null | undefined): string | undefined {
  const text = raw?.replace(/\r\n?/g, "\n").trim();
  if (!text) return undefined;
  if (text.length <= LIVE_VOICE_MAX_SELECTED_TEXT_CHARS) return text;
  const safe = withoutWebhookUrlToken(text);
  if (safe.length <= LIVE_VOICE_MAX_SELECTED_TEXT_CHARS) return safe;
  const side = Math.floor((LIVE_VOICE_MAX_SELECTED_TEXT_CHARS - OMISSION_NOTE_CHARS) / 2);
  const head = headOf(safe, side).trimEnd();
  const tail = tailOf(safe, side).trimStart();
  return `${head}\n[… ${safe.length - head.length - tail.length} characters omitted …]\n${tail}`;
}

function excerptOf(text: string, sideChars: number): string {
  const line = text.replace(/\s+/gu, " ");
  if (line.length <= sideChars * 2) return line;
  const safe = withoutWebhookUrlToken(line);
  return safe.length <= sideChars * 2
    ? safe
    : `${headOf(safe, sideChars).trimEnd()}…${tailOf(safe, sideChars).trimStart()}`;
}

/** Later selections are more likely to matter, so they keep their full text first. */
export function limitLiveVoiceSelections(
  selections: ReadonlyArray<LiveVoiceSelection>,
): ReadonlyArray<LiveVoiceSelection> {
  const limited: LiveVoiceSelection[] = [];
  let room = MAX_TOTAL_SELECTED_TEXT_CHARS;
  for (const selection of selections.slice(-LIVE_VOICE_MAX_SELECTIONS).reverse()) {
    const full = normalizeLiveVoiceSelectedText(selection.text);
    if (full === undefined) continue;
    const text =
      selection.held === true || full.length > room ? excerptOf(full, EXCERPT_SIDE_CHARS) : full;
    room -= text.length;
    limited.push({ ...selection, text });
  }
  return limited.reverse();
}

export interface LiveVoiceSelectionItem {
  readonly text: string;
  readonly atMs?: number | undefined;
  readonly held?: true | undefined;
}

export const liveVoiceSelectionsOf = (
  payload: LiveVoiceContextPayload | null,
): ReadonlyArray<LiveVoiceSelectionItem> =>
  payload?.selections ??
  (payload?.selectedText === undefined ? [] : [{ text: payload.selectedText }]);

export function escapeScreenTextForPrompt(text: string): string {
  return disarmSlashCommands(text)
    .replace(
      /<(?=\/?(?:live_voice_discussion_mode|spoken_voice_call|screen_selections|screen_views|voice_updates)\b)/gi,
      "&lt;",
    )
    .replace(/\p{Sc}(?=[\w:-]*[A-Za-z])/gu, "$&\u200b");
}

/** A recording sent as several audio files, split where the user selected something. */
export interface LiveVoiceAudioPieces {
  readonly count: number;
  /** For each selection, how many of the files were spoken before it. */
  readonly before: ReadonlyArray<number>;
}

const SELECTIONS_NOTE =
  "What the user selected on screen around this speech. A selection may be unintentional, so treat it only as a hint. For words like 'this' or 'here', consider the last selection before them first, then the one just after.";
const TIMES_NOTE =
  "Times are seconds into the recording; a [selection N] mark in the text is the same moment.";
const PIECES_NOTE =
  "The audio files are one uninterrupted speech, split only where the user selected something, in the order listed here.";

export function formatLiveVoiceSelections(
  selections: ReadonlyArray<LiveVoiceSelectionItem>,
  pieces?: LiveVoiceAudioPieces | undefined,
): string | null {
  if (selections.length === 0) return null;
  const entry = ({ text, held }: LiveVoiceSelectionItem, index: number, when: string) =>
    `[selection ${index + 1}]${held === true ? " still selected from an earlier message" : when}:\n${escapeScreenTextForPrompt(text)}`;
  const hasTimes = selections.some((selection) => selection.atMs !== undefined);
  const lines =
    pieces === undefined
      ? selections.map((selection, index) =>
          entry(
            selection,
            index,
            selection.atMs === undefined
              ? ""
              : selection.atMs <= 0
                ? " before speaking"
                : ` ${(selection.atMs / 1000).toFixed(1)} s`,
          ),
        )
      : Array.from({ length: pieces.count + 1 }, (_, piece) => [
          ...selections.flatMap((selection, index) =>
            pieces.before[index] === piece ? [entry(selection, index, "")] : [],
          ),
          ...(piece < pieces.count ? [`(audio file ${piece + 1} of ${pieces.count})`] : []),
        ]).flat();
  const timingNote = pieces !== undefined ? PIECES_NOTE : hasTimes ? TIMES_NOTE : null;
  const note = timingNote === null ? SELECTIONS_NOTE : `${SELECTIONS_NOTE} ${timingNote}`;
  return `<screen_selections note="${note}">\n${lines.join("\n")}\n</screen_selections>`;
}

const WORD_START =
  /(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{M}\p{N}'’])+$/u;

/** Moves a position inside a word to the word's start. */
function atWordStart(text: string, offset: number): number {
  const before = WORD_START.exec(text.slice(0, offset));
  return before && WORD_START.test(text.slice(offset).slice(0, 1))
    ? offset - before[0].length
    : offset;
}

/**
 * Marks in a transcript where each selection was made. A message's own prompt lists the selections,
 * so its marks only carry their numbers; anywhere else the marks carry a short excerpt.
 */
export function insertSelectionMarks(input: {
  readonly transcript: string;
  readonly offsets: ReadonlyArray<number> | undefined;
  readonly selections: ReadonlyArray<LiveVoiceSelectionItem>;
  readonly style: "numbered" | "excerpt";
}): string {
  const { transcript, offsets, selections, style } = input;
  if (offsets === undefined || offsets.length !== selections.length) return transcript;
  let output = "";
  let cursor = 0;
  for (const [index, selection] of selections.entries()) {
    if (selection.atMs === undefined) continue;
    if (style === "excerpt" && selection.held === true) continue;
    const offset = Math.max(
      cursor,
      atWordStart(transcript, headOf(transcript, offsets[index]!).length),
    );
    const mark =
      style === "numbered"
        ? `[selection ${index + 1}]`
        : `[selected: "${escapeScreenTextForPrompt(excerptOf(selection.text, MARK_EXCERPT_SIDE_CHARS))}"]`;
    output += transcript.slice(cursor, offset);
    output += `${output === "" || /\s$/u.test(output) ? "" : " "}${mark}${/^\s/u.test(transcript.slice(offset)) ? "" : " "}`;
    cursor = offset;
  }
  return (output + transcript.slice(cursor)).trimEnd();
}
