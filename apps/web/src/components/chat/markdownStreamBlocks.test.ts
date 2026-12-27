import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import { rehypeSpeechOffsets } from "~/speech/rehypeSpeechOffsets";
import {
  splitMarkdownBlocks,
  splitMarkdownStreamBlocks,
} from "@t3tools/shared/markdownStreamBlocks";

const addSpeechOffsets = rehypeSpeechOffsets();

// Whitespace between top-level blocks collapses in the rendered message.
const renderMarkdown = (source: string, math = false, offset = 0) => {
  const tree = wordsHast(source, {
    math,
    breaks: false,
    escapeHtml: false,
    insights: source.includes("★ Insight"),
    extensions: {},
  });
  addSpeechOffsets(tree, offset);
  return toHtml(tree).replace(/>\s+</g, "><").trim();
};

const renderBlocks = (blocks: ReadonlyArray<string>, math = false) => {
  let offset = 0;
  return blocks
    .map((block) => {
      const rendered = renderMarkdown(block, math, offset);
      offset += block.length;
      return rendered;
    })
    .join("");
};

const html = (source: string) => renderMarkdown(source);

// The fence opens after the second block; the HTML in it is code.
const fencedHtmlAfterTwoBlocks = [
  "If x < y, continue.\n\nSelect this paragraph.\n\n```html\n<div>\n\n</div>\n```\n\nDone.",
  '## Edit `file`\n\nIntro\n\n```html\n<div id="edit-file">\n```\n\n[back](#edit-file)',
];

const punctuatedHeadings = [
  "Step 1: Install",
  "Edit `markdown-stream.ts` and **wordsHast**",
<<<<<<< origin/main
  "Fix parse_config and MAX_RETRY_COUNT",
  "Check apps/web/src/http.ts:42",
  "Update [ChatMarkdown.tsx](apps/web/src/components/ChatMarkdown.tsx:42)",
  "Update [`parse_config`](packages/shared/src/config.ts:10)",
  "Fix _italic_ and __init__.py",
  "Fix `Array<string>` and x < y",
  "[WIP] Fix A & B ($HOME)!",
=======
  "Move `src/a.ts:42` to `@scope/name`",
>>>>>>> upstream/main
];

