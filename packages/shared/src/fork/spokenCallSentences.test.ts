import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { relabelThreadLinks } from "../threadLinksCopy.ts";
import {
  resolveSpokenCallCutoff,
  splitSpokenCallSentences,
  spokenCallMessageMarkdown,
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

function interruptedAfterSentences(text: string, heardCount: number): string {
  const sentences = splitSpokenCallSentences(text);
  const cutoff = resolveSpokenCallCutoff(text, sentences, heardCount);
  return spokenCallMessageMarkdown({
    status: "interrupted",
    text,
    ...cutoff,
  });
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
