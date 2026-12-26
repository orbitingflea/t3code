import { escapeLinkLabelBrackets } from "@t3tools/shared/markdownMath";
import {
  markdownWithNativeAutolinks,
  mayShareUnfinishedHtmlTag,
  needsOwnAutolinkParse,
} from "@t3tools/shared/markdownNativeAutolinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import {
  type FileLinkChecks,
  fileLinkChecks,
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownHasHtml,
  markdownWithFileEmbeds,
  markdownWithHtml,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "./markdownDocument";

export interface NativeMarkdownOptions {
  readonly fileLink: RegExp | undefined;
  readonly math: boolean;
  readonly fileEmbedLabel?: ((href: string, standalone: boolean) => string | null) | undefined;
}

export interface NativeMarkdown {
  readonly markdown: string;
  readonly fileHrefs: ReadonlySet<string>;
}

const NO_FILE_HREFS: ReadonlySet<string> = new Set();

/**
 * The Markdown the native renderer draws, from one pass over all of `markdown`. A block of a
 * longer document passes that document's file link checks.
 */
export function wholeNativeMarkdown(
  markdown: string,
  { fileLink, math, fileEmbedLabel }: NativeMarkdownOptions,
  documentChecks?: FileLinkChecks,
): NativeMarkdown {
  if (!fileLink || !fileEmbedLabel) {
    const rendered = markdownForNativeRendering(markdown, fileLink, documentChecks);
    return { markdown: markdownWithTextDirection(rendered, math), fileHrefs: NO_FILE_HREFS };
  }
  const content = markdownWithInlineFileLinks(
    markdownForNativeParsing(markdown),
    fileLink,
    documentChecks,
  );
  const files = markdownWithFileEmbeds(content, fileEmbedLabel);
  return {
    markdown: markdownWithTextDirection(
      escapeLinkLabelBrackets(markdownWithTableBreaks(files.markdown)),
      math,
    ),
    fileHrefs: files.fileHrefs,
  };
}

function joined(parts: ReadonlyArray<NativeMarkdown>): NativeMarkdown {
  const linked = parts.filter((part) => part.fileHrefs.size > 0);
  return {
    markdown: parts.map((part) => part.markdown).join(""),
    fileHrefs:
      linked.length > 1
        ? new Set(linked.flatMap((part) => [...part.fileHrefs]))
        : (linked[0]?.fileHrefs ?? NO_FILE_HREFS),
  };
}

const checksKey = (checks: FileLinkChecks) => (checks.inlineCode ? 1 : 0) + (checks.prose ? 2 : 0);

/** One result for each set of checks asked for; the document's only change with its file paths. */
function byChecks(prepare: (documentChecks: FileLinkChecks) => NativeMarkdown) {
  const prepared: Array<NativeMarkdown | undefined> = [];
  return (documentChecks: FileLinkChecks) =>
    (prepared[checksKey(documentChecks)] ??= prepare(documentChecks));
}

