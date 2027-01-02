import {
  LIVE_VOICE_MAX_SCREEN_VIEWS,
  type LiveVoiceScreenView,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { excerptLiveVoiceScreen, type LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";

/** How often the screen is read while the user speaks. */
export const SCREEN_SAMPLE_MS = 1_000;
/** A view seen in only one sample was scrolled past. */
const MIN_SHOWN_MS = SCREEN_SAMPLE_MS * 1.5;
/** Speech is noticed a little after it starts, and only then is the screen read. */
const SPEECH_NOTICED_WITHIN_MS = SCREEN_SAMPLE_MS;
const MAX_KEPT = 200;

type View = Omit<LiveVoiceScreenView, "atMs">;
interface KeptView {
  readonly at: number;
  readonly view: View;
}

const sameView = (a: View, b: View) =>
  a.shows === b.shows && a.from === b.from && a.to === b.to && a.otherThread === b.otherThread;

/** Remembers what the chat showed until the speech it belongs to is sent. */
export class LiveVoiceScreenTracker {
  private kept: KeptView[] = [];

  record(screen: LiveVoiceScreen, at: number): void {
    const view = excerptLiveVoiceScreen(screen);
    const last = this.kept.at(-1);
    if (last && sameView(last.view, view)) return;
    this.kept.push({ at, view });
    if (this.kept.length > MAX_KEPT) this.kept.splice(1, 1);
  }

  /** The views of one clip, whose own start and length are given. */
  take(clip: {
    readonly startedAt: number;
    readonly durationMs: number;
  }): ReadonlyArray<LiveVoiceScreenView> {
    const { startedAt, durationMs } = clip;
    const endedAt = startedAt + durationMs;
    const last = this.kept.findLastIndex(({ at }) => at <= endedAt);
    if (last === -1) return [];
    const first = this.kept.findLastIndex(
      ({ at }) => at <= Math.min(endedAt, startedAt + SPEECH_NOTICED_WITHIN_MS),
    );
    const start = Math.max(0, first);
    const tail = this.kept.slice(start);
    const duringCount = last - start + 1;
    // The screen is also read after the speech, which is where the next speech may start.
    this.kept = this.kept.slice(last);
    // While the chat follows a reply, only where that started and how far it got matter.
    const follows = (entry: KeptView | undefined, other: KeptView | undefined) =>
      entry !== undefined &&
      other !== undefined &&
      entry.view.shows === "latest" &&
      other.view.shows === "latest" &&
      entry.view.otherThread === other.view.otherThread;
    const held: KeptView[] = [];
    for (let index = 0; index < duringCount;) {
      let end = index + 1;
      while (end < duringCount && follows(tail[index], tail[end])) end += 1;
      let next = end;
      while (next < tail.length && follows(tail[index], tail[next])) next += 1;
      const shownUntil = tail[next]?.at ?? Infinity;
      const longEnough = shownUntil - tail[index]!.at >= MIN_SHOWN_MS;
      if (index === 0 || longEnough) {
        held.push(tail[index]!);
        if (longEnough && end - 1 > index) held.push(tail[end - 1]!);
      }
      index = end;
    }
    const views = held
      .filter(
        (entry, index) => !follows(held[index - 1], entry) || !follows(entry, held[index + 1]),
      )
      .map(({ at, view }, index) => ({
        atMs: index === 0 ? 0 : Math.round(Math.max(0, Math.min(durationMs, at - startedAt))),
        ...view,
      }));
    return views.length <= LIVE_VOICE_MAX_SCREEN_VIEWS
      ? views
      : [views[0]!, ...views.slice(1 - LIVE_VOICE_MAX_SCREEN_VIEWS)];
  }

  clear(): void {
    this.kept = [];
  }
}
