import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";

import type { readHtmlRenderSelection } from "@t3tools/shared/htmlRender";
import { MARKDOWN_CHROME_SELECTOR, mathWrapperOf } from "@t3tools/shared/markdownClipboard";
import type { MouseEvent } from "react";

export {
  createAssistantTextSelector,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import {
  createAssistantTextSelector,
  findAssistantCitationTextMatch,
  splitsSurrogatePair,
  type AssistantTextSelector,
} from "@t3tools/shared/assistantCitations";
export type { AssistantTextSelector } from "@t3tools/shared/assistantCitations";

/** A quote in a sandboxed frame, whose text this page can place but not reach. */
type FrameQuote = { frame: HTMLIFrameElement; getBoundingClientRect: () => DOMRect };

export type AssistantCitationSourceAnchor = {
  source: HTMLElement;
  range: Range | FrameQuote;
  viewport: HTMLElement;
  /** Where Cite was clicked, relative to `source`. */
  clickedAt?: { x: number; y: number };
};

/** Undefined for the full-screen preview, which is outside the timeline and closes on Cite. */
export function frameCitationSourceAnchor(
  frame: HTMLIFrameElement,
  selection: NonNullable<ReturnType<typeof readHtmlRenderSelection>>,
): AssistantCitationSourceAnchor | undefined {
  const source = frame.closest<HTMLElement>("[data-assistant-citation-source]");
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return undefined;
  const { left, right, top, bottom } = selection;
  const getBoundingClientRect = () => {
    const box = frame.getBoundingClientRect();
    return new DOMRect(box.left + left, box.top + top, (right ?? box.width) - left, bottom - top);
  };
  return { source, viewport, range: { frame, getBoundingClientRect } };
}

/** Keyboard activation reports detail 0. Keep the editor clear of a tapping finger. */
export function withCiteClick(
  anchor: AssistantCitationSourceAnchor,
  event: MouseEvent<HTMLButtonElement>,
): AssistantCitationSourceAnchor {
  if (
    event.detail === 0 ||
    ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
  ) {
    return anchor;
  }
  const source = anchor.source.getBoundingClientRect();
  return {
    ...anchor,
    clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
  };
}

export function findAssistantCitationSourceAnchor(
  document: Document,
  citation: AssistantCitation,
): AssistantCitationSourceAnchor | null {
  const source = [
    ...document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ].find(
    (element) =>
      element.dataset.assistantCitationSource === citation.messageId &&
      element.dataset.assistantCitationEnvironment === citation.environmentId &&
      element.dataset.assistantCitationThread === citation.threadId,
  );
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return null;
  const range = resolveAssistantCitationRange(source, citation);
  return range ? { source, range, viewport } : null;
}

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, ${MARKDOWN_CHROME_SELECTOR}, [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

/** A text node, or a whole rendered formula standing for its TeX. */
type TextChunk = { node: Text | Element; start: number; end: number };

const isText = (node: Node): node is Text => node.nodeType === 3;

function readAssistantText(
  root: HTMLElement,
  options?: { readonly excludeFileLinkPrefix?: boolean },
) {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  const chipStarts = new Set<number>();
  let length = 0;
  let separator = false;

  const append = (node: Text | Element, text: string) => {
    if (separator && length > 0) {
      parts.push("\n");
      length += 1;
    }
    separator = false;
    chunks.push({ node, start: length, end: length + text.length });
    parts.push(text);
    length += text.length;
  };

  const markChipStart = () => {
    chipStarts.add(separator && length > 0 ? length + 1 : length);
  };

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) return;
    if (element.matches("[data-file-link-prefix]")) {
      markChipStart();
      if (options?.excludeFileLinkPrefix) return;
    } else if (element.matches("a[data-markdown-copy]")) {
      markChipStart();
    }
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") separator = true;
    if (element.matches("[data-markdown-math]")) {
      append(element, element.getAttribute("data-markdown-copy")?.trim() ?? "");
    } else {
      for (const child of element.childNodes) visit(child);
    }
    if (block) separator = true;
  };

  visit(root);
  return { text: parts.join(""), chunks, chipStarts };
}

