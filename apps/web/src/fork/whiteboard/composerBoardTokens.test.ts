import "../../composer-markdown-math";
import {
  collectComposerPromptInlineTokens,
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "@t3tools/client-runtime/composer-editor/mentions";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { describe, expect, it } from "vite-plus/test";

describe("whiteboard composer board:// mention tokens", () => {
  it("preserves a named board reference as an atomic mention", () => {
    const source = "[Area 7](board://r/1,2,3,4)";

    expect(collectComposerPromptInlineTokens(`${source} `)).toEqual([
      {
        type: "mention",
        value: source,
        source,
        start: 0,
        end: source.length,
      },
    ]);
  });

  it("offsets a board reference without preceding whitespace and splits composer segments", () => {
    const source = "[Area 7](board://r/1,2,3,4)";
    const text = `Check ${source} next`;

    expect(collectComposerPromptInlineTokens(text)).toEqual([
      {
        type: "mention",
        value: source,
        source,
        start: 6,
        end: 6 + source.length,
      },
    ]);
    expect(splitPromptIntoComposerSegments(text)).toEqual([
      { type: "text", text: "Check " },
      { type: "mention", path: source, source },
      { type: "text", text: " next" },
    ]);
    expect(selectionTouchesMentionBoundary(text, 5, 6)).toBe(true);
    expect(selectionTouchesMentionBoundary(text, 6 + source.length, 7 + source.length)).toBe(true);
  });

  it("does not chip an incomplete trailing board link and restores trailing space on reopen", () => {
    const source = "[Area 7](board://r/1,2,3,4)";

    expect(collectComposerPromptInlineTokens(source)).toEqual([]);
    expect(restoreTrailingTokenSpace(source, collectComposerPromptInlineTokens)).toBe(`${source} `);
  });

  it("keeps board tokens atomic over nested @mention or $skill syntax in the label", () => {
    const source = "[Area @foo $bar baz](board://r/1,2,3,4)";

    expect(collectComposerPromptInlineTokens(`${source} `)).toEqual([
      {
        type: "mention",
        value: source,
        source,
        start: 0,
        end: source.length,
      },
    ]);
  });

  it("leaves board references inside TeX formulas as literal math text", () => {
    const text = "see $[Area 7](board://r/1,2,3,4) $ end";

    expect(collectComposerPromptInlineTokens(text)).toEqual([]);
  });
});
