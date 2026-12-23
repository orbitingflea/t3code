import {
  DEFAULT_READ_ALOUD_SPEED,
  GOOGLE_CHIRP_TTS_MODEL_ID,
  OPENAI_REALTIME_TTS_DEFAULT_MODEL,
  type EnvironmentId,
  type ReadAloudSettings,
} from "@t3tools/contracts";
import { readAloudSpeech } from "@t3tools/shared/read-aloud";

export const SPOKEN_CALL_SILENT_REPLY = "[SILENT]";

export function isSilentSpokenCallReply(reply: string): boolean {
  return reply.trim() === SPOKEN_CALL_SILENT_REPLY;
}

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
}

export interface SpokenCallSentence {
  readonly itemId: string;
  readonly text: string;
}

const SENTENCE_BREAK_RE = /(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*(?=\s+)|[。！？]["'”’）」』]*/gu;
const TRAILING_COMPLETE_RE =
  /(?:\n\s*\n\s*|[。！？]["'”’）」』]*\s*|(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*\s+)$/u;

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
}

/**
 * Incrementally extracts speakable sentences from streaming assistant replies on one bound thread
 * on top of `readAloudSpeech`, holding back incomplete trailing sentences and `[SILENT]` replies.
 */
export class SpokenCallSentenceExtractor {
  private readonly items = new Map<string, TrackedItemState>();

  seedExisting(items: ReadonlyArray<SpokenCallAssistantItem>): void {
    for (const item of items) {
      this.items.set(item.id, {
        emittedCount: Number.MAX_SAFE_INTEGER,
        suppressed: true,
        finished: item.completed,
      });
    }
  }

  suppressActive(): void {
    for (const state of this.items.values()) {
      state.suppressed = true;
    }
  }

  reset(): void {
    this.items.clear();
  }

  pushItems(items: ReadonlyArray<SpokenCallAssistantItem>): ReadonlyArray<SpokenCallSentence> {
    const emitted: SpokenCallSentence[] = [];
    for (const item of items) {
      let state = this.items.get(item.id);
      if (!state) {
        state = { emittedCount: 0, suppressed: false, finished: false };
        this.items.set(item.id, state);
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

      const speech = readAloudSpeech(item.text, true, { skipTables: true });
      const sentences: string[] = [];
      for (const block of speech.blocks) {
        sentences.push(
          ...splitBlockSentences(speech.text.slice(block.spokenStart, block.spokenEnd)),
        );
      }

      const lastBlock = speech.blocks.at(-1);
      const trimmedEnd = item.text.trimEnd().length;
      const lastBlockClosed =
        item.completed ||
        !lastBlock ||
        lastBlock.sourceEnd < trimmedEnd ||
        TRAILING_COMPLETE_RE.test(item.text);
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

export interface SpokenCallProviderAvailability {
  readonly openAiRealtimeAvailable?: boolean | undefined;
  readonly googleChirpAvailable?: boolean | undefined;
}

export function resolveSpokenCallSpeechSettings(input: {
  readonly settings: ReadAloudSettings;
  readonly boundEnvironmentId: EnvironmentId;
  readonly availability?: SpokenCallProviderAvailability | undefined;
}): ReadAloudSettings {
  const { settings, boundEnvironmentId, availability } = input;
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

  if (availability?.openAiRealtimeAvailable) {
    return {
      ...settings,
      provider: "openai-realtime",
      environmentId: boundEnvironmentId,
      model: OPENAI_REALTIME_TTS_DEFAULT_MODEL,
      voice: "",
      speed,
    };
  }

  if (availability?.googleChirpAvailable) {
    return {
      ...settings,
      provider: "google-chirp",
      environmentId: boundEnvironmentId,
      model: GOOGLE_CHIRP_TTS_MODEL_ID,
      voice: "",
      speed,
    };
  }

  return {
    ...settings,
    provider: "system",
    environmentId: null,
    model: "",
    voice: "",
    speed,
  };
}
