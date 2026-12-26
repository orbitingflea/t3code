import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import {
  resolveChangeRequestMediaUrl,
  withHttpsScheme,
} from "@t3tools/client-runtime/pull-request-references";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import { markdownReferenceDefinitions, parseMarkdownDocument } from "../../lib/markdownDocument";
import { isBotBadgeImage } from "./botBadgeImages";
import {
  pullRequestDescriptionAttachments,
  pullRequestDescriptionContent,
} from "./pullRequestDescriptionContent";

const changeRequest = {
  provider: "github",
  url: "https://github.com/example/tools/pull/42",
};

const resolveUrl = (href: string) =>
  resolveChangeRequestMediaUrl(withHttpsScheme(href), changeRequest);

function fullParseAttachments(markdown: string) {
  return pullRequestDescriptionContent(
    parseMarkdownDocument(markdown),
    splitPullRequestBody(markdown, markdownReferenceDefinitions, resolveUrl),
    mSource,
    resolveUrl,
  ).attachments.filter((attachment) => !isBotBadgeImage(attachment.uri));
}

describe("pullRequestDescriptionAttachments", () => {
  it.each([
    ["plain markdown without media markers", "## Summary\n\n- [x] Verified on Android"],
    ["markdown image", "Before\n\n![Shot](https://example.org/shot.png)"],
    ["html comment before image syntax", "!<!-- -->[Shot](https://example.org/shot.png)"],
    ["standalone media url without markers", "https://example.org/demo.mp4"],
    ["table cell media without markers", "| Preview |\n| --- |\n| https://example.org/demo.mp4 |"],
    ["bot badge filtered out", "![CI](https://img.shields.io/badge/test)"],
  ])("matches full parse for %s", (_label, markdown) => {
    expect(pullRequestDescriptionAttachments(markdown, mSource, resolveUrl)).toEqual(
      fullParseAttachments(markdown),
    );
  });
});
