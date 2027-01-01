import type { LiveVoiceScreenView } from "@t3tools/contracts/fork/voiceTurnEndpoint";

import { escapeScreenTextForPrompt, headOf, tailOf } from "./liveVoiceSelections.ts";

const EXCERPT_CHARS = 60;
const MAX_TITLE_CHARS = 100;

/** What one look at the screen found. */
export interface LiveVoiceScreen {
  readonly shows: LiveVoiceScreenView["shows"];
  /** The message text inside the visible part of the chat. */
  readonly visibleText?: string | undefined;
  readonly otherThread?: string | undefined;
}

/** Keeps only the first and last words on screen, which are enough to find the place. */
export function excerptLiveVoiceScreen(screen: LiveVoiceScreen): Omit<LiveVoiceScreenView, "atMs"> {
  const { shows, otherThread } = screen;
  const text = screen.visibleText?.replace(/\s+/gu, " ").trim() ?? "";
  return {
    shows,
    ...(text === ""
      ? {}
      : text.length <= EXCERPT_CHARS * 2
        ? { from: text }
        : { from: headOf(text, EXCERPT_CHARS).trim(), to: tailOf(text, EXCERPT_CHARS).trim() }),
    ...(otherThread === undefined ? {} : { otherThread: headOf(otherThread, MAX_TITLE_CHARS) }),
  };
}

const NOTE =
  "What the chat showed during this speech. A weak hint: shown text may be unread, but a reply that no view has shown yet is unseen.";

const SHOWS = {
  latest: "latest messages",
  earlier: "scrolled up to earlier messages",
  nothing: "no chat messages on screen",
} as const;

export function formatLiveVoiceScreen(views: ReadonlyArray<LiveVoiceScreenView>): string | null {
  if (views.length === 0) return null;
  const quote = (text: string) => `"${escapeScreenTextForPrompt(text)}"`;
  const lines = views.map(({ atMs, shows, from, to, otherThread }) =>
    [
      `${(atMs / 1000).toFixed(1)} s: ${SHOWS[shows]}`,
      otherThread === undefined ? "" : ` of another thread, ${quote(otherThread)}`,
      from === undefined
        ? ""
        : to === undefined
          ? `: ${quote(from)}`
          : `: ${quote(from)} … ${quote(to)}`,
    ].join(""),
  );
  return `<screen_views note="${NOTE}">\n${lines.join("\n")}\n</screen_views>`;
}
