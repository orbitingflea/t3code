import { mayShareUnfinishedHtmlTag } from "@t3tools/shared/markdownNativeAutolinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import { markdownHasHtml, parseMarkdownDocument, type MarkdownNode } from "./markdownDocument";

function imageSources(markdown: string, sources = new Set<string>()): string[] {
  const visit = (node: MarkdownNode) => {
    if (node.type === "image") sources.add(node.url);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parseMarkdownDocument(markdown));
  return [...sources];
}

const foldImages = createMarkdownBlockFold(
  (source) => {
    if (markdownHasHtml(source)) return null;
    return { source, urls: source.includes("![") ? imageSources(source) : [] };
  },
  (blocks) => {
    if (blocks.length === 0) return null;
    let opensTag = false;
    const urls = new Set<string>();
    for (const block of blocks) {
      if (opensTag && mayShareUnfinishedHtmlTag.later(block.source)) return null;
      opensTag ||= mayShareUnfinishedHtmlTag.earlier(block.source);
      for (const url of block.urls) urls.add(url);
    }
    return { opensTag, urls };
  },
);

export function markdownImageSources(markdown: string): string[] {
  if (!markdown.includes("![") && !/<img[\s>]/i.test(markdown)) return [];
  const blocks = foldImages(markdown);
  if (
    blocks === null ||
    (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(blocks.tail)) ||
    markdownHasHtml(blocks.tail)
  ) {
    return imageSources(markdown);
  }
  return blocks.tail.includes("![")
    ? imageSources(blocks.tail, new Set(blocks.finished.urls))
    : [...blocks.finished.urls];
}
