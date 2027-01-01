import { NO_VOICE_DETECTED_TRANSCRIPT } from "@t3tools/shared/fork/voiceTranscription";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

interface SelectionTranscript {
  readonly transcript: string;
  readonly selectionOffsets: ReadonlyArray<number>;
}

const decodePhrases = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.Tuple([Schema.Finite, Schema.String]))),
);

/** Languages written without spaces join their phrases directly. */
const JOINS_WITHOUT_SPACE =
  /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef“”‘’—…]/u;

const needsSpace = (before: string, after: string) =>
  before !== "" &&
  after !== "" &&
  !JOINS_WITHOUT_SPACE.test(before.slice(-1)) &&
  !JOINS_WITHOUT_SPACE.test(after.slice(0, 1));

export const selectionFallsInside = (selectionTimesMs: ReadonlyArray<number>, durationMs: number) =>
  selectionTimesMs.some((atMs) => atMs > 0 && atMs < durationMs);

/** Places selections by their share of the recording, which needs no times from the model. */
export const placeByShare = (
  transcript: string,
  selectionTimesMs: ReadonlyArray<number>,
  durationMs: number,
): SelectionTranscript => {
  const length = transcript === NO_VOICE_DETECTED_TRANSCRIPT ? 0 : transcript.length;
  return {
    transcript,
    selectionOffsets: selectionTimesMs.map((atMs) =>
      Math.round(Math.min(1, Math.max(0, atMs / Math.max(1, durationMs))) * length),
    ),
  };
};

/**
 * Reads a transcript returned as phrases with start times and places each selection in the phrase
 * being spoken at its time. None when the reply does not have that form.
 */
export function readTimedTranscript(
  reply: string,
  selectionTimesMs: ReadonlyArray<number>,
  durationMs: number,
): Option.Option<SelectionTranscript> {
  if (reply.trim() === NO_VOICE_DETECTED_TRANSCRIPT) {
    return Option.some(placeByShare(NO_VOICE_DETECTED_TRANSCRIPT, selectionTimesMs, durationMs));
  }
  const phrases = decodePhrases(reply.slice(reply.indexOf("["), reply.lastIndexOf("]") + 1));
  if (Option.isNone(phrases)) return Option.none();
  let transcript = "";
  const starts: Array<{ readonly offset: number; readonly ms: number }> = [];
  for (const [seconds, raw] of phrases.value) {
    const text = raw.replace(/\r\n?/g, "\n");
    if (text.trim() === "") continue;
    if (needsSpace(transcript, text)) transcript += " ";
    const ms = Math.max(starts.at(-1)?.ms ?? 0, Math.min(durationMs, seconds * 1000));
    starts.push({ offset: transcript.length, ms });
    transcript += text;
  }
  const leading = transcript.length - transcript.trimStart().length;
  const trimmed = transcript.trim();
  if (trimmed === "") return Option.none();
  const selectionOffsets = selectionTimesMs.map((atMs) => {
    if (atMs <= 0) return 0;
    const index = starts.findLastIndex(({ ms }) => ms <= atMs);
    if (index === -1) return 0;
    const start = starts[index]!;
    const end = starts[index + 1] ?? { offset: transcript.length, ms: durationMs };
    const share = Math.min(1, (atMs - start.ms) / Math.max(100, end.ms - start.ms));
    const offset = Math.round(start.offset + share * (end.offset - start.offset)) - leading;
    return Math.max(0, Math.min(trimmed.length, offset));
  });
  return Option.some({ transcript: trimmed, selectionOffsets });
}
