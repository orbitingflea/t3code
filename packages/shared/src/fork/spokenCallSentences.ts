import { GFM, parser as markdownParser } from "@lezer/markdown";

import { parseAssistantCitationHref } from "../assistantCitations.ts";
import { decodeMarkdownString, normalizeMarkdownLinkDestination } from "../markdownLinks.ts";
import { parseThreadLinkHref } from "../threadLinks.ts";

export interface SpokenCallSentenceSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface SpokenCallPlaybackProgress {
  readonly playedSeconds: number;
  readonly totalSeconds: number | null;
}

export interface SpokenCallCutoffResult {
  readonly heardCount: number;
  readonly totalSentences: number;
  readonly cutoffCharIndex: number;
}

export interface SpokenCallMessageMarkdownOptions {
  /** Origins serving T3 Code whose thread links render as chips instead of keeping their label. */
  readonly appOrigins?: ReadonlyArray<string> | undefined;
}

const CUTOFF_MARKER = "[Stopped here]";
const CUTOFF_MARKER_LABEL = normalizeLinkLabel(CUTOFF_MARKER.slice(1, -1));
const cutoffMarkdownParser = markdownParser.configure(GFM);

type MarkdownTree = ReturnType<typeof cutoffMarkdownParser.parse>;
type MarkdownNode = ReturnType<MarkdownTree["resolveInner"]>;

const INLINE_LINK_NODE_NAMES = new Set(["Link", "Image", "Autolink", "URL"]);
const CODE_NODE_NAMES = new Set(["InlineCode", "CodeBlock", "FencedCode"]);
const TABLE_ROW_NODE_NAMES = new Set(["TableHeader", "TableRow"]);
const LIST_MARKER_RE = /(?:[-*+]|\d+[.)])(?=\s|$)/g;
const CONTAINER_PREFIX_RE = /^(?:[ \t]*>|[ \t]*(?:[-*+]|\d+[.)])(?=[ \t]|$)|[ \t]+)*/;

function findAncestor(
  node: MarkdownNode,
  target: string | ReadonlySet<string>,
): MarkdownNode | null {
  for (let cur: MarkdownNode | null = node; cur !== null; cur = cur.parent) {
    if (typeof target === "string" ? cur.name === target : target.has(cur.name)) return cur;
  }
  return null;
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function collectDefinedLinkDestinations(text: string, tree: MarkdownTree): Map<string, string> {
  const destinations = new Map<string, string>();
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "LinkReference") return;
      const labelNode = ref.node.getChild("LinkLabel");
      if (labelNode) {
        const key = normalizeLinkLabel(text.slice(labelNode.from + 1, labelNode.to - 1));
        if (!destinations.has(key)) {
          const urlNode = ref.node.getChild("URL");
          destinations.set(
            key,
            urlNode === null
              ? ""
              : normalizeMarkdownLinkDestination(text.slice(urlNode.from, urlNode.to)),
          );
        }
      }
      return false;
    },
  });
  return destinations;
}

interface ResolvedLinkInfo {
  readonly href: string;
  readonly labelEnd: number;
  readonly labelIsReferenceKey: boolean;
}

