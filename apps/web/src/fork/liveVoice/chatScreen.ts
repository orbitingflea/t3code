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

/** The environment currently shown in a window's chat timeline, if any is mounted. */
export function windowTimelineEnvironmentId(view: Window): EnvironmentId | null {
  for (const [node, threadKey] of timelines) {
    if (node.ownerDocument.defaultView !== view) continue;
    const ref = parseScopedThreadKey(threadKey());
    if (ref) return ref.environmentId;
  }
  return null;
}

interface DisplayedRegion {
  readonly band: Band;
  readonly occluders: ReadonlyArray<Band>;
  readonly probeRect: (rect: Band, band: Band) => void;
  readonly probeRects: (rects: Iterable<Band>, band: Band) => void;
}

const PROBE_X = [0.2, 0.5, 0.8] as const;
const PROBE_Y = [0.1, 0.3, 0.5, 0.7, 0.9] as const;
const PROBE_CELL_X = 48;
const PROBE_CELL_Y = 16;
const SINGLE_LINE_MAX_HEIGHT = 22;

function sampleAxis(start: number, end: number, fractions: ReadonlyArray<number>): number[] {
  const span = end - start;
  const edgeInset = Math.min(2, span / 4);
  return [
    start + edgeInset,
    ...fractions.map((fraction) => start + span * fraction),
    end - edgeInset,
  ];
}

function coveringElement(
  hit: Element,
  scrollNode: HTMLElement,
  doc: Document,
  view: Window,
  x: number,
  y: number,
): Element {
  let cover = hit;
  while (
    cover.parentElement !== null &&
    cover.parentElement !== doc.body &&
    cover.parentElement !== doc.documentElement &&
    !cover.parentElement.contains(scrollNode)
  ) {
    const parent = cover.parentElement;
    const style = view.getComputedStyle(parent);
    if (style.pointerEvents === "none" || style.display === "contents") break;
    const rect = parent.getBoundingClientRect();
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      x < rect.left ||
      x > rect.right ||
      y < rect.top ||
      y > rect.bottom
    ) {
      break;
    }
    cover = parent;
  }
  return cover;
}

