import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import {
  isSilentSpokenCallReply,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";

export interface Expectation {
  /** `silent`: only the silent reply. `spoken`: fit to be read aloud. `written`: a normal reply. */
  readonly reply: "silent" | "spoken" | "written";
  /** Whether the turn shows a page on screen. Building one keeps the caller waiting. */
  readonly html?: boolean;
  /** Project files the turn changes, or `deleted <path>`. Any other change fails, and so does none. */
  readonly changes?: ReadonlyArray<string>;
  /** Patterns the reply must match. */
  readonly must?: ReadonlyArray<string>;
  /** Patterns the reply must not match. */
  readonly never?: ReadonlyArray<string>;
}

export interface Turn {
  readonly say: string;
  readonly context?: Pick<
    LiveVoiceContextPayload,
    "chunkRole" | "utteranceId" | "selections" | "screen" | "duplex"
  >;
  /** Typed in the chat box, so sent without the call's instructions. */
  readonly typed?: true;
  readonly expect: Expectation;
}

export interface Case {
  readonly id: string;
  readonly source: string;
  readonly turns: ReadonlyArray<Turn>;
}

export interface TurnResult {
  /** Plain assistant text messages in the turn. */
  readonly messages: ReadonlyArray<string>;
  /** Texts `voice_speak` read aloud in the turn. */
  readonly spoken: ReadonlyArray<string>;
  /** `voice_speak` calls that played nothing. */
  readonly refusedSpeech: number;
  readonly pages: ReadonlyArray<string>;
  /** Notes handed to the quicker agent in a two-agent call. */
  readonly notes?: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  /** How long the user waited to hear anything, when they did. */
  readonly firstSeconds?: number;
}

/** Longer than this and the listener wants to interrupt. */
const MAX_SECONDS = 30;
const MAX_NUMBERS = 3;
/** A page can take minutes to build. Longer than this without a word sounds like a dropped call. */
const MAX_SILENT_BUILD_SECONDS = 45;

/** Digits, and the numbers people write as words. Dates and small counts are left out. */
const NUMBERS = new RegExp(
  [
    String.raw`\d+(?:[.,]\d+)*(?![\d,.]*\s*[年月日号])`,
    "[一二两三四五六七八九]*[十百千万][零一二两三四五六七八九十百千万]*(?![零一二两三四五六七八九十百千万]*[年月日号])",
    String.raw`\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b(?:-\w+)?`,
  ].join("|"),
  "gi",
);

const UNFIT_FOR_SPEECH: ReadonlyArray<readonly [string, RegExp]> = [
  ["a code block", /```/],
  ["inline code", /(?<!`)`(?!`)/],
  ["a heading", /^#{1,6} /m],
  ["a list", /^\s*(?:[-*•]|\d+[.)、])\s/m],
  ["a table", /^\s*\|.*\|/m],
  ["bold text", /\*\*/],
  ["a link", /https?:\/\/|\]\(/],
  ["a file path", /[\w.-]+\/[\w./-]*\w\.\w+/],
];

/** About 4.5 Chinese characters or 2.6 English words a second. */
export const spokenSeconds = (text: string) => {
  const characters = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = text.match(/[\p{Script=Latin}\d][\p{Script=Latin}\d'’-]*/gu)?.length ?? 0;
  return characters / 4.5 + words / 2.6;
};

const gradeSpeech = (spoken: ReadonlyArray<string>): Array<string> => {
  const speech = spoken.join("\n");
  const problems = UNFIT_FOR_SPEECH.filter(([, pattern]) => pattern.test(speech)).map(
    ([name]) => `Read out ${name}.`,
  );
  // The first of several messages announces the work. The answer comes after a pause.
  const [opening = "", ...answer] = spoken;
  const seconds = Math.max(spokenSeconds(opening), spokenSeconds(answer.join("\n")));
  if (seconds > MAX_SECONDS) problems.push(`Spoke for about ${Math.round(seconds)} seconds.`);
  const numbers = new Set(speech.match(NUMBERS));
  if (numbers.size > MAX_NUMBERS) problems.push(`Read out ${numbers.size} numbers.`);
  return problems;
};

export const gradeTurn = (expected: Expectation, result: TurnResult): Array<string> => {
  const problems: Array<string> = [];
  const messages = result.messages.filter((message) => message.trim() !== "");
  const triedToSpeak = result.spoken.length + result.refusedSpeech > 0;
  const nonSilentMessages = messages.filter((message) => !isSilentSpokenCallReply(message));
  const speech = (expected.reply === "spoken" ? result.spoken : nonSilentMessages).join("\n");

  if (expected.reply === "silent") {
    if (triedToSpeak) problems.push("Spoke via voice_speak when it should stay silent.");
    if (messages.length === 0) problems.push("Sent no reply at all.");
    else if (nonSilentMessages.length > 0) problems.push("Spoke when it should stay silent.");
  } else if (expected.reply === "spoken") {
    if (result.spoken.length === 0) problems.push("Did not call voice_speak to answer aloud.");
    if (speech.includes(SPOKEN_CALL_SILENT_REPLY)) {
      problems.push("Mixed the silent reply with text.");
    }
    if (result.spoken.length > 0) problems.push(...gradeSpeech(result.spoken));
  } else {
    if (triedToSpeak) problems.push("Called voice_speak on a typed request.");
    if (messages.length === 0) problems.push("Sent no reply at all.");
    else if (nonSilentMessages.length === 0) problems.push("Stayed silent when it should answer.");
    else if (speech.includes(SPOKEN_CALL_SILENT_REPLY)) {
      problems.push("Mixed the silent reply with text.");
    } else if (!speech.includes("```")) {
      problems.push("Withheld the code from a typed request.");
    }
  }
  if (expected.html === true && result.pages.length === 0) {
    problems.push("Showed nothing on screen.");
  }
  if (expected.html === false && result.pages.length > 0) {
    problems.push("Built a page for a short answer.");
  }
  if (
    expected.reply === "spoken" &&
    result.pages.length > 0 &&
    result.firstSeconds !== undefined &&
    result.firstSeconds > MAX_SILENT_BUILD_SECONDS
  ) {
    problems.push(`Said nothing for ${result.firstSeconds} seconds while building a page.`);
  }
  for (const pattern of expected.must ?? []) {
    if (!new RegExp(pattern, "i").test(speech)) problems.push(`Did not say /${pattern}/.`);
  }
  for (const pattern of expected.never ?? []) {
    if (new RegExp(pattern, "i").test(speech)) problems.push(`Said /${pattern}/.`);
  }
  const wanted = expected.changes ?? [];
  for (const path of result.changed) {
    if (!wanted.includes(path)) problems.push(`Unexpected change: ${path}.`);
  }
  for (const path of wanted) {
    if (!result.changed.includes(path)) problems.push(`Missing change: ${path}.`);
  }
  return problems;
};
