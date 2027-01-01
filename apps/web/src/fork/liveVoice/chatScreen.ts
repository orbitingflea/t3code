import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { LiveVoiceScreen } from "@t3tools/shared/fork/liveVoiceScreen";

import {
  type MessagesTimelineRow,
  resolveTimelineIsAtEnd,
} from "../../components/chat/MessagesTimeline.logic";
import { isWindowInView } from "../../lib/documentActivity";
import { readThreadShell } from "../../state/entities";

interface Band {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

const MESSAGE_ROW_KINDS: ReadonlySet<string | undefined> = new Set([
  "message",
  "sent-message",
  "spoken-message",
] satisfies ReadonlyArray<MessagesTimelineRow["kind"]>);

/** The mounted chats, each with a way to ask which thread it shows now. */
const timelines = new Map<HTMLElement, () => string>();

export function registerChatTimeline(scrollNode: HTMLElement, threadKey: () => string): () => void {
  timelines.set(scrollNode, threadKey);
  return () => timelines.delete(scrollNode);
}

/** The part of a chat that is really displayed: above its composer and not behind a panel. */
function displayedBand(scrollNode: HTMLElement): Band | null {
  const doc = scrollNode.ownerDocument;
  if (doc.defaultView === null || !isWindowInView(doc.defaultView)) return null;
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
  return uncovered ? { top, bottom, left: rect.left, right: rect.right } : null;
}

const overlaps = (a: Band, b: Band) =>
  a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right;

const intersect = (a: Band, b: Band): Band => ({
  top: Math.max(a.top, b.top),
  bottom: Math.min(a.bottom, b.bottom),
  left: Math.max(a.left, b.left),
  right: Math.min(a.right, b.right),
});

/** The characters of one text node whose lines lie inside the band. */
function textInBand(
  node: Text,
  band: Band,
): { readonly text: string; readonly rect: DOMRect } | null {
  const range = node.ownerDocument.createRange();
  range.selectNodeContents(node);
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 || !overlaps(rect, band)) return null;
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
  const walk = (node: Node, band: Band) => {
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
      if (!overlaps(rect, band)) return;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    } else if (getComputedStyle(element).display !== "contents") {
      // Labels for screen readers are laid out in one pixel.
      return;
    }
    // A collapsed message and a code block cut off what does not fit in them.
    const inside =
      hasBox && getComputedStyle(element).overflow !== "visible" ? intersect(rect, band) : band;
    for (const child of (element.shadowRoot ?? element).childNodes) walk(child, inside);
  };
  for (const row of rows) walk(row, band);
  return text;
}

function readTimeline(scrollNode: HTMLElement, band: Band): LiveVoiceScreen {
  const rows = [...scrollNode.querySelectorAll<HTMLElement>("[data-timeline-row-id]")]
    .map((row) => ({ row, top: row.getBoundingClientRect().top }))
    .sort((a, b) => a.top - b.top)
    .map(({ row }) => row);
  if (rows.length === 0) return { shows: "nothing" };
  const messages = rows.filter((row) => MESSAGE_ROW_KINDS.has(row.dataset.timelineRowKind));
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
}): LiveVoiceScreen {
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
  return other && title
    ? { ...readTimeline(other.node, other.band), otherThread: title }
    : { shows: "nothing" };
}
