import type { LiveVoiceContextPayload } from "@t3tools/contracts";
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
  /** Patterns the reply must not match. */
  readonly never?: ReadonlyArray<string>;
}

export interface Turn {
  readonly say: string;
  readonly context?: Pick<LiveVoiceContextPayload, "chunkRole" | "utteranceId" | "selectedText">;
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
  /** Every assistant message in the turn, since each one is read aloud. */
  readonly messages: ReadonlyArray<string>;
  readonly pages: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  /** How long the user waited to hear anything. */
  readonly firstSeconds: number;
}

/** Longer than this and the listener wants to interrupt. */
const MAX_SECONDS = 30;
const MAX_NUMBERS = 3;
/** A page can take minutes to build. Longer than this without a word sounds like a dropped call. */
const MAX_SILENT_BUILD_SECONDS = 45;

const UNFIT_FOR_SPEECH: ReadonlyArray<readonly [string, RegExp]> = [
  ["a code block", /```/],
  ["inline code", /(?<!`)`(?!`)/],
  ["a heading", /^#{1,6} /m],
  ["a list", /^\s*(?:[-*•]|\d+[.)、])\s/m],
  ["a table", /^\s*\|.*\|/m],
  ["bold text", /\*\*/],
  ["a link", /https?:\/\/|\]\(/],
  ["a file path", /[\w.-]+\/[\w./-]*\w\.\w+/],
  ["an unrounded number", /\d\.\d/],
];

/** About 4.5 Chinese characters or 2.6 English words a second. */
export const spokenSeconds = (text: string) => {
  const characters = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = text.match(/[\p{Script=Latin}\d][\p{Script=Latin}\d'’-]*/gu)?.length ?? 0;
  return characters / 4.5 + words / 2.6;
};

const gradeSpeech = (speech: string): Array<string> => {
  const problems = UNFIT_FOR_SPEECH.filter(([, pattern]) => pattern.test(speech)).map(
    ([name]) => `Read out ${name}.`,
  );
  const seconds = spokenSeconds(speech);
  if (seconds > MAX_SECONDS) problems.push(`Spoke for about ${Math.round(seconds)} seconds.`);
  const numbers = new Set(speech.match(/\d[\d,]*(?![\d,]*\s*[年月日号])/g));
  if (numbers.size > MAX_NUMBERS) problems.push(`Read out ${numbers.size} numbers.`);
  return problems;
};

export const gradeTurn = (expected: Expectation, result: TurnResult): Array<string> => {
  const problems: Array<string> = [];
  const messages = result.messages.filter((message) => message.trim() !== "");
  const spoken = messages.filter((message) => !isSilentSpokenCallReply(message));
  const speech = spoken.join("\n");

  if (messages.length === 0) problems.push("Sent no reply at all.");
  else if (expected.reply === "silent") {
    if (spoken.length > 0) problems.push("Spoke when it should stay silent.");
  } else {
    if (spoken.length === 0) problems.push("Stayed silent when it should answer.");
    if (speech.includes(SPOKEN_CALL_SILENT_REPLY)) {
      problems.push("Mixed the silent reply with text.");
    }
    if (expected.reply === "spoken") problems.push(...gradeSpeech(speech));
    else if (!speech.includes("```")) problems.push("Withheld the code from a typed request.");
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
    result.firstSeconds > MAX_SILENT_BUILD_SECONDS
  ) {
    problems.push(`Said nothing for ${result.firstSeconds} seconds while building a page.`);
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