function resolveLinkOrImage(
  text: string,
  node: MarkdownNode,
  getDefinedDestinations: () => Map<string, string>,
): ResolvedLinkInfo | null {
  let closeBracket: MarkdownNode | null = null;
  let openParen: MarkdownNode | null = null;
  let urlNode: MarkdownNode | null = null;
  let linkLabel: MarkdownNode | null = null;

  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === "LinkMark") {
      const mark = text.slice(child.from, child.to);
      if (mark === "]" && openParen === null && linkLabel === null) {
        closeBracket = child;
      } else if (mark === "(" && openParen === null) {
        openParen = child;
      }
    } else if (child.name === "URL" && openParen !== null && urlNode === null) {
      urlNode = child;
    } else if (child.name === "LinkLabel" && openParen === null) {
      linkLabel = child;
    }
  }

  if (openParen !== null) {
    return {
      href:
        urlNode === null
          ? ""
          : normalizeMarkdownLinkDestination(text.slice(urlNode.from, urlNode.to)),
      labelEnd: closeBracket?.from ?? openParen.from - 1,
      labelIsReferenceKey: false,
    };
  }

  const openOffset = node.name === "Image" ? 2 : 1;
  const labelEnd = closeBracket?.from ?? (linkLabel !== null ? linkLabel.from - 1 : node.to - 1);
  let rawKey: string;
  let labelIsReferenceKey: boolean;
  if (linkLabel !== null) {
    const inner = text.slice(linkLabel.from + 1, linkLabel.to - 1);
    if (inner.length > 0) {
      rawKey = inner;
      labelIsReferenceKey = false;
    } else {
      rawKey = text.slice(node.from + openOffset, labelEnd);
      labelIsReferenceKey = true;
    }
  } else {
    rawKey = text.slice(node.from + openOffset, labelEnd);
    labelIsReferenceKey = true;
  }

  const href = getDefinedDestinations().get(normalizeLinkLabel(rawKey));
  if (href === undefined) return null;
  return { href, labelEnd, labelIsReferenceKey };
}

function findFencedCodeAtOrAfterCutoff(
  text: string,
  tree: MarkdownTree,
  node: MarkdownNode,
  cutoff: number,
): MarkdownNode | null {
  const ancestor = findAncestor(node, "FencedCode");
  if (ancestor !== null) return ancestor;

  const lineEndIndex = text.indexOf("\n", cutoff);
  const lineEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  const prefixMatch = CONTAINER_PREFIX_RE.exec(text.slice(cutoff, lineEnd));
  const nextPos = cutoff + (prefixMatch?.[0].length ?? 0);
  if (nextPos >= lineEnd) return null;

  const candidate = findAncestor(tree.resolveInner(nextPos, 1), "FencedCode");
  return candidate !== null && candidate.from === nextPos ? candidate : null;
}

function insertCutoffAroundFencedCode(
  text: string,
  tree: MarkdownTree,
  node: MarkdownNode,
  cutoff: number,
): string | null {
  const fencedCode = findFencedCodeAtOrAfterCutoff(text, tree, node, cutoff);
  if (fencedCode === null) return null;

  let openingMark: MarkdownNode | null = null;
  let closingMark: MarkdownNode | null = null;
  for (let child = fencedCode.firstChild; child !== null; child = child.nextSibling) {
    if (child.name !== "CodeMark") continue;
    if (openingMark === null) {
      openingMark = child;
    } else {
      closingMark = child;
    }
  }
  if (openingMark === null) return null;

  if (closingMark !== null && cutoff >= closingMark.from) {
    const lineStart = text.lastIndexOf("\n", closingMark.from) + 1;
    const newlineIndex = text.indexOf("\n", closingMark.to);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    const hasCr = lineEnd > lineStart && text[lineEnd - 1] === "\r";
    const eol = hasCr ? "\r\n" : "\n";
    const head = hasCr ? text.slice(0, lineEnd - 1) : text.slice(0, lineEnd);
    const rest = newlineIndex === -1 ? "" : text.slice(newlineIndex + 1);
    const containerPrefix =
      fencedCode.parent?.name === "Document" ? "" : text.slice(lineStart, closingMark.from);
    const blankPrefix = containerPrefix.trimEnd();
    const markerLine = `${containerPrefix}${CUTOFF_MARKER}`;

    if (rest.length === 0) {
      return `${head}${eol}${blankPrefix}${eol}${markerLine}`;
    }
    if (rest.startsWith("\n") || rest.startsWith("\r\n")) {
      return `${head}${eol}${blankPrefix}${eol}${markerLine}${eol}${rest}`;
    }
    if (blankPrefix.length > 0) {
      if (/^[ \t]*>[ \t]*(?:\r?\n|$)/.test(rest)) {
        return `${head}${eol}${blankPrefix}${eol}${markerLine}${eol}${rest}`;
      }
      if (/^[ \t]*>/.test(rest)) {
        return `${head}${eol}${blankPrefix}${eol}${markerLine}${eol}${blankPrefix}${eol}${rest}`;
      }
      return `${head}${eol}${blankPrefix}${eol}${markerLine}${eol}${eol}${rest}`;
    }
    return `${head}${eol}${eol}${markerLine}${eol}${eol}${rest}`;
  }

  const lineStart = text.lastIndexOf("\n", openingMark.from) + 1;
  const openingNewlineIndex = text.indexOf("\n", openingMark.to);
  const openingLineEnd = openingNewlineIndex === -1 ? text.length : openingNewlineIndex;
  if (cutoff >= lineStart && cutoff <= openingLineEnd) {
    const eol =
      openingNewlineIndex > lineStart && text[openingNewlineIndex - 1] === "\r" ? "\r\n" : "\n";
    const before = text.slice(0, lineStart);
    if (fencedCode.parent?.name === "Document") {
      const prefix =
        before.length === 0 || before.endsWith("\n\n") || before.endsWith("\r\n\r\n")
          ? before
          : `${before}${eol}`;
      return `${prefix}${CUTOFF_MARKER}${eol}${eol}${text.slice(lineStart)}`;
    }
    const rawPrefix = text.slice(lineStart, openingMark.from);
    const continuationPrefix = rawPrefix.replace(LIST_MARKER_RE, (mark) => " ".repeat(mark.length));
    if (continuationPrefix !== rawPrefix) {
      const blankLine = continuationPrefix.trimEnd();
      return `${before}${rawPrefix}${CUTOFF_MARKER}${eol}${blankLine}${eol}${continuationPrefix}${text.slice(openingMark.from)}`;
    }
    const blankLine = rawPrefix.trimEnd();
    return `${before}${rawPrefix}${CUTOFF_MARKER}${eol}${blankLine}${eol}${text.slice(lineStart)}`;
  }

  return null;
}

