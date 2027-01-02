import { markdownWithWholeDisplayMath } from "@t3tools/shared/markdownDisplayMath";
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
import { escapeLinkLabelBrackets } from "@t3tools/shared/markdownMath";
import {
  mayShareUnfinishedHtmlTag,
  needsOwnAutolinkParse,
=======
import {
  markdownWithInertLinkLabels,
  mayShareUnfinishedHtmlTag,
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
} from "@t3tools/shared/markdownNativeAutolinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import {
  type FileLinkChecks,
  fileLinkChecks,
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithTableBreakHtml,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "./markdownDocument";
import { resolveMarkdownLinkPresentation } from "./markdownLinks";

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

const canOpenLink = (href: string) => resolveMarkdownLinkPresentation(href).href !== null;

/** After file detection, which skips the paths inside a link's label. */
const finished = (markdown: string, math: boolean) =>
  markdownWithTextDirection(markdownWithInertLinkLabels(markdown, canOpenLink, math), math);

/**
 * The Markdown the native renderer draws, from one pass over all of `markdown`. A block of a
 * longer document passes that document's file link checks.
 */
export function wholeNativeMarkdown(
  source: string,
  { fileLink, math, fileEmbedLabel }: NativeMarkdownOptions,
  documentChecks?: FileLinkChecks,
): NativeMarkdown {
  const markdown = math ? markdownWithWholeDisplayMath(source, true) : source;
  if (!fileLink || !fileEmbedLabel) {
    const rendered = markdownForNativeRendering(markdown, fileLink, documentChecks);
    return { markdown: finished(rendered, math), fileHrefs: NO_FILE_HREFS };
  }
  const content = markdownWithInlineFileLinks(
    markdownForNativeParsing(markdown),
    fileLink,
    documentChecks,
  );
  const files = markdownWithFileEmbeds(content, fileEmbedLabel);
  return {
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
    markdown: markdownWithTextDirection(
      escapeLinkLabelBrackets(markdownWithTableBreaks(files.markdown)),
      math,
    ),
=======
    markdown: finished(markdownWithTableBreaks(files.markdown), math),
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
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

const HTTP_SCHEME = /https?:\/\//i;

function streamedNativeMarkdown(options: NativeMarkdownOptions) {
  const { fileLink } = options;
  if (!fileLink) return (markdown: string) => wholeNativeMarkdown(markdown, options);
  const checksOf = (source: string) => fileLinkChecks(markdownForNativeParsing(source), fileLink);
  const fold = createMarkdownBlockFold(
    // Raw HTML can turn into Markdown that reaches other blocks, like a `<p>` before a definition.
    // Table-cell `<br>` tags rewrite strictly to `&#10;`, so they stay inside their block.
    (source) => {
      const html = markdownWithTableBreakHtml(source);
      if (html === null) return null;
      const checks = checksOf(html);
      const prepared = byChecks((documentChecks) =>
        wholeNativeMarkdown(html, options, documentChecks),
      );
      return {
        html,
        hasTableBreak: html !== source,
        scriptPunctuation: needsOwnAutolinkParse(html),
        hasHttpUrl: HTTP_SCHEME.test(html),
        checks,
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
        hasTableBreak: blocks.some((block) => block.hasTableBreak),
        scriptPunctuation: blocks.some((block) => block.scriptPunctuation),
        hasHttpUrl: blocks.some((block) => block.hasHttpUrl),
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
    const tailHtml = markdownWithTableBreakHtml(blocks.tail);
    if (
      tailHtml === null ||
      (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(tailHtml))
    ) {
      return wholeNativeMarkdown(markdown, options);
    }
    const { finished } = blocks;
    // Script punctuation triggers a whole-document autolink pass before file-link checks.
    if (
      (finished.hasTableBreak || tailHtml !== blocks.tail) &&
      (finished.scriptPunctuation || needsOwnAutolinkParse(tailHtml)) &&
      (finished.hasHttpUrl || HTTP_SCHEME.test(tailHtml))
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
