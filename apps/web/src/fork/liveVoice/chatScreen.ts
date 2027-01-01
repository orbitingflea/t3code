import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";

import { resolveTimelineIsAtEnd } from "../../components/chat/MessagesTimeline.logic";
import { readThreadShell } from "../../state/entities";

interface Band {
  readonly top: number;
  readonly bottom: number;
}

/** The mounted chats, each with a way to ask which thread it shows now. */
const timelines = new Map<HTMLElement, () => string>();

export function registerChatTimeline(scrollNode: HTMLElement, threadKey: () => string): () => void {
  timelines.set(scrollNode, threadKey);
  return () => timelines.delete(scrollNode);
}

/** The part of a chat that is really displayed: above its composer and not behind a panel. */
function displayedBand(scrollNode: HTMLElement): Band | null {
  const doc = scrollNode.ownerDocument;
  if (doc.visibilityState !== "visible") return null;
  const rect = scrollNode.getBoundingClientRect();
  const composer = scrollNode
    .closest("[data-chat-column]")
    ?.querySelector('[data-chat-composer-stack="true"]')
    ?.getBoundingClientRect();
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, doc.documentElement.clientHeight, composer?.top ?? Infinity);
  if (rect.width <= 1 || bottom - top <= 1) return null;
  const uncovered = [0.2, 0.5, 0.8].some((part) =>
    scrollNode.contains(
      doc.elementFromPoint(rect.left + rect.width / 2, top + (bottom - top) * part),
    ),
  );
  return uncovered ? { top, bottom } : null;
}

/** The characters of one text node whose lines lie inside the band. */
function textInBand(
  node: Text,
  band: Band,
): { readonly text: string; readonly rect: DOMRect } | null {
  const range = node.ownerDocument.createRange();
  range.selectNodeContents(node);
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 || rect.bottom <= band.top || rect.top >= band.bottom) return null;
  const text = node.data;
  if (rect.top >= band.top && rect.bottom <= band.bottom) return { text, rect };
  /** The first character, from `from` on, whose middle is at or below `y`. */
  const firstBelow = (y: number, from: number) => {
    let low = from;
    let high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      let end = middle + 1;
      // A collapsed space has no box, so look at the next character that has one.
      while (end < high && text[end - 1]!.trim() === "") end++;
      range.setStart(node, end - 1);
      range.setEnd(node, end);
      const box = range.getBoundingClientRect();
      if ((box.top + box.bottom) / 2 >= y) high = middle;
      else low = end;
    }
    return low;
  };
  const start = firstBelow(band.top, 0);
  return { text: text.slice(start, firstBelow(band.bottom, start)), rect };
}

function visibleText(rows: Iterable<Element>, band: Band): string {
  let text = "";
  let last: DOMRect | null = null;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const piece = textInBand(node as Text, band);
      if (!piece) return;
      const apart =
        last !== null &&
        (piece.rect.top >= last.bottom ||
          piece.rect.bottom <= last.top ||
          piece.rect.left - last.right > 2);
      text += apart ? ` ${piece.text}` : piece.text;
      last = piece.rect;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    const rect = element.getBoundingClientRect();
    const hasBox = rect.width > 1 && rect.height > 1;
    if (hasBox) {
      if (rect.bottom <= band.top || rect.top >= band.bottom) return;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    } else if (getComputedStyle(element).display !== "contents") {
      // Labels for screen readers are laid out in one pixel.
      return;
    }
    for (const child of (element.shadowRoot ?? element).childNodes) walk(child);
  };
  for (const row of rows) walk(row);
  return text;
}

function readTimeline(scrollNode: HTMLElement, band: Band): LiveVoiceScreen | null {
  const rows = [...scrollNode.querySelectorAll<HTMLElement>("[data-timeline-row-id]")]
    .map((row) => ({ row, top: row.getBoundingClientRect().top }))
    .sort((a, b) => a.top - b.top)
    .map(({ row }) => row);
  if (rows.length === 0) return null;
  const messages = rows.filter((row) => row.dataset.timelineRowKind === "message");
  const atEnd = resolveTimelineIsAtEnd({
    contentLength: scrollNode.scrollHeight,
    scroll: scrollNode.scrollTop,
    scrollLength: scrollNode.clientHeight,
  });
  return {
    shows: atEnd === false ? "earlier" : "latest",
    visibleText: visibleText(messages, band).trim() || visibleText(rows, band),
  };
}

/** What the chat shows now, preferring the thread that the user speaks to. */
export function readChatScreen(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): LiveVoiceScreen | null {
  let other: {
    readonly node: HTMLElement;
    readonly band: Band;
    readonly ref: ScopedThreadRef;
  } | null = null;
  for (const [node, threadKey] of timelines) {
    const ref = parseScopedThreadKey(threadKey());
    // Another machine's chats are not this agent's business.
    if (!ref || ref.environmentId !== target.environmentId) continue;
    const band = displayedBand(node);
    if (!band) continue;
    if (ref.threadId === target.threadId) return readTimeline(node, band);
    other ??= { node, band, ref };
  }
  const title = other && readThreadShell(other.ref)?.title;
  const screen = other && title && readTimeline(other.node, other.band);
  return screen ? { ...screen, otherThread: title! } : { shows: "nothing" };
}