function isReplacedLinkHref(rawHref: string, appOrigins: ReadonlyArray<string>): boolean {
  const href = decodeMarkdownString(rawHref);
  return (
    parseThreadLinkHref(href, appOrigins) !== null || parseAssistantCitationHref(href) !== null
  );
}

function adjustCutoffOutOfInlineLinks(
  text: string,
  tree: MarkdownTree,
  node: MarkdownNode,
  cutoff: number,
  appOrigins: ReadonlyArray<string>,
): number {
  let definedDestinations: Map<string, string> | null = null;
  const getDefinedDestinations = () =>
    (definedDestinations ??= collectDefinedLinkDestinations(text, tree));
  let adjusted = cutoff;

  for (let cur: MarkdownNode | null = node; cur !== null; cur = cur.parent) {
    if (!INLINE_LINK_NODE_NAMES.has(cur.name)) continue;
    if (!(cur.from < adjusted && adjusted < cur.to)) continue;
    if (cur.name === "Image") {
      if (resolveLinkOrImage(text, cur, getDefinedDestinations) === null) continue;
      adjusted = cur.to;
      continue;
    }
    if (cur.name === "Link") {
      const resolved = resolveLinkOrImage(text, cur, getDefinedDestinations);
      if (resolved === null) continue;
      const inLabel = cur.from < adjusted && adjusted < resolved.labelEnd;
      if (
        !inLabel ||
        resolved.labelIsReferenceKey ||
        isReplacedLinkHref(resolved.href, appOrigins) ||
        getDefinedDestinations().has(CUTOFF_MARKER_LABEL)
      ) {
        adjusted = cur.to;
      }
      continue;
    }
    adjusted = cur.to;
  }

  return adjusted;
}

function adjustCutoffOutOfHardBreak(text: string, tree: MarkdownTree, cutoff: number): number {
  const node = tree.resolveInner(cutoff, -1);
  const hardBreak = findAncestor(node, "HardBreak");
  if (hardBreak !== null && hardBreak.from < cutoff && cutoff < hardBreak.to) {
    return hardBreak.from;
  }
  // @lezer/markdown only emits HardBreak for LF; match CommonMark CRLF backslash breaks too.
  if (
    cutoff > 0 &&
    text[cutoff - 1] === "\\" &&
    text.startsWith("\r\n", cutoff) &&
    node.name !== "Escape" &&
    findAncestor(node, CODE_NODE_NAMES) === null
  ) {
    return cutoff - 1;
  }
  return cutoff;
}

