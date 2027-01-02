import { describe, expect, it } from "vite-plus/test";

import {
  getMobileThemeVariables,
  themeAccentWithContrast,
  themeColorContrastRatio,
  usageLimitBarColors,
} from "./mobileTheme.ts";
import {
  themeCssLoadsRemoteFiles,
  themeCssValueFetches,
  themeCssWithoutDeclarations,
} from "./themeCss.ts";

describe("themeCssValueFetches", () => {
  it.each([
    ["background-image", 'url("https://example.com/a")', true],
    ["background-image", 'url("/api/thing")', true],
    ["background-image", 'image-set("https://example.com/a" 1x)', true],
    // An unparsed value keeps its escapes, so an escaped function name hides in it.
    ["--leak", "u\\72l(https://example.com/a)", true],
    // A no-break space before the scheme makes this a path on the app's own origin.
    ["background-image", 'url("\u00a0data:/../../probe")', true],
    ["background-image", 'url("data:image/png;base64,AA")', false],
    // The url( sits inside a string, so the address after that string is a real remote url().
    ["content", `"url('data:" url("https://evil.example/a") "'"`, true],
    ["--leak", '/* " */ url(https://evil.example/a) /* " */', true],
  ])("%s: %s", (_property, value, fetches) => {
    expect(themeCssValueFetches(value)).toBe(fetches);
  });
});

describe("themeCssLoadsRemoteFiles", () => {
  it.each([
    ['[data-chat-header]::after { content: "@import"; }', false],
    ['@import "x.css";', true],
    ['.a\\" {} @import "x.css"; .b\\" {}', true],
    [".a { background: url(https://example.invalid/x.png); }", true],
  ])("%s", (css, loads) => {
    expect(themeCssLoadsRemoteFiles(css)).toBe(loads);
  });
});

describe("themeCssWithoutDeclarations", () => {
  it.each([
    [
      "a { mask: var(--none, url(https://e.com/k)); mask-size: auto; }",
      [" mask: var(--none, url(https://e.com/k))"],
    ],
    ["a { background: var(--none, url(data:image/png;base64,AA)); color: red }", []],
    // Brackets, strings, comments and url() addresses do not end a declaration.
    [
      'a { background: var(--none, { ; } "}" /* } */ [;] url(https://e.com/;}) url(x)); b: c }',
      [' background: var(--none, { ; } "}" /* } */ [;] url(https://e.com/;}) url(x))'],
    ],
  ])("%s", (css, candidates) => {
    const asked: string[] = [];
    expect(themeCssWithoutDeclarations(css, (candidate) => asked.push(candidate) < 0)).toBe(css);
    expect(asked).toEqual(candidates);
  });

  it("removes only the declarations that are refused", () => {
    expect(
      themeCssWithoutDeclarations(
        "a { mask: var(--none, url(https://e.com/k)); mask-size: auto } b { cursor: url(x) }",
        (candidate) => candidate.includes("mask"),
      ),
    ).toBe("a {; mask-size: auto } b { cursor: url(x) }");
  });

  it("ensures usage limit bar tracks, fills, and reset rules maintain visible contrast across themes", () => {
    const themes = [
      ["t3-code", "light"],
      ["t3-code", "dark"],
      ["grove", "dark"],
    ] as const;
    for (const [themeId, appearance] of themes) {
      const vars = getMobileThemeVariables(themeId, appearance);
      const card = vars["--color-grouped-card"];
      const subtle = vars["--color-subtle"];
      const providers = [
        "#d97757",
        appearance === "dark" ? "#e6e6e6" : "#3c3c43",
        "#8b8b8b",
        "#8c7bd1",
        "#4d9f8a",
        "#be62bb",
        "#0866ff",
      ];
      for (const accent of providers) {
        const colors = usageLimitBarColors({ card, subtle, accent });
        expect(themeColorContrastRatio(colors.track, card)).toBeGreaterThanOrEqual(1.45);
        expect(themeColorContrastRatio(colors.fill, colors.track)).toBeGreaterThanOrEqual(3);
        expect(themeColorContrastRatio(colors.fill, colors.refill)).toBeGreaterThanOrEqual(3);
        expect(themeColorContrastRatio(colors.fill, card)).toBeGreaterThanOrEqual(3);
        expect(themeColorContrastRatio(colors.usedRefill, colors.track)).toBeGreaterThanOrEqual(3);
        expect(themeColorContrastRatio(colors.usedRefill, colors.fill)).toBeGreaterThanOrEqual(
          1.35,
        );
        expect(themeColorContrastRatio(colors.badgeForeground, colors.fill)).toBeGreaterThanOrEqual(
          4.5,
        );
      }
      const resetRule = themeAccentWithContrast("#a855f7", [card], 3);
      expect(themeColorContrastRatio(resetRule, card)).toBeGreaterThanOrEqual(3);
    }
  });
});
