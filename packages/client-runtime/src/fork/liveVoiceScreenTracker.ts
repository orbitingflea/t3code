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
    const during = this.kept.slice(Math.max(0, first), last + 1);
    // The screen is also read after the speech, which is where the next speech may start.
    this.kept = this.kept.slice(last);
    const held = during.filter(
      ({ at }, index) => index === 0 || (during[index + 1]?.at ?? Infinity) - at >= MIN_SHOWN_MS,
    );
    // While the chat follows a reply, only where that started and how far it got matter.
    const follows = (entry: KeptView | undefined, other: KeptView) =>
      entry?.view.shows === "latest" &&
      other.view.shows === "latest" &&
      entry.view.otherThread === other.view.otherThread;
    const views = held
      .filter(
        (entry, index) => !follows(held[index - 1], entry) || !follows(held[index + 1], entry),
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
