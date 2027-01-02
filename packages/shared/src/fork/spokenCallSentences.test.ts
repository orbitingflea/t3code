import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { formatAssistantCitationHref } from "../assistantCitations.ts";
import { relabelThreadLinks } from "../threadLinksCopy.ts";
import {
  resolveSpokenCallCutoff,
  splitSpokenCallSentences,
  spokenCallMessageMarkdown,
  type SpokenCallMessageMarkdownOptions,
} from "./spokenCallSentences.ts";

const mdastParser = unified().use(remarkParse).use(remarkGfm);

function parseMdast(markdown: string): Root {
  return mdastParser.parse(markdown);
}

function mdastText(node: Nodes): string {
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(mdastText).join("");
  return "";
}

function interruptedAfterSentences(
  text: string,
  heardCount: number,
  options?: SpokenCallMessageMarkdownOptions,
): string {
  const sentences = splitSpokenCallSentences(text);
  const cutoff = resolveSpokenCallCutoff(text, sentences, heardCount);
  return spokenCallMessageMarkdown(
    {
      status: "interrupted",
      text,
      ...cutoff,
    },
    options,
  );
}

describe("spokenCallMessageMarkdown", () => {
  it("places cutoff after links so thread link label replacement preserves the marker", () => {
    const text = "See [First. Second](t3-thread://v2/env-1/thread-1) next.";
    const markdown = interruptedAfterSentences(text, 1);

    expect(markdown).toBe(
      "See [First. Second](t3-thread://v2/env-1/thread-1) [Stopped here] next.",
    );

    const relabeled = relabelThreadLinks(markdown, EnvironmentId.make("env-1"), () => "Live Title");
    expect(relabeled).toBe("See [Live Title](t3-thread://v2/env-1/thread-1) [Stopped here] next.");
  });

  it("handles CJK sentence breaks, reference links, and emphasis wrapping links", () => {
    const cjkLink = "[第一句。第二句](t3-thread://v2/env-1/thread-1) 后续。";
    expect(interruptedAfterSentences(cjkLink, 1)).toBe(
      "[第一句。第二句](t3-thread://v2/env-1/thread-1) [Stopped here] 后续。",
    );

    const boldLink = "**[First. Second](t3-thread://v2/env-1/thread-1)**";
    expect(interruptedAfterSentences(boldLink, 1)).toBe(
      "**[First. Second](t3-thread://v2/env-1/thread-1) [Stopped here]**",
    );

    const refLink = "Check [First. Second][ref] next.\n\n[ref]: t3-thread://v2/env-1/thread-1";
    expect(interruptedAfterSentences(refLink, 1)).toBe(
      "Check [First. Second][ref] [Stopped here] next.\n\n[ref]: t3-thread://v2/env-1/thread-1",
    );

    const shortcutRef =
      "Check [First. Second] next.\n\n[First. Second]: t3-thread://v2/env-1/thread-1";
    expect(interruptedAfterSentences(shortcutRef, 1)).toBe(
      "Check [First. Second] [Stopped here] next.\n\n[First. Second]: t3-thread://v2/env-1/thread-1",
    );

    const plainBrackets = "[First. Second] next.";
    expect(interruptedAfterSentences(plainBrackets, 1)).toBe(
      "[First. [Stopped here] Second] next.",
    );
  });

  it("keeps cutoff inside ordinary link labels while protecting thread links and reference keys", () => {
    const ordinaryInline = "See [First. Second](https://example.com) next.";
    const inlineResult = interruptedAfterSentences(ordinaryInline, 1);
    expect(inlineResult).toBe("See [First. [Stopped here] Second](https://example.com) next.");
    const inlineAst = parseMdast(inlineResult);
    expect(inlineAst.children[0]?.type).toBe("paragraph");
    if (inlineAst.children[0]?.type === "paragraph") {
      const link = inlineAst.children[0].children.find((child) => child.type === "link");
      expect(link).toMatchObject({ type: "link", url: "https://example.com" });
      expect(link && mdastText(link)).toBe("First. [Stopped here] Second");
    }

    const ordinaryFullRef = "Check [First. Second][docs] next.\n\n[docs]: https://example.com";
    const fullRefResult = interruptedAfterSentences(ordinaryFullRef, 1);
    expect(fullRefResult).toBe(
      "Check [First. [Stopped here] Second][docs] next.\n\n[docs]: https://example.com",
    );

    const ordinaryShortcutRef =
      "Check [First. Second] next.\n\n[First. Second]: https://example.com";
    expect(interruptedAfterSentences(ordinaryShortcutRef, 1)).toBe(
      "Check [First. Second] [Stopped here] next.\n\n[First. Second]: https://example.com",
    );

    const ordinaryCollapsedRef =
      "Check [First. Second][] next.\n\n[First. Second]: https://example.com";
    expect(interruptedAfterSentences(ordinaryCollapsedRef, 1)).toBe(
      "Check [First. Second][] [Stopped here] next.\n\n[First. Second]: https://example.com",
    );

    const titleCutoff = 'See [Label](https://example.com "First. Second") next.';
    expect(interruptedAfterSentences(titleCutoff, 1)).toBe(
      'See [Label](https://example.com "First. Second") [Stopped here] next.',
    );

    const collidingRefDef =
      "See [First. Second](https://example.com) next.\n\n[stopped here]: https://other.example";
    expect(interruptedAfterSentences(collidingRefDef, 1)).toBe(
      "See [First. Second](https://example.com) [Stopped here] next.\n\n[stopped here]: https://other.example",
    );

    const selfHostedThreadLink =
      "See [First. Second](https://selfhosted.example/threads/env-1/thread-1) next.";
    expect(interruptedAfterSentences(selfHostedThreadLink, 1)).toBe(
      "See [First. [Stopped here] Second](https://selfhosted.example/threads/env-1/thread-1) next.",
    );
    expect(
      interruptedAfterSentences(selfHostedThreadLink, 1, {
        appOrigins: ["https://selfhosted.example"],
      }),
    ).toBe(
      "See [First. Second](https://selfhosted.example/threads/env-1/thread-1) [Stopped here] next.",
    );

    const entityEncodedHostedLink =
      "See [First. Second](https://app.t3.codes/threads/env-1/thread&#45;1) next.";
    expect(interruptedAfterSentences(entityEncodedHostedLink, 1)).toBe(
      "See [First. Second](https://app.t3.codes/threads/env-1/thread&#45;1) [Stopped here] next.",
    );

    const unrelatedForumThread =
      "See [First. Second](https://forum.example/threads/help/123) next.";
    expect(interruptedAfterSentences(unrelatedForumThread, 1)).toBe(
      "See [First. [Stopped here] Second](https://forum.example/threads/help/123) next.",
    );

    const nbspPrefixedThreadLink = "See [First. Second](\u00A0t3-thread://v2/env-1/thread-1) next.";
    expect(interruptedAfterSentences(nbspPrefixedThreadLink, 1)).toBe(
      "See [First. [Stopped here] Second](\u00A0t3-thread://v2/env-1/thread-1) next.",
    );

    const citationHref = formatAssistantCitationHref({
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
      text: "quoted text",
      start: 0,
      end: 11,
      prefix: "",
      suffix: "",
    });
    const validCitationLink = `See [First. Second](${citationHref}) next.`;
    expect(interruptedAfterSentences(validCitationLink, 1)).toBe(
      `See [First. Second](${citationHref}) [Stopped here] next.`,
    );

    const invalidCitationLink = "See [First. Second](t3-citation://v1/bad) next.";
    expect(interruptedAfterSentences(invalidCitationLink, 1)).toBe(
      "See [First. [Stopped here] Second](t3-citation://v1/bad) next.",
    );
  });

  it("preserves backslash hard breaks inside ordinary link labels", () => {
    const lfBreak = "See [First.\\\nSecond](https://example.com) next.";
    const lfResult = interruptedAfterSentences(lfBreak, 1);
    expect(lfResult).toBe("See [First. [Stopped here]\\\nSecond](https://example.com) next.");
    const lfAst = parseMdast(lfResult);
    expect(lfAst.children[0]?.type).toBe("paragraph");
    if (lfAst.children[0]?.type === "paragraph") {
      const link = lfAst.children[0].children.find((child) => child.type === "link");
      expect(link?.type).toBe("link");
      if (link?.type === "link") {
        expect(link.children.map((child) => child.type)).toEqual(["text", "break", "text"]);
        expect(mdastText(link.children[0]!)).toBe("First. [Stopped here]");
        expect(mdastText(link.children[2]!)).toBe("Second");
      }
    }

    const crlfBreak = "See [First.\\\r\nSecond](https://example.com) next.";
    const crlfResult = interruptedAfterSentences(crlfBreak, 1);
    expect(crlfResult).toBe("See [First. [Stopped here]\\\r\nSecond](https://example.com) next.");
    const crlfAst = parseMdast(crlfResult);
    if (crlfAst.children[0]?.type === "paragraph") {
      const link = crlfAst.children[0].children.find((child) => child.type === "link");
      expect(link?.type).toBe("link");
      if (link?.type === "link") {
        expect(link.children.map((child) => child.type)).toEqual(["text", "break", "text"]);
      }
    }

    const quotedBreak = "> [First.\\\n> Second](https://example.com) next.";
    expect(interruptedAfterSentences(quotedBreak, 1)).toBe(
      "> [First. [Stopped here]\\\n> Second](https://example.com) next.",
    );

    const escapedBackslash = "See [First.\\\\\nSecond](https://example.com) next.";
    expect(interruptedAfterSentences(escapedBackslash, 1)).toBe(
      "See [First.\\\\ [Stopped here]\nSecond](https://example.com) next.",
    );

    const escapedThenBreak = "See [First.\\\\\\\nSecond](https://example.com) next.";
    expect(interruptedAfterSentences(escapedThenBreak, 1)).toBe(
      "See [First.\\\\ [Stopped here]\\\nSecond](https://example.com) next.",
    );
  });

  it("preserves opening code fences in ordered and nested lists", () => {
    const ordered = "1. ```ts\n   const a = 1;\n   ```\n   After code.";
    const orderedResult = interruptedAfterSentences(ordered, 1);
    expect(orderedResult).toBe(
      "1. [Stopped here]\n\n   ```ts\n   const a = 1;\n   ```\n   After code.",
    );
    const orderedAst = parseMdast(orderedResult);
    expect(orderedAst.children).toHaveLength(1);
    expect(orderedAst.children[0]?.type).toBe("list");
    if (orderedAst.children[0]?.type === "list") {
      expect(orderedAst.children[0].children).toHaveLength(1);
      const item = orderedAst.children[0].children[0]!;
      expect(item.children.map((child) => child.type)).toEqual(["paragraph", "code", "paragraph"]);
      expect(item.children[1]).toMatchObject({ type: "code", lang: "ts", value: "const a = 1;" });
      expect(mdastText(item.children[2]!)).toBe("After code.");
    }

    const nested = "- - ```ts\n    const a = 1;\n    ```\n    After code.";
    const nestedResult = interruptedAfterSentences(nested, 1);
    expect(nestedResult).toBe(
      "- - [Stopped here]\n\n    ```ts\n    const a = 1;\n    ```\n    After code.",
    );
    const nestedAst = parseMdast(nestedResult);
    expect(nestedAst.children).toHaveLength(1);
    expect(nestedAst.children[0]?.type).toBe("list");
    if (nestedAst.children[0]?.type === "list") {
      expect(nestedAst.children[0].children).toHaveLength(1);
      const innerList = nestedAst.children[0].children[0]?.children[0];
      expect(innerList?.type).toBe("list");
      if (innerList?.type === "list") {
        expect(innerList.children).toHaveLength(1);
        expect(innerList.children[0]!.children.map((child) => child.type)).toEqual([
          "paragraph",
          "code",
          "paragraph",
        ]);
      }
    }

    const orderedNested = "1. - ```ts\n     const a = 1;\n     ```\n     After code.";
    const orderedNestedResult = interruptedAfterSentences(orderedNested, 1);
    expect(orderedNestedResult).toBe(
      "1. - [Stopped here]\n\n     ```ts\n     const a = 1;\n     ```\n     After code.",
    );
    const orderedNestedAst = parseMdast(orderedNestedResult);
    expect(orderedNestedAst.children).toHaveLength(1);
    if (orderedNestedAst.children[0]?.type === "list") {
      const innerList = orderedNestedAst.children[0].children[0]?.children[0];
      expect(innerList?.type).toBe("list");
      if (innerList?.type === "list") {
        expect(innerList.children).toHaveLength(1);
        expect(innerList.children[0]!.children.map((child) => child.type)).toEqual([
          "paragraph",
          "code",
          "paragraph",
        ]);
      }
    }

    const tightBlockquoteFence = "1. >~~~ts\n   >const a = 1;\n   >~~~\n   >After code.";
    const tightResult = interruptedAfterSentences(tightBlockquoteFence, 1);
    expect(tightResult).toBe(
      "1. >[Stopped here]\n   >\n   >~~~ts\n   >const a = 1;\n   >~~~\n   >After code.",
    );
    const tightAst = parseMdast(tightResult);
    expect(tightAst.children).toHaveLength(1);
    expect(tightAst.children[0]?.type).toBe("list");
  });

  it("keeps closing and opening code fences valid when playback stops on a fence line", () => {
    const text = "```ts\nconst a = 1;\n```\nAfter code.";
    const afterClosing = interruptedAfterSentences(text, 3);
    expect(afterClosing).toBe("```ts\nconst a = 1;\n```\n\n[Stopped here]\n\nAfter code.");

    const ast = parseMdast(afterClosing);
    expect(ast.children.map((child) => child.type)).toEqual(["code", "paragraph", "paragraph"]);
    expect(ast.children[0]).toMatchObject({ type: "code", lang: "ts", value: "const a = 1;" });
    expect(mdastText(ast.children[1]!)).toBe("[Stopped here]");
    expect(mdastText(ast.children[2]!)).toBe("After code.");

    const afterOpening = interruptedAfterSentences(text, 1);
    expect(afterOpening).toBe("[Stopped here]\n\n```ts\nconst a = 1;\n```\nAfter code.");
    const openingAst = parseMdast(afterOpening);
    expect(openingAst.children[0]?.type).toBe("paragraph");
    expect(mdastText(openingAst.children[0]!)).toBe("[Stopped here]");
    expect(openingAst.children[1]).toMatchObject({
      type: "code",
      lang: "ts",
      value: "const a = 1;",
    });
  });

  it("preserves blockquote and list containers around closing code fences", () => {
    const quoted = "> ```ts\n> const a = 1;\n> ```\n> After code.";
    const quotedResult = interruptedAfterSentences(quoted, 3);
    expect(quotedResult).toBe(
      "> ```ts\n> const a = 1;\n> ```\n>\n> [Stopped here]\n>\n> After code.",
    );
    const quotedAst = parseMdast(quotedResult);
    expect(quotedAst.children).toHaveLength(1);
    expect(quotedAst.children[0]?.type).toBe("blockquote");

    const listed = "- ```ts\n  const a = 1;\n  ```\n  After code.";
    const listedResult = interruptedAfterSentences(listed, 3);
    expect(listedResult).toBe(
      "- ```ts\n  const a = 1;\n  ```\n\n  [Stopped here]\n\n  After code.",
    );
    const listedAst = parseMdast(listedResult);
    expect(listedAst.children).toHaveLength(1);
    expect(listedAst.children[0]?.type).toBe("list");
  });

  it("keeps the cutoff marker inside a visible table cell when a row ends in a pipe", () => {
    const text = "| Name | Value |\n| --- | --- |\n| Alpha | One |\n| Beta | Two |";

    const afterRow = interruptedAfterSentences(text, 3);
    expect(afterRow).toBe(
      "| Name | Value |\n| --- | --- |\n| Alpha | One [Stopped here] |\n| Beta | Two |",
    );

    const ast = parseMdast(afterRow);
    expect(ast.children).toHaveLength(1);
    const table = ast.children[0]!;
    expect(table.type).toBe("table");
    if (table.type === "table") {
      expect(table.children).toHaveLength(3);
      expect(table.children[1]?.children).toHaveLength(2);
      expect(mdastText(table.children[1]!.children[1]!)).toBe("One [Stopped here]");
      expect(mdastText(table.children[2]!.children[0]!)).toBe("Beta");
    }

    const afterDelimiter = interruptedAfterSentences(text, 2);
    expect(afterDelimiter).toBe(
      "| Name | Value [Stopped here] |\n| --- | --- |\n| Alpha | One |\n| Beta | Two |",
    );
    expect(parseMdast(afterDelimiter).children[0]?.type).toBe("table");

    const escapedPipe = "| Name | Value |\n| --- | --- |\n| Alpha | One\\|\n| Beta | Two |";
    expect(interruptedAfterSentences(escapedPipe, 3)).toBe(
      "| Name | Value |\n| --- | --- |\n| Alpha | One\\| [Stopped here]\n| Beta | Two |",
    );
  });

  it("preserves existing behavior for completed, unheard, and emphasis cutoffs", () => {
    expect(
      spokenCallMessageMarkdown({
        status: "completed",
        text: "**All done.**",
        heardCount: 1,
        totalSentences: 1,
        cutoffCharIndex: 13,
      }),
    ).toBe("**All done.**");

    expect(interruptedAfterSentences("1. Never heard", 0)).toBe("[Stopped here]\n\n1. Never heard");

    expect(
      spokenCallMessageMarkdown({
        status: "interrupted",
        text: "- **第一句。**\n- Second",
        heardCount: 1,
        totalSentences: 2,
        cutoffCharIndex: 8,
      }),
    ).toBe("- **第一句。 [Stopped here]**\n- Second");
  });
});