describe("splitMarkdownBlocks", () => {
  it.each([
    "# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).",
    "## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)",
    "- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.",
    "1. first\n\n2. second\n\nText\n\n3) restarted",
    "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend",
    "> quote\n\n> another quote\n\n> [!NOTE]\n> alert",
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.",
    "para\n\n    indented code\n\nnext",
    "Setext\n===\n\nnext\n---\n\n- [ ] task\n- [x] done",
    "intro\n\n★ Insight ─────\nfirst\n\n```\n─────\n```\n\n- point\n─────\n\nafter\n\n`★ Insight ─────`\nsecond\n`─────`\n\nend",
    "\\[\nx\n\ny\n\\]",
    "> quote\n★ Insight ───\n\n  ★ Insight ───\n───\n\noutside",
    "Note: <details><summary>More</summary>\n\nBody</details>",
    "See <DIV\nclass=x>\n\ninside",
    "Hi <center>x\n\nb</center> c",
    "See \\\\`a` <details>x `b`\n\nbody</details>",
    "See \\``a` <details>x `b`\n\nbody</details>",
    "Look at `foo\nbar` <details><summary>More</summary> `baz`\n\nHidden body</details>",
    "a ` b\nUse `<details>` x\n\nbody</details>",
    "## `foo`\n\ntext\n\n## **foo**\n\n[back](#foo-1)",
    "## Edit `file`\n\nUse <a\n    >word\n\nmore \\<a> here</a>",
    '## `foo`\n\nSee <a id="foo">x</a>\n\n[foo](#foo)',
    'See <a id="foo">x</a>\n\n## `foo`\n\n[foo](#foo)',
    '## Foo\n\nSee <a id="foo">x</a>\n\n[foo](#foo)',
    'See <a id="foo">x</a>\n\n## Foo\n\n[foo](#foo)',
    "## Foo\n\nSee <span ID='foo'>x</span>\n\n[foo](#foo)",
    "## Foo\n\nSee <span id=foo>x</span>\n\n[foo](#foo)",
    '## Foo\n\nSee <a\n  id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\nSee <a title="a > b" id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\nLook at `a\nb` <span id="foo">x</span> `c`\n\n[foo](#foo)',
    '## Foo\n\n> See <a\n> id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\n> See <a\n>id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\n> > See <a\n> > id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\n- > See <a\n  > id="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\nSee <a id\n="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\nSee <a id \n  ="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\n> See <a id\n> ="foo">x</a>\n\n[foo](#foo)',
    '## Foo\n\nIntro\n\n- > See <a id\n  > ="foo">x</a>\n\n[foo](#foo)',
    ...fencedHtmlAfterTwoBlocks,
    "## Install\n\n[Plugin](#install-1)\n\n- First line\nsecond line\n\n  ```sh\n  bun install\n\t```\n  ## Install",
    "## Install\n\n[Plugin](#install-1)\n\n- ```sh\n  bun install\n  ```\n  <h3>Install</h3>",
    "## Install\n\n[Plugin](#install-1)\n\n- item\n\n    ```sh\n    bun install\n  ```\n  <h3>Install</h3>",
    '## `foo`\n\ntext\n\n```html\n<p>\n```\n\n<a id="foo">x</a>\n\n[foo](#foo)',
    "- item\n\n  ```html\n  <p>\n<details>\n\nbody\n\n</details>",
    "★ Insight ───\n```html\n<details>\n\nbody\n```\n───\n\nafter",
    "## Review\n\nIntro\n\n- one\n- two\n-  \n\n- three\n-\n---",
    "## Fix parse_config\n\n## Fix parse_config\n\n[second](#fix-parse_config-1)",
    "## Fix _italic_\n\n## Fix italic\n\n[second](#fix-italic-1)",
    "## Fix __init__.py\n\n## Fix init.py\n\n[second](#fix-initpy-1)",
    "## Check [ChatMarkdown.tsx](apps/web/src/components/ChatMarkdown.tsx:42)\n\n## Check ChatMarkdown.tsx\n\n[second](#check-chatmarkdowntsx-1)",
    "## Fix [a _b_ c](https://example.com)\n\n## Fix a b c\n\n[second](#fix-a-b-c-1)",
    "## Fix Array<string>\n\n## Fix Array\n\n[second](#fix-array-1)",
    "## Fix `parse_config.ts`\n\nReturns `Array<string>` when x < y.\n\nDone.",
    "Intro.\n\n$$\na\n\nb\n$$\n\nOutro.",
    "Intro.\n\n\\[\nx\n\ny\n\\]\n\nOutro.",
    "Intro.\n\n$$\na\n\\$$\nb\n$$\n\nOutro.",
    "Intro.\n\n$$\na\n\nb\n$$\n---\n\nOutro.",
    "## Foo\n\n$$\n## Foo\n$$\n\nOutro.",
    "Intro.\n\n$$\n```\n$$\n\nOutro.",
    '## Foo\n\n$$\n<a id="foo">x</a>\n$$\n\nOutro.',
    "Intro.\n\n- item\n  $$\n  a\n\n$$\nx\n\ny\n$$\n\nOutro.",
  ])("renders each block as the whole text renders it, at every streamed prefix: %j", (text) => {
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      const blocks = splitMarkdownBlocks(source) ?? [source];
      expect(blocks.join("")).toBe(source);
      expect(renderBlocks(blocks, false)).toBe(html(source));
      expect(renderBlocks(blocks, true)).toBe(renderMarkdown(source, true));
    }
  });

  it.each(punctuatedHeadings)("keeps splitting headings with prose punctuation: %s", (heading) => {
    expect(splitMarkdownBlocks(`## ${heading}\n\nStop when a < b.`)).toEqual([
      `## ${heading}\n\n`,
      "Stop when a < b.",
    ]);
  });

  it("splits only between closed blocks", () => {
    expect(splitMarkdownBlocks("a\n\n```\nb\n\nc\n```\n\n- d\n\n- e\n\nf")).toEqual([
      "a\n\n",
      "```\nb\n\nc\n```\n\n- d\n\n- e\n\n",
      "f",
    ]);
    expect(splitMarkdownBlocks("a\n\n---\n\nb")).toEqual(["a\n\n", "---\n\n", "b"]);
    expect(splitMarkdownBlocks("Use `<details>`\n\nb")).toEqual(["Use `<details>`\n\n", "b"]);
  });

  it("keeps display math fences together while splitting surrounding blocks", () => {
    expect(splitMarkdownBlocks("$$\na\n\nb\n$$")).toEqual(["$$\na\n\nb\n$$"]);
    expect(splitMarkdownBlocks("Intro.\n\n$$\na\n\nb\n$$\n\nOutro.")).toEqual([
      "Intro.\n\n",
      "$$\na\n\nb\n$$\n\n",
      "Outro.",
    ]);
    expect(splitMarkdownBlocks("Intro.\n\n\\[\nx\n\ny\n\\]\n\nOutro.")).toEqual([
      "Intro.\n\n",
      "\\[\nx\n\ny\n\\]\n\n",
      "Outro.",
    ]);
    expect(splitMarkdownBlocks("Intro.\n\n$$a + b$$\n\nOutro.")).toEqual([
      "Intro.\n\n",
      "$$a + b$$\n\n",
      "Outro.",
    ]);
    expect(splitMarkdownBlocks("Intro.\n\n$$\na\n\nb")).toEqual(["Intro.\n\n", "$$\na\n\nb"]);
    expect(splitMarkdownBlocks("Intro.\n\n```tex\n$$\na\n\nb\n$$\n```\n\nOutro.")).toEqual([
      "Intro.\n\n",
      "```tex\n$$\na\n\nb\n$$\n```\n\n",
      "Outro.",
    ]);
  });

  it("keeps tab-indented HTML in a sibling item's code block", () => {
    const list =
      "- Step 1\n\n    ```sh\n    bun install\n    ```\n\n- Step 2\n\n  ```\n\t<div>\n  ```";
    expect(splitMarkdownBlocks("Intro.\n\nRead this.\n\n" + list)?.[0]).toBe("Intro.\n\n");
  });

  it("keeps splitting when a later chunk resumes from the last finished block", () => {
    splitMarkdownBlocks("# One\n\n## Two\n\n");
    const first = splitMarkdownStreamBlocks("# One\n\n## Two\n\nPara");
    const second = splitMarkdownStreamBlocks("# One\n\n## Two\n\nParagraph continues");
    expect(first).toEqual({
      finished: ["# One\n\n", "## Two\n\n"],
      finishedLength: "# One\n\n## Two\n\n".length,
      tail: "Para",
    });
    expect(second?.finished).toBe(first?.finished);
    expect(second?.finishedLength).toBe(first?.finishedLength);
    expect(second?.tail).toBe("Paragraph continues");
    expect(splitMarkdownBlocks("# One\n\n## Two\n\nPara")).toEqual([
      "# One\n\n",
      "## Two\n\n",
      "Para",
    ]);
  });

  it("keeps earlier blocks split while an empty dash item streams in", () => {
    const intro = "## Review notes\n\n";
    const paragraph = "Preserve this sentence.\n\n";
    const list = "Steps.\n\n- Review settings.\n";
    for (const marker of ["-", "- ", "-\t"]) {
      expect(splitMarkdownBlocks(intro + paragraph + list + marker)).toEqual([
        intro,
        paragraph,
        list + marker,
      ]);
    }
    expect(splitMarkdownBlocks('## Name\n\n- <a id="name">Name</a>\n-')).toBeNull();
  });

  it.each(fencedHtmlAfterTwoBlocks)(
    "keeps earlier blocks split while HTML streams into a code fence: %j",
    (text) => {
      const fenceStart = text.indexOf("```");
      const finished = splitMarkdownBlocks(text.slice(0, fenceStart));
      expect(finished).toHaveLength(2);
      for (let end = fenceStart + 1; end <= text.length; end++) {
        expect(splitMarkdownBlocks(text.slice(0, end))?.slice(0, 2)).toEqual(finished);
      }
    },
  );

  it.each([
    "[ref]\n\n[ref]: /later",
    "<details>\n\nbody\n\n</details>",
    ":::note\n\nbody\n\n:::",
    "Note[^1]\n\n[^1]: Footnote.",
    "## Fix [foo](a.ts)\n\n## Fix foo",
    "## Fix _foo_\n\n## Fix foo",
  ])("keeps text with document-wide syntax whole: %j", (text) => {
    expect(splitMarkdownBlocks(text)).toBeNull();
  });

  it.each([
    "When x < y and Array<string>, continue.\n\n",
    'Use `<span id="title">x</span>` here.\n\n',
    'See <span data-id="title">x</span> here.\n\n',
    'See <a data-id\n="title">x</a> here.\n\n',
    'See <a id\nfoo="bar">x</a> here.\n\n',
    "See <a id\n  >x</a> here.\n\n",
    'See <a href="https://example.com?id=title">link</a> here.\n\n',
    "See <https://example.com/id=title>\n\n",
    '    <a id="title">\n\n',
  ])("keeps splitting headings when no raw HTML id can renumber them: %j", (middle) => {
    expect(splitMarkdownBlocks(`## Title\n\n${middle}Done.`)?.at(-1)).toBe("Done.");
    expect(splitMarkdownBlocks(`## Edit \`title.ts\`\n\n${middle}Done.`)?.at(-1)).toBe("Done.");
  });
});
