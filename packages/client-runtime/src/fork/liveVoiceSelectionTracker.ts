import type { LiveVoiceSelection } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import {
  limitLiveVoiceSelections,
  normalizeLiveVoiceSelectedText,
} from "@t3tools/shared/fork/liveVoiceSelections";

/** People often select something and only then start to talk about it. */
const SELECT_BEFORE_SPEAKING_MS = 4_000;
const MAX_KEPT = 50;

/** Reports what is now selected in one place, such as a window or a terminal; empty for nothing. */
export type RecordLiveVoiceSelection = (source: object, text: string, atMs: number) => void;

interface KeptSelection {
  readonly source: object;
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
  private environmentChangedAt = -Infinity;

  readonly record: RecordLiveVoiceSelection = (source, raw, at) => {
    const text = normalizeLiveVoiceSelectedText(raw);
    const current = this.kept.find((entry) => entry.source === source && entry.clearedAt === null);
    if (text === current?.text) return;
    if (current) current.clearedAt = at;
    if (text === undefined) return;
    this.kept.push({ source, text, at, clearedAt: null, sentTo: null });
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
      const keptBefore = entry.at < this.environmentChangedAt ? 0 : SELECT_BEFORE_SPEAKING_MS;
      if (entry.clearedAt !== null && entry.clearedAt < startedAt - keptBefore) return [];
      const { text } = entry;
      if (entry.sentTo === threadKey) {
        const heldAtStart = entry.clearedAt === null || entry.clearedAt > startedAt;
        return continues || !heldAtStart ? [] : [{ atMs: 0, text, held: true }];
      }
      entry.sentTo = threadKey;
      return [{ atMs: Math.round(Math.min(durationMs, entry.at - startedAt)), text }];
    });
    this.kept = this.kept.filter((entry) => entry.clearedAt === null);
    return limitLiveVoiceSelections(selections);
  }

  /** A message did not reach its thread, so the next one carries the whole texts again. */
  forgetSent(): void {
    for (const entry of this.kept) entry.sentTo = null;
  }

  /** From here on, an earlier selection only reaches the new environment if it is still selected. */
  changeEnvironment(at: number): void {
    this.environmentChangedAt = at;
  }

  clear(): void {
    this.kept = [];
    this.environmentChangedAt = -Infinity;
    this.lastUtteranceId = undefined;
  }
}
