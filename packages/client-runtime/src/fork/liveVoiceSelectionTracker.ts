import type { LiveVoiceSelection } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import {
  limitLiveVoiceSelections,
  normalizeLiveVoiceSelectedText,
} from "@t3tools/shared/fork/liveVoiceSelections";

/** People often select something and only then start to talk about it. */
const SELECT_BEFORE_SPEAKING_MS = 4_000;
const MAX_KEPT = 50;

/** Reports a settled selection, or undefined once nothing is selected. */
export type RecordLiveVoiceSelection = (text: string | undefined, atMs: number) => void;

interface KeptSelection {
  readonly text: string;
  readonly at: number;
  clearedAt: number | null;
  /** The thread that already received the whole text. */
  sentTo: string | null;
}

/** Remembers what the user selects on screen until the speech it belongs to is sent. */
export class LiveVoiceSelectionTracker {
  private kept: KeptSelection[] = [];
  private lastUtteranceId: string | undefined;

  readonly record: RecordLiveVoiceSelection = (raw, at) => {
    const text = normalizeLiveVoiceSelectedText(raw);
    const current = this.current();
    if (text === current?.text) return;
    if (current) current.clearedAt = at;
    if (text === undefined) return;
    this.kept.push({ text, at, clearedAt: null, sentTo: null });
    if (this.kept.length > MAX_KEPT) this.kept.shift();
  };

  /** The selections that belong to one clip, whose own start and length are given. */
  take(clip: {
    readonly threadKey: string;
    readonly startedAt: number;
    readonly durationMs: number;
    readonly utteranceId?: string | undefined;
  }): ReadonlyArray<LiveVoiceSelection> {
    const { threadKey, startedAt, durationMs, utteranceId } = clip;
    const continues = utteranceId !== undefined && utteranceId === this.lastUtteranceId;
    this.lastUtteranceId = utteranceId;
    const selections = this.kept.flatMap((entry): LiveVoiceSelection[] => {
      if (entry.clearedAt !== null && entry.clearedAt < startedAt - SELECT_BEFORE_SPEAKING_MS)
        return [];
      const { text } = entry;
      if (entry.sentTo === threadKey)
        return continues || entry.clearedAt !== null ? [] : [{ atMs: 0, text, held: true }];
      entry.sentTo = threadKey;
      return [{ atMs: Math.round(Math.min(durationMs, entry.at - startedAt)), text }];
    });
    this.kept = this.kept.filter((entry) => entry.clearedAt === null);
    return limitLiveVoiceSelections(selections);
  }

  clear(): void {
    this.kept = [];
    this.lastUtteranceId = undefined;
  }

  private current(): KeptSelection | undefined {
    const last = this.kept.at(-1);
    return last?.clearedAt === null ? last : undefined;
  }
}