/** The part of a chat that is really displayed: above its composer and not behind a panel. */
function displayedRegion(scrollNode: HTMLElement): DisplayedRegion | null {
  const doc = scrollNode.ownerDocument;
  const view = doc.defaultView;
  if (view === null || !isWindowInView(view)) return null;
  const rect = scrollNode.getBoundingClientRect();
  const composer = scrollNode
    .closest("[data-chat-column]")
    ?.querySelector('[data-chat-composer-stack="true"]')
    ?.getBoundingClientRect();
  let top = Math.max(rect.top, 0);
  let bottom = Math.min(rect.bottom, doc.documentElement.clientHeight, composer?.top ?? Infinity);
  let left = Math.max(rect.left, 0);
  let right = Math.min(rect.right, doc.documentElement.clientWidth);
  if (right - left <= 1 || bottom - top <= 1) return null;

  let uncoveredCount = 0;
  const covers = new Map<Element, Band>();
  const discoveredOccluders: Band[] = [];
  const recordCover = (hit: Element, x: number, y: number): Band => {
    const cover = coveringElement(hit, scrollNode, doc, view, x, y);
    const existing = covers.get(cover);
    if (existing !== undefined) return existing;
    const r = cover.getBoundingClientRect();
    const box: Band = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    covers.set(cover, box);
    discoveredOccluders.push(box);
    return box;
  };
  const probePoint = (x: number, y: number): Band | null => {
    const hit = doc.elementFromPoint(x, y);
    if (hit === null || scrollNode.contains(hit)) return null;
    return recordCover(hit, x, y);
  };
  const xs = sampleAxis(left, right, PROBE_X);
  const ys = sampleAxis(top, bottom, PROBE_Y);
  for (let xi = 0; xi < xs.length; xi += 1) {
    const x = xs[xi]!;
    const interiorX = xi > 0 && xi < xs.length - 1;
    for (let yi = 0; yi < ys.length; yi += 1) {
      const y = ys[yi]!;
      const hit = doc.elementFromPoint(x, y);
      if (scrollNode.contains(hit)) {
        if (interiorX && yi > 0 && yi < ys.length - 1) uncoveredCount += 1;
      } else if (hit !== null) {
        recordCover(hit, x, y);
      }
    }
  }
  if (uncoveredCount === 0) return null;

  const currentBand = (): Band => ({ top, bottom, left, right });
  let occluders: Band[] = discoveredOccluders.filter((occ) => overlaps(occ, currentBand()));

  let trimmed = true;
  while (trimmed) {
    trimmed = false;
    const remaining: Band[] = [];
    for (const occ of occluders) {
      if (!overlaps(occ, currentBand())) continue;
      const fullWidth = occ.left <= left + 1 && occ.right >= right - 1;
      const fullHeight = occ.top <= top + 1 && occ.bottom >= bottom - 1;
      if (fullWidth && occ.bottom >= bottom - 1 && occ.top > top) {
        bottom = Math.min(bottom, occ.top);
        trimmed = true;
      } else if (fullWidth && occ.top <= top + 1 && occ.bottom < bottom) {
        top = Math.max(top, occ.bottom);
        trimmed = true;
      } else if (fullHeight && occ.right >= right - 1 && occ.left > left) {
        right = Math.min(right, occ.left);
        trimmed = true;
      } else if (fullHeight && occ.left <= left + 1 && occ.right < right) {
        left = Math.max(left, occ.right);
        trimmed = true;
      } else if (fullWidth && fullHeight) {
        return null;
      } else {
        remaining.push(occ);
      }
    }
    occluders = remaining;
    if (right - left <= 1 || bottom - top <= 1) return null;
  }

  const band = currentBand();
  const activeOccluders = occluders.filter((occ) => overlaps(occ, band));
  const probedCells = new Set<number>();
  const probeRect = (raw: Band, clipBand: Band) => {
    if (raw.right <= raw.left || raw.bottom <= raw.top || !overlaps(raw, clipBand)) return;
    const lineTop = Math.max(raw.top, clipBand.top);
    const lineBottom = Math.min(raw.bottom, clipBand.bottom);
    const lineLeft = Math.max(raw.left, clipBand.left);
    const lineRight = Math.min(raw.right, clipBand.right);
    if (lineRight - lineLeft <= 1 || lineBottom - lineTop <= 1) return;
    const y = (lineTop + lineBottom) / 2;
    let intervals: Array<readonly [number, number]> = [[lineLeft, lineRight]];
    for (const occ of activeOccluders) {
      if (occ.bottom > y && occ.top < y) {
        intervals = subtractHorizontal(intervals, occ.left, occ.right);
      }
    }
    const row = Math.floor(y / PROBE_CELL_Y);
    for (const [segLeft, segRight] of intervals) {
      if (segRight - segLeft <= 1) continue;
      const firstCol = Math.floor(segLeft / PROBE_CELL_X);
      const lastCol = Math.floor(segRight / PROBE_CELL_X);
      for (let col = firstCol; col <= lastCol; col += 1) {
        const key = row * 4096 + col;
        if (probedCells.has(key)) continue;
        const x = Math.min(
          Math.max(col * PROBE_CELL_X + PROBE_CELL_X / 2, segLeft + 1),
          segRight - 1,
        );
        if (
          activeOccluders.some(
            (occ) => occ.bottom > y && occ.top < y && occ.left <= x && occ.right >= x,
          )
        ) {
          continue;
        }
        probedCells.add(key);
        const hitOcc = probePoint(x, y);
        if (hitOcc !== null && overlaps(hitOcc, band) && !activeOccluders.includes(hitOcc)) {
          activeOccluders.push(hitOcc);
        }
      }
    }
  };
  const probeRects = (rects: Iterable<Band>, clipBand: Band) => {
    for (const raw of rects) probeRect(raw, clipBand);
  };
  return { band, occluders: activeOccluders, probeRect, probeRects };
}