function normalizeWithChipStarts(text: string, rawChipStarts: ReadonlySet<number>) {
  let normalized = "";
  const chipStarts = new Set<number>();
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const isSpace = /\s/.test(match[0][0]!);
    if (isSpace) {
      if (rawChipStarts.has(start)) chipStarts.add(normalized.length);
      normalized += " ";
    } else {
      for (let index = start; index < end; index += 1) {
        if (rawChipStarts.has(index)) chipStarts.add(normalized.length + (index - start));
      }
      normalized += match[0];
    }
  }
  if (rawChipStarts.has(text.length)) chipStarts.add(normalized.length);
  return { normalized, chipStarts };
}

function findCitationWithOptionalChipPrefixes(
  plainText: string,
  rawChipStarts: ReadonlySet<number>,
  selector: AssistantTextSelector,
): { start: number; end: number; matchedContext: true } | null {
  const quote = selector.text.replace(/\s+/g, " ");
  if (quote.trim().length === 0) return null;
  const prefix = selector.prefix.replace(/\s+/g, " ");
  const suffix = selector.suffix.replace(/\s+/g, " ");
  const windowText = `${prefix}${quote}${suffix}`;
  const quoteStart = prefix.length;
  const quoteEnd = quoteStart + quote.length;
  const { normalized, chipStarts } = normalizeWithChipStarts(plainText, rawChipStarts);

  const matchFrom = (
    p: number,
    w: number,
    matchStart: number,
    matchEnd: number,
    skippedChars: number,
  ): { start: number; end: number; skippedChars: number } | null => {
    while (w < windowText.length) {
      if (w === quoteStart && matchStart < 0) matchStart = p;
      if (w === quoteEnd && matchEnd < 0) matchEnd = p;
      if (chipStarts.has(p)) {
        for (
          let slash = windowText.indexOf("/", w);
          slash !== -1;
          slash = windowText.indexOf("/", slash + 1)
        ) {
          const nextW = slash + 1;
          if (nextW < windowText.length && normalized[p] !== windowText[nextW]) continue;
          const nextStart =
            matchStart < 0 && w <= quoteStart && nextW >= quoteStart ? p : matchStart;
          const nextEnd = matchEnd < 0 && w < quoteEnd && nextW >= quoteEnd ? p : matchEnd;
          const skipped = matchFrom(p, nextW, nextStart, nextEnd, skippedChars + (nextW - w));
          if (skipped !== null) return skipped;
        }
      }
      if (p >= normalized.length || normalized[p] !== windowText[w]) return null;
      p += 1;
      w += 1;
    }
    if (w === quoteEnd && matchEnd < 0) matchEnd = p;
    return matchStart >= 0 && matchEnd > matchStart
      ? { start: matchStart, end: matchEnd, skippedChars }
      : null;
  };

  let best: { start: number; end: number; skippedChars: number } | null = null;
  let tied = false;
  const firstChar = windowText[0];
  for (let p0 = 0; p0 <= normalized.length; p0 += 1) {
    if (normalized[p0] !== firstChar && !chipStarts.has(p0)) continue;
    const hit = matchFrom(p0, 0, -1, -1, 0);
    if (hit === null) continue;
    if (best === null || hit.skippedChars < best.skippedChars) {
      best = hit;
      tied = false;
    } else if (
      hit.skippedChars === best.skippedChars &&
      (hit.start !== best.start || hit.end !== best.end)
    ) {
      tied = true;
    }
  }
  return best === null || tied ? null : { start: best.start, end: best.end, matchedContext: true };
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest(EXCLUDED_SELECTOR) ?? null;
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  if (
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  ) {
    return false;
  }
  return true;
}

function isUnselectable(text: Text): boolean {
  const element = mathWrapperOf(text.parentElement) ?? text.parentElement;
  if (element?.closest(MARKDOWN_CHROME_SELECTOR)) return true;
  const view = element?.ownerDocument?.defaultView;
  return !!element && !!view && view.getComputedStyle(element).userSelect === "none";
}

