// AGENTS, STOP ADDING A FRICKING REGEX FOR EVERY CLI THAT PRINTS A FILE PATH.
// IF YOUR FIX NEEDS TO KNOW WHICH TOOL PRINTED THE LINE, DON'T ADD IT HERE.

<<<<<<< origin/main
import { blankCjkPunctuation, nonCjkScriptPunctuationStop } from "@t3tools/shared/fork/cjkLinkEnd";
import { scriptPunctuationAfterAscii } from "@t3tools/shared/markdownLinks";
=======
>>>>>>> upstream/main
import { parseFileUrlHref, resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isMacPlatform } from "@t3tools/shared/keybindings";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

// Persian and other scripts join letters with zero-width characters.
const WORD = String.raw`\p{L}\p{M}\p{N}_\u200C\u200D`;
const URL_PATTERN = new RegExp(
  String.raw`https?://(?:[${WORD}\-.~:/?#@!$&*+,;=%]|\([^\s()]*\)|\[[^\s[\]]*\])+(?<![.,:;!?*])`,
  "giu",
);
const FILE_URL_PATTERN = /file:\/\/[^\s"'`<>()]+(?<![.,:;!?*])/giu;

const FIRST_CHAR = String.raw`[${WORD}.~@$+\-]`;
const TOKEN_START = String.raw`(?<![${WORD}.~@$+\-/\\])`;
// Route folders such as `[id]` and `(home)` are part of a path; `a.ts[4]` and `a.ts(3,7)` are not.
const ROUTE_PART = String.raw`(?:\[{1,2}[${WORD}.\-]+\]{1,2}(?=[${WORD}./\\\-])|\([${WORD}.\-]+\)(?=[/\\]))`;
const PATH_CHAR = String.raw`(?:[${WORD}.~@$+\-#=%]|${ROUTE_PART})`;
const LINE_AND_COLUMN = String.raw`(?::\d+){0,2}`;
// `dir/file`, `/dir`, `~/dir`, `../..` or `C:\dir`, or a lone `file.ext` that a position follows.
const PATH_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(${ROUTE_PART})?(?:(?:[A-Za-z]:|${FIRST_CHAR}+)?(?:[/\\]${PATH_CHAR}+)+(?:(?<!\.)|(?<=[/\\]\.{1,2}))|${FIRST_CHAR}*\.\p{L}[${WORD}]*(?=:\d|\(\d+[,:)]|[,:]?(?: on)? line \d))${LINE_AND_COLUMN}`,
  "gu",
);
const QUOTED_PATTERN = new RegExp(
  String.raw`(?<![${WORD}])(["'\x60])((?:(?!\1).)*?(?:[/\\](?:(?!\1).)*|\.\p{L}[${WORD}]*${LINE_AND_COLUMN}))\1(?![${WORD}])`,
  "gu",
);
<<<<<<< origin/main
// Nor is the tail of an SCP-style Git remote such as `git@github.com:acme/widgets.git`. Only a
// path wholly inside the tail is dropped, so `src/contact@support.vue:12:3` keeps its link.
const SCP_REMOTE_PATTERN = /(?<![\w.@-])[\w.-]+@[\w.-]+:[^\s"'`<>]+/gu;

const OPENER_BY_CLOSER = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);
const OPENERS = new Set(OPENER_BY_CLOSER.values());

function trimClosingDelimiters(rawValue: string, emphasis: string): string {
  // A URL or path that is ASCII up to a full-width mark ends there, as the chat renderer ends it.
  const stop = nonCjkScriptPunctuationStop(rawValue, scriptPunctuationAfterAscii(rawValue));
  const value = stop > 0 ? rawValue.slice(0, stop) : rawValue;
  const unpunctuated = value.replace(TRAILING_PUNCTUATION_PATTERN, "");
  // Only the marks that close `**https://example.com**` go; `https://example.com/?q=*` keeps its own.
  const closesEmphasis = emphasis.length > 0 && unpunctuated.endsWith(emphasis);
  const output = closesEmphasis
    ? unpunctuated.slice(0, -emphasis.length).replace(TRAILING_PUNCTUATION_PATTERN, "")
    : unpunctuated;
  if (!OPENER_BY_CLOSER.has(output.charAt(output.length - 1))) return output;
  // A closer with no opener before it belongs to a wrapper, so `a)b(c)` keeps its balanced `(c)`.
  const depth = new Map<string, number>();
  const unmatched = new Set<number>();
  for (let index = 0; index < output.length; index += 1) {
    const char = output.charAt(index);
    const open = OPENER_BY_CLOSER.get(char);
    if (open === undefined) {
      if (OPENERS.has(char)) depth.set(char, (depth.get(char) ?? 0) + 1);
    } else if ((depth.get(open) ?? 0) > 0) depth.set(open, (depth.get(open) ?? 0) - 1);
    else unmatched.add(index);
  }
  let end = output.length;
  // Walk the suffix so mixed wrappers such as `[(url)]` peel from the outside in. Peeling a
  // closer can expose sentence punctuation, as in `(see (https://example.com/docs).)`.
  while (
    end > 0 &&
    (unmatched.has(end - 1) || TRAILING_PUNCTUATION_PATTERN.test(output.charAt(end - 1)))
  ) {
    end -= 1;
  }
  const peeled = output.slice(0, end);
  // It can also expose the closing marks, as in `(**https://example.com**)`, if none went yet.
  return !closesEmphasis && end < output.length && emphasis.length > 0 && peeled.endsWith(emphasis)
    ? trimClosingDelimiters(peeled.slice(0, -emphasis.length), "")
    : peeled;
}

// The marks that open `**see (https://example.com)**` and are still open at the URL. A run opens
// only after a space or opening bracket, as in Markdown, so `src/*.ts` and `2*3` do not; a run
// after text closes the open run of the same length. Code spans hold no emphasis.
function openingEmphasisBefore(line: string, start: number): string {
  const { backticks, runs } = emphasisRunsOf(line);
  // A backtick left open before the link and closed after it puts the link in a code span.
  const backticksBefore = countBelow(backticks, start, (index) => index);
  if (backticksBefore % 2 === 1 && backticksBefore < backticks.length) return "";
  const complete = countBelow(runs, start, (run) => run.end);
  const open = complete > 0 ? runs[complete - 1]!.open : undefined;
  // A run cut off by the link has nothing after it, so it can only close.
  const cut = runs[complete];
  if (cut === undefined || cut.index >= start || cut.opensAfterSpace) return open?.value ?? "";
  return open?.value === "*".repeat(start - cut.index)
    ? (open.parent?.value ?? "")
    : (open?.value ?? "");
}

type OpenEmphasis = { value: string; parent: OpenEmphasis | undefined };
type EmphasisRun = {
  index: number;
  end: number;
  opensAfterSpace: boolean;
  open: OpenEmphasis | undefined;
};

// Links on one line all ask about the same runs, so the line is scanned once rather than once per
// link: a line of glob paths would otherwise cost the square of its length. Code-span pairs end
// where they do in the whole line, so each prefix sees the same runs plus at most one cut run.
let emphasisRunsCache: { line: string; backticks: number[]; runs: EmphasisRun[] } | undefined;

function emphasisRunsOf(line: string) {
  if (emphasisRunsCache?.line === line) return emphasisRunsCache;
  const text = line.replace(/`[^`]*`/gu, (span) => " ".repeat(span.length));
  const backticks = Array.from(line.matchAll(/`/gu), (match) => match.index);
  const runs: EmphasisRun[] = [];
  let open: OpenEmphasis | undefined;
  for (const run of text.matchAll(/\*+/gu)) {
    const end = run.index + run[0].length;
    const opensAfterSpace = /^[\s([{]?$/u.test(text.charAt(run.index - 1));
    if (opensAfterSpace) {
      const after = text.charAt(end);
      if (after !== "" && !/\s/u.test(after)) open = { value: run[0], parent: open };
    } else if (open?.value === run[0]) open = open.parent;
    runs.push({ index: run.index, end, opensAfterSpace, open });
  }
  emphasisRunsCache = { line, backticks, runs };
  return emphasisRunsCache;
}

function countBelow<T>(items: T[], limit: number, offset: (item: T) => number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offset(items[middle]!) < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

function toPosition(_: string, row: string, column?: string): string {
  return column === undefined ? `:${row}` : `:${row}:${column}`;
}

type Span = { readonly start: number; readonly end: number };

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function firstEndingAfter(spans: ReadonlyArray<Span>, start: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (spans[middle]!.end > start) high = middle;
    else low = middle + 1;
  }
  return low;
}

function mergeSpans(spans: ReadonlyArray<Span>): Span[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

function findOverlappingSpan<T extends Span>(spans: ReadonlyArray<T>, target: Span): T | undefined {
  const span = spans[firstEndingAfter(spans, target.start)];
  return span !== undefined && span.start < target.end ? span : undefined;
}

function isBlank(character: string): boolean {
  return character.trim() === "";
}

type LinkCandidate = Pick<RegExpExecArray, 0 | "index" | "groups">;

// Pairs quotes the way a reader does, so the quote that closes `"done"` cannot open a path. A
// quote with a space only after it closes, one with a space only before it opens, and an
// apostrophe inside a word opens nothing. `\"` pairs with `\"`, as inside a JSON string, and
// also closes a plain quote: the last separator of `"C:\My Folder\"`.
function* quotedPathCandidates(line: string): Generator<LinkCandidate> {
  const openers = new Map<string, { index: number; escaped: boolean }>();
  for (const { 0: quote, index } of line.matchAll(/["'`]/gu)) {
    let runStart = index;
    while (line.charAt(runStart - 1) === "\\") runStart -= 1;
    const escaped = (index - runStart) % 2 === 1;
    const before = line.charAt((escaped ? runStart : index) - 1);
    const after = line.charAt(index + 1);
    const opener = openers.get(quote);
    openers.delete(quote);

    if (opener && (escaped || !opener.escaped) && (!isBlank(before) || isBlank(after))) {
      const path = line.slice(opener.index + 1, escaped && opener.escaped ? index - 1 : index);
      if (!QUOTED_PATH_CONTENT_PATTERN.test(path)) continue;
      POSITION_AFTER_QUOTE_PATTERN.lastIndex = index + 1;
      const position = opener.escaped ? "" : (POSITION_AFTER_QUOTE_PATTERN.exec(line)?.[0] ?? "");
      yield { 0: quote + path + quote + position, index: opener.index, groups: { path, position } };
      continue;
    }

    const isApostrophe =
      quote === "'" &&
      LATIN_WORD_CHARACTER_PATTERN.test(before) &&
      LATIN_WORD_CHARACTER_PATTERN.test(after) &&
      !STRING_PREFIX_PATTERN.test(line.slice(Math.max(0, runStart - 3), runStart));
    if (!isApostrophe && (!isBlank(after) || isBlank(before)))
      openers.set(quote, { index, escaped });
  }

  // A bracketed word may be part of a quoted path, which takes priority.
  if (line.includes("[")) {
    for (const match of line.matchAll(/(?<!\S)\[(?<path>[^ [\]\r\n][^[\]\r\n]*)\](?!\S)/gu)) {
      const path = match.groups?.path;
      if (path && FILE_NAME.test(path) && QUOTED_PATH_CONTENT_PATTERN.test(path)) yield match;
    }
  }
}

// Blanks a Markdown label's `](` and matching `)` so links stay separate. Same length, so
// match offsets still index `line`; a `[` inside a URL (`?q[0]=1`) does not open a label.
function separateMarkdownLinkDestinations(line: string): string {
  if (!line.includes("](")) return line;
  const labelOpeners: boolean[] = [];
  let inUrl = false;
  let depth = 0;
  let inAngle = false;
  const tokens = /\\[\\[\]<>]|\[|\](?:\([^\S\n]*<?)?|[()]|(?:https?|file):\/\/|[\s"'`<>]+/giu;
  return line.replace(tokens, (token) => {
    if (inAngle) {
      if (!token.startsWith("\\") && token.includes(">")) inAngle = false;
      return token;
    }
    if (token === "[") {
      labelOpeners.push(!inUrl);
    } else if (token.startsWith("]")) {
      const opensDestination = token.startsWith("](");
      if (labelOpeners.pop() && opensDestination) {
        inUrl = false;
        depth = 1;
        inAngle = token.endsWith("<");
        return `  ${token.slice(2)}`;
      }
      if (opensDestination && depth > 0) depth += 1;
    } else if (token === "(" || token === ")") {
      if (depth > 0) {
        depth += token === "(" ? 1 : -1;
        if (depth === 0) {
          inUrl = false;
          return " ";
        }
      }
    } else if (!token.startsWith("\\")) {
      inUrl = token.includes("://");
    }
    return token;
  });
}

// The name ends in the last segment before any `//` or `/*` comment in the source, and a colon
// means grep's `name:text` instead. Each step scans `text` once: hover runs this every frame.
function toContextLineLocation(text: string): string {
  const drive = /^[A-Za-z]:/u.test(text) ? 2 : 0;
  if (text.includes(":", drive)) return text;
  const comment = text.search(/\/[/*]/u);
  let end = comment === -1 ? text.length : comment;
  while (end > 0 && (text[end - 1] === "/" || text[end - 1] === "\\")) end -= 1;
  const head = text.slice(0, end);
  const segment = Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\")) + 1;
  const match = CONTEXT_LINE_POSITION_PATTERN.exec(head.slice(segment));
  return match ? `${head.slice(0, segment)}${match[1]}:${match[2]}` : text;
}

function collectMatches(
  line: string,
  kind: TerminalLinkKind,
  candidates: Iterable<LinkCandidate>,
  existing: TerminalLinkMatch[],
  continues = false,
  rowStart = 0,
): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  // `existing` may overlap itself, so it is merged. Accepted matches never overlap, so sorted by
  // `start` they are sorted by `end` and a binary search finds the only possible collision.
  // Candidates keep their own order, so the first one offered still wins.
  const sortedExisting = mergeSpans(existing);
  const sortedNew: TerminalLinkMatch[] = [];

  for (const rawMatch of candidates) {
    const quotedPath = rawMatch.groups?.path;
    const raw =
      quotedPath === undefined ? rawMatch[0] : quotedPath + (rawMatch.groups?.position ?? "");
    const start = rawMatch.index + (quotedPath === undefined ? 0 : 1);
    if (start < 0 || raw.length === 0) continue;

    let emphasisStart = start;
    while (line.charAt(emphasisStart - 1) === "*") emphasisStart -= 1;
    const emphasis = line.slice(emphasisStart, start);
    const trimmed =
      quotedPath === undefined
        ? trimClosingDelimiters(
            raw,
            emphasis || (raw.includes("*") ? openingEmphasisBefore(line, start) : ""),
          )
        : raw;
    if (trimmed.length === 0) continue;
    if (kind === "path" && isTerminalUrl(trimmed)) continue;

    const cut =
      kind === "path" && quotedPath === undefined
        ? POSITION_BEFORE_TEXT_PATTERN.exec(trimmed)?.[0]
        : undefined;
    // What follows `main.c:10` in `main.c:10:5` is its column; after `:line:col`, digits are text.
    const fallback =
      (kind === "path" && quotedPath === undefined
        ? FILE_BEFORE_DASH_PATTERN.exec(trimmed)?.[1]
        : undefined) ??
      (cut !== undefined &&
      (!POSITIONS_ONLY_PATTERN.test(trimmed.slice(cut.length)) ||
        LINE_AND_COLUMN_END_PATTERN.test(cut))
        ? cut
        : undefined);
    const text =
      kind === "path" && /^:\s+(?:error|warning) TS\d+:/u.test(line.slice(start + trimmed.length))
        ? trimmed.replace(/\((\d+),(\d+)\)$/, ":$1:$2")
        : trimmed;
    const located =
      kind === "path" && quotedPath === undefined
        ? toContextLineLocation(
            text
              .replace(SPAN_POSITION_PATTERN, ":$1:$2")
              .replace(PARENTHESIZED_POSITION_PATTERN, toPosition)
              .replace(BRACKETED_POSITION_PATTERN, toPosition)
              .replace(KSH_POSITION_PATTERN, ":$1"),
          ).replace(LINE_WORD_PATTERN, (word) => {
            const row = NUMBER_AFTER_LINE_WORD_PATTERN.exec(line.slice(start + trimmed.length));
            return row ? `:${row[1]}` : word;
          })
        : text;
    const frame =
      kind === "path" && quotedPath === undefined
        ? POSITION_BEFORE_FUNCTION_PATTERN.exec(text)?.[0]
        : undefined;
    const name =
      kind === "path" && quotedPath === undefined
        ? NAME_BEFORE_TEXT_PATTERN.exec(text)?.[0]
        : undefined;
    const afterPath = line.slice(start + trimmed.length);
    const before = line.slice(rowStart, start);
    const position =
      kind === "path" && !/:\d+(?:-\d+)?$/u.test(trimmed)
        ? quotedPath !== undefined
          ? LINE_AFTER_QUOTE_PATTERN.exec(afterPath)?.[1]
          : adjacentPosition(before, afterPath, continues)
        : undefined;
    const candidate: TerminalLinkMatch = {
      kind,
      text: position === undefined ? text : `${text}:${position}`,
      start,
      // A position outside quotes spans the closing quote in the terminal buffer.
      end: start + trimmed.length + (rawMatch.groups?.position ? 1 : 0),
      ...(fallback !== undefined
        ? { fallback: { text: fallback, end: start + fallback.length } }
        : located !== text
          ? { fallback: { text: located, end: start + trimmed.length } }
          : frame !== undefined
            ? {
                fallback: {
                  text: frame.replace(PARENTHESIZED_POSITION_PATTERN, toPosition),
                  end: start + frame.length,
                },
              }
            : name !== undefined
              ? { fallback: { text: name, end: start + name.length } }
              : {}),
    };

    if (rawMatch.groups?.escaped) {
      candidate.text = unescapeShellPath(candidate.text);
      if (candidate.fallback) candidate.fallback.text = unescapeShellPath(candidate.fallback.text);
    }

    if (findOverlappingSpan(sortedExisting, candidate) !== undefined) continue;
    const last = sortedNew.at(-1);
    if (last === undefined || candidate.start >= last.end) {
      matches.push(candidate);
      sortedNew.push(candidate);
      continue;
    }
    const from = firstEndingAfter(sortedNew, candidate.start);
    if (from < sortedNew.length && sortedNew[from]!.start < candidate.end) continue;

    matches.push(candidate);
    sortedNew.splice(from, 0, candidate);
  }

  return matches;
}

// Ends a path at the `](` that closes a Markdown label opened before it, which `separated` (the
// same span of the line with label ends blanked) marks. Brackets opened within the path, as in
// `foo[bar](baz).ts`, and a `]` no label opened are part of its name.
function endAtMarkdownLabel(path: string, separated: string): string {
  let depth = 0;
  for (const { 0: bracket, index } of path.matchAll(/[[\]]/gu)) {
    depth += bracket === "[" ? 1 : -1;
    if (depth < 0 && separated.startsWith("  ", index)) return path.slice(0, index);
  }
  return path;
}

// The rest of a path under the terminal's folder runs to the next space, but Nim's
// `(12, 5) Error:` keeps its space, as the absolute path pattern reads it.
const FOLDER_TAIL_PATTERN = new RegExp(
  String.raw`^(?:[\\/](?:(?<=\(\d+), (?=\d+\)${SEVERITY})|[^\s"'\x60<>])*)?`,
  "u",
=======
// An unquoted path from a root may hold spaces, up to its file extension.
const SPACED_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(?:[A-Za-z]:|~|\.{1,2})?[/\\](?:[^\s:"'\x60<>|]| (?=[\p{L}\p{N}([]))+?\.\p{L}[${WORD}]*(?=\.?(?:[\s:,;()\]]|$))${LINE_AND_COLUMN}`,
  "gu",
>>>>>>> upstream/main
);
// `(3,7)`, `(3:7)` or `(3)`, or `, line 3`, ` on line 3` and `: line 3`, right after a path.
const POSITION_AFTER_PATH_PATTERN =
  /^(?:\((\d+)(?:[,:] ?(\d+))?\)|["'`]?[,:]?(?: on)? line (\d+)\b)/u;

/** The links on a line. Matches may overlap; the first one that names a file is the link. */
export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  const links: TerminalLinkMatch[] = [];
  for (const { 0: text, index: start } of line.matchAll(URL_PATTERN))
    links.push({ kind: "url", text, start, end: start + text.length });
  for (const { 0: url, index: start } of line.matchAll(FILE_URL_PATTERN)) {
    const text = url.replace(/:(\d+)(?::(\d+))?$/u, (_, row: string, column?: string) =>
      column ? `#L${row}C${column}` : `#L${row}`,
    );
    links.push({ kind: "path", text, start, end: start + url.length });
  }
<<<<<<< origin/main
}

// In "build my dir/a.ts:3", the first word might be a build label. Try the
// spaced folder before falling back to "dir/a.ts:3". Bound the extra metadata
// lookups even if a process prints a whole sentence before the path.
function addSpacedAlternatives(match: TerminalLinkMatch, name: string) {
  if ((match.inner?.length ?? 1) !== 1 || ROOT.test(match.text)) return;
  const from = (offset: number, inner?: TerminalLinkMatch): TerminalLinkMatch => ({
    kind: match.kind,
    start: match.start + offset,
    end: match.end,
    text: match.text.slice(offset),
    ...(match.fallback
      ? { fallback: { ...match.fallback, text: match.fallback.text.slice(offset) } }
      : {}),
    ...(inner ? { inner: [inner] } : {}),
  });
  // A name no ordinary matcher links, as `file.lua:3`, still stands in for `my file.lua:3`.
  let tail = match.inner?.[0] ?? from(name.lastIndexOf(" ") + 1);
  if (tail.end !== match.end || ROOT.test(tail.text)) return;
  for (let count = 0; count < 2; count++) {
    const end = tail.start - match.start - 1;
    if (match.text.charAt(end) !== " ") break;
    const offset = match.text.lastIndexOf(" ", end - 1) + 1;
    if (!offset || !/^[\p{L}\p{N}._][^\s]*$/u.test(match.text.slice(offset, end))) break;
    tail = from(offset, tail);
  }
  match.inner = [tail];
}

// `continues` says the line goes on past the text given, as a wrapped row cut off by the viewport
// does, so nothing may be read from where the text ends.
export function extractTerminalLinks(
  line: string,
  folder?: string,
  continues = false,
): TerminalLinkMatch[] {
  // No supported path, URL or diagnostic has only plain text and spaces.
  if (!/[.:/\\(]/u.test(line) && !(folder && /\s/u.test(folder))) return [];
  const script = continues ? null : POWERSHELL_LOCATION_PATTERN.exec(line);
  if (script?.[1]) {
    return [
      { kind: "path", text: `${script[1]}:${script[2]}`, start: 3, end: 3 + script[1].length },
    ];
  }
  const frame = continues ? undefined : NODE_FRAME_PATTERN.exec(line)?.indices;
  const location = frame?.[1] ?? frame?.[2];
  if (!location || line.startsWith("file:", location[0])) {
    return extractUnframedLinks(line, folder, continues, location);
  }
  const [start, end] = location;
  const whole: TerminalLinkMatch = { kind: "path", text: line.slice(start, end), start, end };
  if (whole.text.replace(/^[A-Za-z]:/u, "").split(":").length === 3) return [whole];
  // A colon in a frame's path may instead end one location and start another, as in
  // `at /a.js:1:2 /b.js:3:4`, so the line's own links stand in when the frame is not a file.
  const unframed = extractUnframedLinks(line, folder, continues);
  const inner = unframed.filter((match) => match.kind === "path" && overlaps(match, whole));
  return [
    { ...whole, ...(inner.length > 0 ? { inner } : {}) },
    ...unframed.filter((match) => !overlaps(match, whole)),
  ].toSorted((a, b) => a.start - b.start);
}

function extractUnframedLinks(
  line: string,
  folder: string | undefined,
  continues: boolean,
  location?: [number, number],
): TerminalLinkMatch[] {
  const promptPath = POWERSHELL_PROMPT_PATH_PATTERN.exec(line)?.[1];
  const promptMatches: TerminalLinkMatch[] = promptPath
    ? [{ kind: "path", text: promptPath, start: 3, end: 3 + promptPath.length }]
    : [];
  const separatedLine = separateMarkdownLinkDestinations(line);
  const prose = blankCjkPunctuation(separatedLine);
  // Each pattern below runs only when the text holds a literal it cannot match without.
  const hasScheme = prose.includes("://");
  const schemes = location
    ? [{ 0: line.slice(...location), index: location[0] }]
    : hasScheme
      ? [...prose.matchAll(SCHEME_URL_PATTERN)]
      : [];
  const nonPathRanges = Array.from(
    [...(prose.includes("?") ? prose.matchAll(REQUEST_ROUTE_PATTERN) : []), ...schemes],
    (match) => ({ start: match.index, end: match.index + match[0].length }),
  );
  const remoteTails = line.includes("@")
    ? Array.from(line.matchAll(SCP_REMOTE_PATTERN), (match) => ({
        start: match.index + match[0].indexOf(":") + 1,
        end: match.index + match[0].length,
      }))
    : [];
  const fileMatches = schemes.flatMap(({ 0: scheme, index }): TerminalLinkMatch[] => {
    const raw = scheme.replace(/^[+-]/u, "");
    const start = index + scheme.length - raw.length;
    if (!/^file:\/\/(?:localhost)?\/(?![\\/])/iu.test(raw)) return [];
    const emphasis = raw.includes("*")
      ? (/(?<!\*)\*+$/u.exec(line.slice(0, start))?.[0] ?? openingEmphasisBefore(line, start))
      : "";
    const text = trimClosingDelimiters(raw, emphasis);
    const uri = new URL(text);
    const position = /:(\d+)(?::(\d+))?$/u.exec(uri.pathname + uri.search + uri.hash);
    // Only a Node stack frame reads a line and column after its query or fragment; an ordinary
    // file URL keeps its own query and fragment, including a literal trailing `:number`.
    const filePosition =
      position && (location !== undefined || position.index < uri.pathname.length)
        ? position
        : null;
    const filename = uri.pathname
      .slice(0, filePosition?.index)
      .replace(/^\/([a-z])%3a\//iu, "/$1:/");
    if (filename === "/" || /%00|^\/(?:\/|%2f|%5c)/iu.test(filename)) return [];
    const trailing = filePosition
      ? `#L${filePosition[1]}${filePosition[2] ? `C${filePosition[2]}` : ""}`
      : `${uri.search}${uri.hash}`;
    return [
      { kind: "path", text: `file://${filename}${trailing}`, start, end: start + text.length },
    ];
  });
  const urlMatches = collectMatches(
    line,
    "url",
    hasScheme ? prose.matchAll(URL_PATTERN) : [],
    promptMatches,
  );
  const mergedNonPathRanges = mergeSpans(nonPathRanges);
  const isPath = (match: TerminalLinkMatch) => {
    if (findOverlappingSpan(mergedNonPathRanges, match) !== undefined) return false;
    const tail = remoteTails[firstEndingAfter(remoteTails, match.start)];
    return tail === undefined || match.start < tail.start || match.end > tail.end;
  };
  const quoted = [...quotedPathCandidates(line)];
  const folderPaths =
    folder !== undefined && /\s/u.test(folder)
      ? [...spacedFolderCandidates(line, separatedLine, folder)]
      : [];
  // Bound speculative parsing on wrapped output. Ordinary paths and URLs have no such limit.
  const scanDiagnostics = line.length <= 4096;
  const diagnosticOffset = scanDiagnostics ? (PIPE_PREFIX.exec(line)?.[0].length ?? 0) : 0;
  const diagnosticRow = prose.slice(diagnosticOffset);
  const firstLocation = scanDiagnostics ? LOCATION.exec(diagnosticRow) : null;
  const firstMatch = scanDiagnostics
    ? diagnosticPath(diagnosticRow, continues, firstLocation)
    : undefined;
  const first = firstMatch && { ...firstMatch, index: diagnosticOffset + firstMatch.index };
  const diagnostics = first ? [first] : [];
  if (scanDiagnostics && !continues && prose.includes(" line ")) {
    for (const later of laterLineDiagnostics(prose)) {
      if (!first || later.index >= first.index + first[0].length) diagnostics.push(later);
    }
  }
  const spaced = diagnostics.filter(
    (diagnostic) =>
      diagnostic.name.includes(" ") &&
      !folderPaths.some(
        (path) =>
          path.index <= diagnostic.index &&
          path.index + path[0].length >= diagnostic.index + diagnostic[0].length,
      ),
  );
  const mayIncludeProse = (match: TerminalLinkMatch) =>
    spaced.some((diagnostic) => diagnostic.index === match.start) ||
    (line.charAt(match.start - 1) === "[" && match.text.includes(" ")) ||
    QUOTED_PROSE_PATTERN.test(match.text);
  const delimitedMatches = collectMatches(
    line,
    "path",
    [...quoted, ...spaced],
    [...promptMatches, ...urlMatches],
    false,
    diagnosticOffset,
  ).filter((match) => !mayIncludeProse(match) || isPath(match));
  const candidates: LinkCandidate[] = [...folderPaths];
  candidates.push(...diagnostics.filter((diagnostic) => !spaced.includes(diagnostic)));
  for (const match of prose.matchAll(FILE_PATH_PATTERN)) {
    // The first location needs diagnostic context. Later references can be just `name.ext:line: `.
    if (
      match.groups?.reference &&
      (!firstLocation || match.index <= diagnosticOffset + firstLocation.index)
    )
      continue;
    candidates.push(match);
  }
  const bareMatches = collectMatches(
    line,
    "path",
    candidates,
    [...promptMatches, ...urlMatches],
    continues,
    diagnosticOffset,
  );
  const indexedDelimited = delimitedMatches
    .map((match, order) => ({ match, order, start: match.start, end: match.end }))
    .sort((a, b) => a.start - b.start);
  const unquotedMatches: TerminalLinkMatch[] = [];
  for (const match of bareMatches) {
    let delimited: (typeof indexedDelimited)[number] | undefined;
    for (
      let i = firstEndingAfter(indexedDelimited, match.start);
      i < indexedDelimited.length;
      i += 1
    ) {
      const entry = indexedDelimited[i]!;
      if (entry.start >= match.end) break;
      if (delimited === undefined || entry.order < delimited.order) delimited = entry;
    }
    if (!delimited) unquotedMatches.push(match);
    else if (mayIncludeProse(delimited.match) && isPath(match))
      (delimited.match.inner ??= []).push(match);
  }
  for (const diagnostic of spaced) {
    const match = delimitedMatches.find((candidate) => candidate.start === diagnostic.index);
    if (match) addSpacedAlternatives(match, diagnostic.name);
  }
  return [...promptMatches, ...urlMatches, ...delimitedMatches, ...unquotedMatches]
    .filter(
      (match) =>
        (match.kind === "url" && findOverlappingSpan(fileMatches, match) === undefined) ||
        isPath(match),
    )
    .concat(fileMatches)
    .toSorted((a, b) => a.start - b.start);
=======
  const urls = [...links];
  const addPath = (path: string, start: number) => {
    const end = start + path.length;
    if (urls.some((url) => start < url.end && url.start < end)) return;
    const position = /:\d+$/u.test(path) ? null : POSITION_AFTER_PATH_PATTERN.exec(line.slice(end));
    const row = position?.[1] ?? position?.[3];
    const column = position?.[2];
    const text = `${path}${row ? `:${row}` : ""}${column ? `:${column}` : ""}`;
    links.push({ kind: "path", text, start, end });
  };
  // `PATH_PATTERN` already finds a quoted `dir/file` without these characters.
  for (const { 2: path = "", index } of line.matchAll(QUOTED_PATTERN))
    if (/[ ,']/u.test(path) || !/[/\\]/u.test(path)) addPath(path, index + 1);
  for (const { 0: path, index } of line.matchAll(SPACED_PATTERN))
    if (path.includes(" ")) addPath(path, index);
  for (const { 0: path, 1: folder, index } of line.matchAll(PATH_PATTERN)) {
    addPath(path, index);
    // It may be a tag instead, as in `[ERROR]src/a.ts`.
    if (folder) addPath(path.slice(folder.length), index + folder.length);
  }
  return links;
>>>>>>> upstream/main
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

/**
 * Explicit OSC 8 targets may be `file://` URIs; everything else is a path relative to `cwd`.
 * `hostname` is the terminal's environment's, which producers such as GNU `ls` put in the URI, and
 * `homeDirectory` its home, which `~/` paths name.
 * A URI's path is the exact filename, so only its `#L12C3` hash is a position.
 */
export function resolveTerminalLinkTarget(
  text: string,
  cwd: string,
  hostname?: string,
  homeDirectory?: string,
): string {
  const fileUrl = /^file:\/\//iu.test(text) ? parseFileUrlHref(text, hostname) : null;
  if (!fileUrl) return resolvePathLinkTarget(text, cwd, homeDirectory);
  // Keep URI identity until consumers decode the filename, separately from its position.
  const uri = new URL(text);
  if (!fileUrl.path.startsWith("\\")) uri.hostname = "";
  return uri.href;
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