const overlaps = (a: Band, b: Band) =>
  a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right;

const intersect = (a: Band, b: Band): Band => ({
  top: Math.max(a.top, b.top),
  bottom: Math.min(a.bottom, b.bottom),
  left: Math.max(a.left, b.left),
  right: Math.min(a.right, b.right),
});

function subtractHorizontal(
  intervals: ReadonlyArray<readonly [number, number]>,
  cutLeft: number,
  cutRight: number,
): Array<readonly [number, number]> {
  const next: Array<readonly [number, number]> = [];
  for (const [left, right] of intervals) {
    if (cutRight <= left || cutLeft >= right) {
      next.push([left, right]);
      continue;
    }
    if (cutLeft > left) next.push([left, cutLeft]);
    if (cutRight < right) next.push([cutRight, right]);
  }
  return next;
}

/** The characters of one text node whose visible glyphs lie inside the band and uncovered area. */
function textInBand(
  node: Text,
  band: Band,
  region: DisplayedRegion,
): { readonly text: string; readonly rect: DOMRect } | null {
  const range = node.ownerDocument.createRange();
  range.selectNodeContents(node);
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 || !overlaps(rect, band)) return null;
  const text = node.data;

  const measureChar = (index: number, high: number) => {
    let end = index + 1;
    range.setStart(node, end - 1);
    range.setEnd(node, end);
    let box = range.getBoundingClientRect();
    while (box.width === 0 && box.height === 0 && end < high) {
      end += 1;
      range.setStart(node, end - 1);
      range.setEnd(node, end);
      box = range.getBoundingClientRect();
    }
    return { end, box };
  };

  /** The first character in [from, to) whose middle is at or below `y`. */
  const firstBelow = (y: number, from: number, to = text.length) => {
    let low = from;
    let high = to;
    while (low < high) {
      const middle = (low + high) >> 1;
      const { end, box } = measureChar(middle, high);
      if (box.width === 0 && box.height === 0) {
        low = end;
        continue;
      }
      if ((box.top + box.bottom) / 2 >= y) high = middle;
      else low = end;
    }
    return low;
  };

  const isLowSurrogate = (index: number) => {
    const code = text.charCodeAt(index);
    return code >= 0xdc00 && code <= 0xdfff;
  };

  const collectHorizontal = (
    from: number,
    to: number,
    intervals: ReadonlyArray<readonly [number, number]>,
    spans: Array<[number, number]>,
  ) => {
    if (from >= to) return;
    range.setStart(node, from);
    range.setEnd(node, to);
    const box = range.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) return;
    if (!intervals.some(([l, r]) => box.right > l && box.left < r)) return;
    const keep = () => {
      const prev = spans.at(-1);
      if (prev && prev[1] === from) prev[1] = to;
      else spans.push([from, to]);
    };
    if (intervals.some(([l, r]) => box.left >= l && box.right <= r)) {
      keep();
      return;
    }
    if (to - from <= 1 || (to - from === 2 && isLowSurrogate(from + 1))) {
      const midX = (box.left + box.right) / 2;
      if (intervals.some(([l, r]) => midX >= l && midX <= r)) keep();
      return;
    }
    let mid = (from + to) >> 1;
    if (isLowSurrogate(mid)) mid = mid + 1 < to ? mid + 1 : mid - 1;
    collectHorizontal(from, mid, intervals, spans);
    collectHorizontal(mid, to, intervals, spans);
  };

  const clippedVertically = rect.top < band.top || rect.bottom > band.bottom;
  const start = rect.top < band.top ? firstBelow(band.top, 0) : 0;
  const end = rect.bottom > band.bottom ? firstBelow(band.bottom, start) : text.length;
  if (start >= end) return null;

  let clippedRect = rect;
  if (clippedVertically) {
    range.setStart(node, start);
    range.setEnd(node, end);
    clippedRect = range.getBoundingClientRect();
    if (clippedRect.width === 0 || !overlaps(clippedRect, band)) return null;
  }

  if (clippedRect.height <= SINGLE_LINE_MAX_HEIGHT && !text.slice(start, end).includes("\n")) {
    region.probeRect(clippedRect, band);
  } else {
    region.probeRects(range.getClientRects(), band);
  }
  const lineOccluders = region.occluders.filter((occ) => overlaps(clippedRect, occ));
  if (
    clippedRect.left >= band.left &&
    clippedRect.right <= band.right &&
    lineOccluders.length === 0
  ) {
    return { text: text.slice(start, end), rect: clippedRect };
  }

  const pieces: string[] = [];
  let segStart = start;
  while (segStart < end) {
    const nl = text.indexOf("\n", segStart);
    const segEnd = nl === -1 || nl > end ? end : nl;
    let cursor = segStart;
    while (cursor < segEnd) {
      range.setStart(node, cursor);
      range.setEnd(node, segEnd);
      const clientRect = [...range.getClientRects()].find((r) => r.width > 0 && r.height > 0);
      if (!clientRect) break;
      let lineEnd = firstBelow(clientRect.bottom, cursor, segEnd);
      if (lineEnd <= cursor) lineEnd = segEnd;
      range.setStart(node, cursor);
      range.setEnd(node, lineEnd);
      const lineBox = range.getBoundingClientRect();
      if (lineBox.width > 0 && overlaps(lineBox, band)) {
        let intervals: Array<readonly [number, number]> = [[band.left, band.right]];
        for (const occ of lineOccluders) {
          if (occ.bottom > lineBox.top && occ.top < lineBox.bottom) {
            intervals = subtractHorizontal(intervals, occ.left, occ.right);
          }
        }
        const visibleIntervals = intervals.filter(([l, r]) => r - l > 1);
        if (visibleIntervals.length > 0) {
          const spans: Array<[number, number]> = [];
          collectHorizontal(cursor, lineEnd, visibleIntervals, spans);
          for (const [spanStart, spanEnd] of spans) {
            pieces.push(text.slice(spanStart, spanEnd));
          }
        }
      }
      cursor = lineEnd;
    }
    segStart = segEnd + 1;
  }

  return pieces.length === 0 ? null : { text: pieces.join(" "), rect: clippedRect };
}

