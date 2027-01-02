import {
  LIVE_VOICE_MAX_SELECTIONS,
  type LiveVoiceSelection,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import {
  limitLiveVoiceSelections,
  normalizeLiveVoiceSelectedText,
} from "@t3tools/shared/fork/liveVoiceSelections";

/** People often select something and only then start to talk about it. */
const SELECT_BEFORE_SPEAKING_MS = 4_000;
const MAX_KEPT = 50;

/** Reports what is now selected in one place, such as a window or a terminal; empty for nothing. */
export type RecordLiveVoiceSelection = (source: object, text: string, atMs: number) => void;

export interface PreparedLiveVoiceSelections {
  readonly resolve: () => {
    readonly selections: ReadonlyArray<LiveVoiceSelection>;
    readonly markSent: () => void;
  };
}

interface KeptSelection {
  readonly source: object;
  readonly text: string;
  readonly at: number;
  readonly envGen: number;
  clearedAt: number | null;
  /** The threads that already received the whole text. */
  readonly sentTo: Set<string>;
}

/** Remembers what the user selects on screen until the speech it belongs to is sent. */
export class LiveVoiceSelectionTracker {
  private kept: KeptSelection[] = [];
  private lastUtteranceId: string | undefined;
  private envGen = 0;
  private environmentChangedAt = -Infinity;

  readonly record: RecordLiveVoiceSelection = (source, raw, at) => {
    const text = normalizeLiveVoiceSelectedText(raw);
    const current = this.kept.find((entry) => entry.source === source && entry.clearedAt === null);
    if (text === current?.text) return;
    if (current) current.clearedAt = at;
    if (text === undefined) return;
    this.kept.push({ source, text, at, envGen: this.envGen, clearedAt: null, sentTo: new Set() });
    if (this.kept.length > MAX_KEPT) this.kept.shift();
  };

  /**
   * Captures the selections that belong to one clip without marking them sent yet. Resolving at
   * dispatch time ensures a queued turn still carries full text if an earlier send fails.
   */
  prepare(clip: {
    readonly threadKey: string;
    readonly startedAt: number;
    readonly durationMs: number;
    readonly utteranceId?: string | undefined;
  }): PreparedLiveVoiceSelections {
    const { threadKey, startedAt, durationMs, utteranceId } = clip;
    const endedAt = startedAt + durationMs;
    const continues = utteranceId !== undefined && utteranceId === this.lastUtteranceId;
    this.lastUtteranceId = utteranceId;
    const candidates = this.kept.flatMap((entry) => {
      if (entry.at > endedAt) return [];
      if (entry.clearedAt !== null) {
        if (
          entry.envGen < this.envGen &&
          entry.clearedAt <= Math.max(startedAt, this.environmentChangedAt)
        ) {
          return [];
        }
        if (entry.clearedAt < startedAt - SELECT_BEFORE_SPEAKING_MS) return [];
      }
      return [
        {
          entry,
          atMs: Math.round(entry.at - startedAt),
          heldAtStart: entry.clearedAt === null || entry.clearedAt > startedAt,
        },
      ];
    });
    this.kept = this.kept.filter(
      (entry) => entry.clearedAt === null || entry.clearedAt > endedAt || entry.at > endedAt,
    );
    return {
      resolve: () => {
        const emitted = candidates.flatMap(({ entry, atMs, heldAtStart }) => {
          const { text } = entry;
          if (entry.sentTo.has(threadKey)) {
            return continues || !heldAtStart
              ? []
              : [
                  {
                    entry,
                    selection: { atMs: 0, text, held: true } satisfies LiveVoiceSelection,
                    fullCandidate: false,
                  },
                ];
          }
          return [
            {
              entry,
              selection: { atMs, text } satisfies LiveVoiceSelection,
              fullCandidate: true,
            },
          ];
        });
        const kept = emitted.slice(-LIVE_VOICE_MAX_SELECTIONS);
        const selections = limitLiveVoiceSelections(kept.map(({ selection }) => selection));
        return {
          selections,
          markSent: () => {
            for (let index = 0; index < kept.length; index += 1) {
              const item = kept[index]!;
              if (item.fullCandidate && selections[index]?.text === item.entry.text) {
                item.entry.sentTo.add(threadKey);
              }
            }
          },
        };
      },
    };
  }

  /** The selections that belong to one clip, marked sent immediately. */
  take(clip: {
    readonly threadKey: string;
    readonly startedAt: number;
    readonly durationMs: number;
    readonly utteranceId?: string | undefined;
  }): ReadonlyArray<LiveVoiceSelection> {
    const { selections, markSent } = this.prepare(clip).resolve();
    markSent();
    return selections;
  }

  /** From here on, an earlier selection only reaches the new environment if it is still selected. */
  changeEnvironment(at: number, resetSources?: () => void): void {
    this.envGen += 1;
    this.environmentChangedAt = at;
    resetSources?.();
    this.kept = this.kept.filter(
      (entry) => entry.envGen === this.envGen || entry.clearedAt === null,
    );
  }

  clear(): void {
    this.kept = [];
    this.envGen = 0;
    this.environmentChangedAt = -Infinity;
    this.lastUtteranceId = undefined;
  }
}