function clampTableRowCutoff(row: MarkdownNode, columnCount: number, cutoff: number): number {
  const nonLeadingPipes: MarkdownNode[] = [];
  for (let child = row.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === "TableDelimiter" && child.from > row.from) {
      nonLeadingPipes.push(child);
    }
  }
  if (columnCount > 0 && nonLeadingPipes.length >= columnCount) {
    const lastVisiblePipe = nonLeadingPipes[columnCount - 1]!;
    if (cutoff > lastVisiblePipe.from) return lastVisiblePipe.from;
  }
  const lastChild = row.lastChild;
  if (
    lastChild?.name === "TableDelimiter" &&
    lastChild.from > row.from &&
    cutoff > lastChild.from
  ) {
    return lastChild.from;
  }
  return cutoff;
}

function adjustCutoffInTable(text: string, tree: MarkdownTree, cutoff: number): number {
  const node = tree.resolveInner(cutoff, -1);
  const table = findAncestor(node, "Table");
  if (table === null) return cutoff;

  const header = table.getChild("TableHeader");
  const delimiterRow = table.getChild("TableDelimiter");
  const columnCount = delimiterRow
    ? (text.slice(delimiterRow.from, delimiterRow.to).match(/-+/g)?.length ?? 0)
    : 0;

  // Inserting into the `| --- | --- |` delimiter row would turn the whole table into raw text.
  if (delimiterRow !== null && cutoff >= delimiterRow.from && cutoff <= delimiterRow.to) {
    return header !== null ? clampTableRowCutoff(header, columnCount, header.to) : cutoff;
  }

  const row = findAncestor(node, TABLE_ROW_NODE_NAMES);
  return row !== null ? clampTableRowCutoff(row, columnCount, cutoff) : cutoff;
}

/**
 * The whole spoken text as one Markdown document, with a marker where an interrupted call
 * stopped. Splitting at the cutoff instead would break lists and emphasis that span it.
 */
export function spokenCallMessageMarkdown(
  spokenMessage: {
    readonly status: "speaking" | "completed" | "interrupted";
    readonly text: string;
    readonly heardCount: number;
    readonly totalSentences: number;
    readonly cutoffCharIndex: number;
  },
  options?: SpokenCallMessageMarkdownOptions,
): string {
  const { status, text, heardCount, totalSentences, cutoffCharIndex } = spokenMessage;
  if (status !== "interrupted" || heardCount >= totalSentences) return text;
  const clampedCutoff = Math.max(0, Math.min(cutoffCharIndex, text.length));
  // Its own paragraph, so a list or heading that opens the message still starts its line.
  if (clampedCutoff === 0) return `${CUTOFF_MARKER}\n\n${text}`;

  const tree = cutoffMarkdownParser.parse(text);
  const initialNode = tree.resolveInner(clampedCutoff, -1);

  const fencedResult = insertCutoffAroundFencedCode(text, tree, initialNode, clampedCutoff);
  if (fencedResult !== null) return fencedResult;

  const appOrigins = options?.appOrigins ?? [];
  const afterLinks = adjustCutoffOutOfInlineLinks(
    text,
    tree,
    initialNode,
    clampedCutoff,
    appOrigins,
  );
  const insertionIndex = adjustCutoffOutOfHardBreak(
    text,
    tree,
    adjustCutoffInTable(text, tree, afterLinks),
  );

  const heard = text.slice(0, insertionIndex);
  const unheard = text.slice(insertionIndex);
  const before = heard.length === 0 || /\s$/.test(heard) ? "" : " ";
  // A space before closing emphasis (`**完成。**`) or a backslash hard break (`\\\n`) would break it.
  const after =
    unheard.length === 0 || /^[\s*_~]/.test(unheard) || /^\\\r?\n/.test(unheard) ? "" : " ";
  return `${heard}${before}${CUTOFF_MARKER}${after}${unheard}`;
}

