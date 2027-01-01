import { GFM, parser as markdownParser } from "@lezer/markdown";

import { renderCodexDirectivesForCopy } from "../codexMarkdownDirectives.ts";

const parser = markdownParser.configure(GFM);

/** What a rendered message leaves out. Link and image addresses can be private. */
const NOT_SHOWN = new Set([
  "Image",
  "LinkReference",
  "LinkTitle",
  "LinkLabel",
  "HTMLTag",
  "HTMLBlock",
  "Comment",
  "CommentBlock",
  "ProcessingInstruction",
  "ProcessingInstructionBlock",
  "CodeInfo",
  "TableDelimiter",
  "HorizontalRule",
  "HeaderMark",
  "QuoteMark",
  "LinkMark",
  "EmphasisMark",
  "StrikethroughMark",
  "CodeMark",
]);

/** The text that a reader sees of a Markdown message, without markup or addresses. */
export function markdownVisibleText(source: string): string {
  const markdown = renderCodexDirectivesForCopy(source);
  let text = "";
  let cursor = 0;
  parser.parse(markdown).iterate({
    enter: (node) => {
      if (!NOT_SHOWN.has(node.name)) {
        // An address also shows as an autolink or as the label of a link.
        const before = node.name === "URL" ? node.node.prevSibling : null;
        if (before?.name !== "LinkMark" || markdown[before.from] !== "(") return;
      }
      text += markdown.slice(cursor, node.from);
      cursor = Math.max(cursor, node.to);
      return false;
    },
  });
  return text + markdown.slice(cursor);
}