const TABLE_CELL_BREAK = "&#10;";
const BR_TAG = /<\/?br(?:[\s/](?:[^>"']|"[^"]*"|'[^']*')*)?>/iy;
const HTTP_SCHEME = /https?:\/\//i;

function onlyTableCellBreakRewrites(source: string, html: string): boolean {
  if (html === source) return false;
  let sourceIndex = 0;
  let htmlIndex = 0;
  while (sourceIndex < source.length && htmlIndex < html.length) {
    if (source.charCodeAt(sourceIndex) === html.charCodeAt(htmlIndex)) {
      sourceIndex += 1;
      htmlIndex += 1;
      continue;
    }
    if (!html.startsWith(TABLE_CELL_BREAK, htmlIndex)) return false;
    BR_TAG.lastIndex = sourceIndex;
    if (BR_TAG.exec(source) === null) return false;
    sourceIndex = BR_TAG.lastIndex;
    htmlIndex += TABLE_CELL_BREAK.length;
  }
  return sourceIndex === source.length && htmlIndex === html.length;
}

function foldableBlockHtml(source: string): string | null {
  if (!markdownHasHtml(source)) return source;
  const html = markdownWithHtml(source);
  return onlyTableCellBreakRewrites(source, html) && !markdownHasHtml(html) ? html : null;
}

function streamedNativeMarkdown(options: NativeMarkdownOptions) {
  const { fileLink } = options;
  if (!fileLink) return (markdown: string) => wholeNativeMarkdown(markdown, options);
  const checksOf = (source: string) => {
    const parsed = markdownForNativeParsing(source);
    return fileLinkChecks(
      needsOwnAutolinkParse(parsed) ? markdownWithNativeAutolinks(parsed) : parsed,
      fileLink,
    );
  };
  const fold = createMarkdownBlockFold(
    // Raw HTML can turn into Markdown that reaches other blocks, like a `<p>` before a definition.
    // Table-cell `<br>` tags rewrite strictly to `&#10;`, so they stay inside their block.
    (source) => {
      const html = foldableBlockHtml(source);
      if (html === null) return null;
      const checks = checksOf(html);
      const scriptPunctuation = needsOwnAutolinkParse(html);
      const prepared = byChecks((documentChecks) =>
        wholeNativeMarkdown(html, options, documentChecks),
      );
      return {
        html,
        checks,
        scriptPunctuation,
        plainUrl: !scriptPunctuation && HTTP_SCHEME.test(html),
        // The document's checks only matter to a block where they find what its own did not.
        prepared: (document: FileLinkChecks) =>
          prepared({
            inlineCode: document.inlineCode && !checks.inlineCode,
            prose: document.prose && !checks.prose,
          }),
      };
    },
    (blocks) => {
      // A block that ends inside an HTML tag, which a later block's URL may be an attribute of.
      let opensTag = false;
      for (const { html } of blocks) {
        if (opensTag && mayShareUnfinishedHtmlTag.later(html)) return null;
        opensTag ||= mayShareUnfinishedHtmlTag.earlier(html);
      }
      return {
        empty: blocks.length === 0,
        opensTag,
        scriptPunctuation: blocks.some((block) => block.scriptPunctuation),
        plainUrl: blocks.some((block) => block.plainUrl),
        checks: {
          inlineCode: blocks.some((block) => block.checks.inlineCode),
          prose: blocks.some((block) => block.checks.prose),
        },
        prepared: byChecks((documentChecks) =>
          joined(blocks.map((block) => block.prepared(documentChecks))),
        ),
      };
    },
  );
  return (markdown: string): NativeMarkdown => {
    const blocks = fold(markdown);
    if (blocks === null || blocks.finished.empty) {
      return wholeNativeMarkdown(markdown, options);
    }
    const tailHtml = foldableBlockHtml(blocks.tail);
    if (
      tailHtml === null ||
      (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(tailHtml))
    ) {
      return wholeNativeMarkdown(markdown, options);
    }
    const { finished } = blocks;
    const tailScript = needsOwnAutolinkParse(tailHtml);
    if (
      (finished.scriptPunctuation || tailScript) &&
      (finished.plainUrl || (!tailScript && HTTP_SCHEME.test(tailHtml)))
    ) {
      return wholeNativeMarkdown(markdown, options);
    }
    const found = finished.checks.inlineCode && finished.checks.prose;
    const tailChecks = found ? finished.checks : checksOf(tailHtml);
    const documentChecks = {
      inlineCode: finished.checks.inlineCode || tailChecks.inlineCode,
      prose: finished.checks.prose || tailChecks.prose,
    };
    return joined([
      finished.prepared(documentChecks),
      wholeNativeMarkdown(tailHtml, options, documentChecks),
    ]);
  };
}

// Threads open side by side each have their own embed labels.
const MAX_OPTION_SETS = 8;
const preparers: Array<{
  readonly options: NativeMarkdownOptions;
  readonly prepare: (markdown: string) => NativeMarkdown;
}> = [];

/**
 * `wholeNativeMarkdown`, with the blocks a reply has finished prepared once: while it streams,
 * each update prepares only the block still being written.
 */
export function nativeMarkdown(markdown: string, options: NativeMarkdownOptions): NativeMarkdown {
  let preparer = preparers.find(
    (known) =>
      known.options.fileLink === options.fileLink &&
      known.options.math === options.math &&
      known.options.fileEmbedLabel === options.fileEmbedLabel,
  );
  if (preparer === undefined) {
    if (preparers.length >= MAX_OPTION_SETS) preparers.shift();
    preparer = { options, prepare: streamedNativeMarkdown(options) };
    preparers.push(preparer);
  }
  return preparer.prepare(markdown);
}