const SENTENCE_BREAK_RE = /(?:(?<!\.)\.(?!\.)|[!?؟۔।॥])["'”’)\]]*(?=\s+)|[。！？]["'”’）」』]*/gu;
const CLAUSE_BREAK_RE = /[,;:]["'”’)\]]*(?=\s+)|[，；：]["'”’）」』]*/gu;
const FIRST_CLAUSE_MIN_CHARS = 12;
const SENTENCE_HEARD_RATIO_THRESHOLD = 0.85;
const SENTENCE_HEARD_REMAINING_SECONDS_THRESHOLD = 0.25;

export function splitLeadingSpokenClause(sentence: string): ReadonlyArray<string> {
  for (const match of sentence.matchAll(CLAUSE_BREAK_RE)) {
    const end = match.index + match[0].length;
    const head = sentence.slice(0, end).trim();
    if ((head.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < FIRST_CLAUSE_MIN_CHARS) continue;
    const tail = sentence.slice(end).trim();
    if (head && /[\p{L}\p{N}]/u.test(tail)) {
      return [head, tail];
    }
    break;
  }
  return [sentence];
}

/**
 * Splits spoken call text into logical sentences while preserving exact `[start, end)` offsets
 * in the original string so callers can report heard prefixes and place inline cutoff markers.
 */
export function splitSpokenCallSentences(text: string): ReadonlyArray<SpokenCallSentenceSpan> {
  const spans: SpokenCallSentenceSpan[] = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const newlineIndex = text.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    const rawLine = text.slice(lineStart, lineEnd);

    if (rawLine.trim().length > 0) {
      let cursor = 0;
      for (const match of rawLine.matchAll(SENTENCE_BREAK_RE)) {
        const end = match.index + match[0].length;
        const segment = rawLine.slice(cursor, end);
        const leadingWhitespace = segment.length - segment.trimStart().length;
        const trimmed = segment.trim();
        if (trimmed.length > 0) {
          const absStart = lineStart + cursor + leadingWhitespace;
          spans.push({
            text: trimmed,
            start: absStart,
            end: absStart + trimmed.length,
          });
        }
        cursor = end;
      }

      const tail = rawLine.slice(cursor);
      const leadingWhitespace = tail.length - tail.trimStart().length;
      const trimmedTail = tail.trim();
      if (trimmedTail.length > 0) {
        const absStart = lineStart + cursor + leadingWhitespace;
        spans.push({
          text: trimmedTail,
          start: absStart,
          end: absStart + trimmedTail.length,
        });
      }
    }

    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }

  return spans;
}

/**
 * Counts an interrupted sentence as heard once playback has nearly reached its end.
 */
export function shouldCountSentenceHeard(
  progress: SpokenCallPlaybackProgress | null | undefined,
): boolean {
  if (!progress || progress.totalSeconds === null || !Number.isFinite(progress.totalSeconds)) {
    return false;
  }
  if (progress.totalSeconds <= 0 || !Number.isFinite(progress.playedSeconds)) {
    return false;
  }
  const played = Math.max(0, Math.min(progress.playedSeconds, progress.totalSeconds));
  const remaining = progress.totalSeconds - played;
  return (
    played / progress.totalSeconds >= SENTENCE_HEARD_RATIO_THRESHOLD ||
    remaining <= SENTENCE_HEARD_REMAINING_SECONDS_THRESHOLD
  );
}

export function resolveSpokenCallCutoff(
  text: string,
  sentences: ReadonlyArray<SpokenCallSentenceSpan>,
  rawHeardCount: number,
): SpokenCallCutoffResult {
  const totalSentences = sentences.length;
  const heardCount = Number.isNaN(rawHeardCount)
    ? 0
    : Math.max(0, Math.min(Math.trunc(rawHeardCount), totalSentences));
  if (totalSentences === 0 || heardCount === 0) {
    return {
      heardCount: 0,
      totalSentences,
      cutoffCharIndex: 0,
    };
  }
  if (heardCount >= totalSentences) {
    return {
      heardCount: totalSentences,
      totalSentences,
      cutoffCharIndex: text.length,
    };
  }
  return {
    heardCount,
    totalSentences,
    cutoffCharIndex: sentences[heardCount - 1]!.end,
  };
}
