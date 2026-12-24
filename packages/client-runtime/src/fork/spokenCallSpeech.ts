import { DEFAULT_READ_ALOUD_SPEED } from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import {
  isSilentSpokenCallReply,
  SPOKEN_CALL_SILENT_REPLY,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { readAloudSpeech } from "@t3tools/shared/read-aloud";

export function isPotentialSilentSpokenCallPrefix(reply: string): boolean {
  const trimmed = reply.trimStart();
  if (trimmed.length === 0) return true;
  if (trimmed.length <= SPOKEN_CALL_SILENT_REPLY.length) {
    return SPOKEN_CALL_SILENT_REPLY.startsWith(trimmed);
  }
  return (
    trimmed.startsWith(SPOKEN_CALL_SILENT_REPLY) && trimmed.trim() === SPOKEN_CALL_SILENT_REPLY
  );
}

export interface SpokenCallAssistantItem {
  readonly id: string;
  readonly text: string;
  readonly completed: boolean;
  readonly turnKey?: string | undefined;
}

export interface SpokenCallSentence {
  readonly itemId: string;
  readonly text: string;
}

const SENTENCE_BREAK_RE = /(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*(?=\s+)|[。！？]["'”’）」』]*/gu;
const CLAUSE_BREAK_RE = /[,;:]["'”’)\]]*(?=\s+)|[，；：]["'”’）」』]*/gu;
const FIRST_CLAUSE_MIN_CHARS = 12;
const TRAILING_COMPLETE_RE =
  /(?:\n\s*\n\s*|[。！？]["'”’）」』]*\s*|(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*\s+)$/u;

/**
 * While streaming, holds back a trailing unclosed Markdown table block (lines containing `|`)
 * until a blank line or message completion arrives so partial table headers never emit as prose.
 */
function trimTrailingStreamingTable(markdown: string): string {
  const lines = markdown.split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end -= 1;
  let start = end;
  while (start > 0 && lines[start - 1]!.includes("|")) {
    start -= 1;
  }
  if (start === end) return markdown;
  // A blank line after the table means it is already closed and remark-gfm can parse it cleanly.
  if (end < lines.length && lines.slice(end).some((line) => line.trim() === "")) {
    return markdown;
  }
  return lines.slice(0, start).join("\n");
}

function splitLeadingClause(sentence: string): string[] {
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

function splitBlockSentences(blockText: string): string[] {
  const sentences: string[] = [];
  for (const rawLine of blockText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let cursor = 0;
    for (const match of line.matchAll(SENTENCE_BREAK_RE)) {
      const end = match.index + match[0].length;
      const part = line.slice(cursor, end).trim();
      if (part) sentences.push(part);
      cursor = end;
    }
    const tail = line.slice(cursor).trim();
    if (tail) sentences.push(tail);
  }
  return sentences;
}

export function sanitizeSpokenCallText(markdown: string): string {
  return readAloudSpeech(markdown, true, { skipTables: true }).text;
}

interface TrackedItemState {
  emittedCount: number;
  suppressed: boolean;
  finished: boolean;
  turnKey: string | undefined;
}

/**
 * Incrementally extracts speakable sentences from streaming assistant replies on one bound thread
 * on top of `readAloudSpeech`, holding back incomplete trailing sentences and `[SILENT]` replies.
 */
export class SpokenCallSentenceExtractor {
  private readonly items = new Map<string, TrackedItemState>();
  private readonly suppressedTurnKeys = new Set<string>();

  seedExisting(items: ReadonlyArray<SpokenCallAssistantItem>): void {
    for (const item of items) {
      this.items.set(item.id, {
        emittedCount: Number.MAX_SAFE_INTEGER,
        suppressed: true,
        finished: item.completed,
        turnKey: item.turnKey,
      });
    }
  }

  suppressActive(): void {
    for (const state of this.items.values()) {
      state.suppressed = true;
      if (state.turnKey) {
        this.suppressedTurnKeys.add(state.turnKey);
      }
    }
  }

  reset(): void {
    this.items.clear();
    this.suppressedTurnKeys.clear();
  }

  pushItems(items: ReadonlyArray<SpokenCallAssistantItem>): ReadonlyArray<SpokenCallSentence> {
    const emitted: SpokenCallSentence[] = [];
    // Older history prepended when the user scrolls back always appears before already-seen items.
    let highestKnownIndex = -1;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (this.items.has(items[index]!.id)) {
        highestKnownIndex = index;
        break;
      }
    }

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      let state = this.items.get(item.id);
      if (!state) {
        if (
          index < highestKnownIndex ||
          (item.turnKey !== undefined && this.suppressedTurnKeys.has(item.turnKey))
        ) {
          this.items.set(item.id, {
            emittedCount: Number.MAX_SAFE_INTEGER,
            suppressed: true,
            finished: item.completed,
            turnKey: item.turnKey,
          });
          continue;
        }
        state = {
          emittedCount: 0,
          suppressed: false,
          finished: false,
          turnKey: item.turnKey,
        };
        this.items.set(item.id, state);
      } else if (item.turnKey !== undefined && state.turnKey === undefined) {
        state.turnKey = item.turnKey;
      }
      if (state.suppressed || state.finished) {
        if (item.completed) state.finished = true;
        continue;
      }

      if (
        !item.completed &&
        state.emittedCount === 0 &&
        isPotentialSilentSpokenCallPrefix(item.text)
      ) {
        continue;
      }
      if (item.completed && state.emittedCount === 0 && isSilentSpokenCallReply(item.text)) {
        state.finished = true;
        continue;
      }

      const sourceText = item.completed ? item.text : trimTrailingStreamingTable(item.text);
      const speech = readAloudSpeech(sourceText, true, { skipTables: true });
      const sentences: string[] = [];
      for (const block of speech.blocks) {
        sentences.push(
          ...splitBlockSentences(speech.text.slice(block.spokenStart, block.spokenEnd)),
        );
      }
      if (sentences.length > 0) {
        const leading = splitLeadingClause(sentences[0]!);
        if (leading.length > 1) {
          sentences.splice(0, 1, ...leading);
        }
      }

      const lastBlock = speech.blocks.at(-1);
      const trimmedEnd = sourceText.trimEnd().length;
      const lastBlockClosed =
        item.completed ||
        !lastBlock ||
        sourceText.length < item.text.length ||
        lastBlock.sourceEnd < trimmedEnd ||
        TRAILING_COMPLETE_RE.test(sourceText);
      const readyCount = lastBlockClosed ? sentences.length : Math.max(0, sentences.length - 1);

      for (let i = state.emittedCount; i < readyCount; i += 1) {
        const text = sentences[i]!;
        if (!isSilentSpokenCallReply(text)) {
          emitted.push({ itemId: item.id, text });
        }
      }
      if (readyCount > state.emittedCount) {
        state.emittedCount = readyCount;
      }
      if (item.completed) {
        state.finished = true;
      }
    }
    return emitted;
  }
}

/**
 * Resolves speech settings for a spoken call without silently enabling paid cloud providers.
 * When Read Aloud is Off, falls back only to local on-device system voices.
 */
export function resolveSpokenCallSpeechSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly boundEnvironmentId: EnvironmentId;
}): ReadAloudSettings {
  const { settings, boundEnvironmentId } = input;
  const speed =
    Number.isFinite(settings.speed) && settings.speed >= 0.7 && settings.speed <= 1.5
      ? settings.speed
      : DEFAULT_READ_ALOUD_SPEED;

  if (settings.provider !== "off") {
    return {
      ...settings,
      speed,
      environmentId:
        settings.provider === "system" ? null : (settings.environmentId ?? boundEnvironmentId),
    };
  }

  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice: settings.environmentId === null ? settings.voice : "",
    speed,
  };
}