function visibleText(rows: Iterable<Element>, region: DisplayedRegion): string {
  let text = "";
  let last: DOMRect | null = null;
  const walk = (node: Node, band: Band) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const piece = textInBand(node as Text, band, region);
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
  for (const row of rows) walk(row, region.band);
  return text;
}

function readTimeline(scrollNode: HTMLElement, region: DisplayedRegion): LiveVoiceScreen {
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
    visibleText: visibleText(messages, region).trim() || visibleText(rows, region),
  };
}

/** What the chat shows now, preferring the thread that the user speaks to. */
export function readChatScreen(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): LiveVoiceScreen {
  let other: {
    readonly node: HTMLElement;
    readonly region: DisplayedRegion;
    readonly ref: ScopedThreadRef;
  } | null = null;
  for (const [node, threadKey] of timelines) {
    const ref = parseScopedThreadKey(threadKey());
    // Another machine's chats are not this agent's business.
    if (!ref || ref.environmentId !== target.environmentId) continue;
    const region = displayedRegion(node);
    if (!region) continue;
    if (ref.threadId === target.threadId) return readTimeline(node, region);
    other ??= { node, region, ref };
  }
  const title = other && readThreadShell(other.ref)?.title;
  return other && title
    ? { ...readTimeline(other.node, other.region), otherThread: title }
    : { shows: "nothing" };
}