function selectedTextBoundary(range: Range, node: Node, last: boolean): Text | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === 3) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    // Triple-click ranges include unselected text from unselectable rows and the next response.
    return start < end && !isUnselectable(text) ? text : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedTextBoundary(range, child, last);
    if (boundary !== null) return boundary;
  }
  return null;
}

export function captureAssistantTextSelection(
  viewport: HTMLElement,
  selection: Selection | null,
): { source: HTMLElement; selector: AssistantTextSelector; range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0).cloneRange();
  const first = selectedTextBoundary(range, range.commonAncestorContainer, false);
  const last = selectedTextBoundary(range, range.commonAncestorContainer, true);
  if (first === null || last === null) return null;
  const source = first.parentElement?.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!source || !viewport.contains(source)) return null;

  // Paragraph selection can end at the next block's offset 0 or a parent
  // boundary. Validate the text actually selected, not that empty endpoint.
  // An endpoint inside a formula's glyphs takes in the whole formula.
  const startFormula = mathWrapperOf(first.parentElement);
  const endFormula = mathWrapperOf(last.parentElement);
  if (startFormula) range.setStartBefore(startFormula);
  else range.setStart(first, first === range.startContainer ? range.startOffset : 0);
  if (endFormula) range.setEndAfter(endFormula);
  else range.setEnd(last, last === range.endContainer ? range.endOffset : last.length);
  if (!isUsableRange(source, range)) return null;

  const stream = readAssistantText(source);
  let rawStart: number | null = null;
  let rawEnd = 0;
  for (const chunk of stream.chunks) {
    if (!range.intersectsNode(chunk.node)) continue;
    const start = range.startContainer === chunk.node ? range.startOffset : 0;
    const end = range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
    if (start === end) continue;
    rawStart ??= chunk.start + start;
    rawEnd = chunk.start + end;
  }
  if (rawStart === null) return null;
  const selector = createAssistantTextSelector(stream.text, rawStart, rawEnd);
  return selector === null ? null : { source, selector, range };
}

/** How much of a response a reply carries: enough to recognise it, not to resend it. */
const RESPONSE_OPENING_LENGTH = 300;

/** The opening of a response. Falls back to the raw text when the source is virtualized away or
 * renders no text, as in an image-only response. */
export function captureAssistantMessageOpening(
  source: HTMLElement | null,
  fallbackText: string,
): AssistantTextSelector | null {
  const rendered = source ? readAssistantText(source).text : "";
  const text = rendered.trim() ? rendered : fallbackText;
  const rawStart = text.length - text.trimStart().length;
  let rawEnd = Math.min(text.trimEnd().length, rawStart + RESPONSE_OPENING_LENGTH);
  if (splitsSurrogatePair(text, rawEnd)) rawEnd -= 1;
  return createAssistantTextSelector(text, rawStart, rawEnd);
}

function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

export function resolveAssistantCitationRange(
  root: HTMLElement,
  selector: AssistantTextSelector,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  let stream = readAssistantText(root);
  let match = findAssistantCitationTextMatch(stream.text, selector);

  if ((!match || !match.matchedContext) && stream.chipStarts.size > 0) {
    const plainStream = readAssistantText(root, { excludeFileLinkPrefix: true });
    let plainMatch = findAssistantCitationTextMatch(plainStream.text, selector);
    if (!plainMatch || !plainMatch.matchedContext) {
      const chipMatch = findCitationWithOptionalChipPrefixes(
        plainStream.text,
        plainStream.chipStarts,
        selector,
      );
      if (chipMatch !== null) plainMatch = chipMatch;
    }
    if (plainMatch && (plainMatch.matchedContext || !match)) {
      stream = plainStream;
      match = plainMatch;
    }
  }
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  // A match that touches a formula covers the formula as rendered.
  if (isText(first.node)) range.setStart(first.node, Math.max(0, start - first.start));
  else range.setStartBefore(first.node);
  if (isText(last.node)) range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  else range.setEndAfter(last.node);
  return isUsableRange(root, range) ? range : null;
}
