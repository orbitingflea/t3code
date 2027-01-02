import { expect, it } from "vite-plus/test";

import { describeChatScreen } from "./chatScreen.logic.ts";

const row = (key: string, top: number, bottom: number, text: string) => ({
  key,
  top,
  bottom,
  readMarkdown: () => text,
});

it("gives the visible share of each message, in screen order", () => {
  const rows = [
    row("last", 700, 1_100, "abcd"),
    row("first", -100, 300, "0123456789"),
    row("below", 1_200, 1_300, "unseen"),
  ];
  expect(describeChatScreen({ top: 100, bottom: 900, lastKey: "last", rows })).toEqual({
    shows: "earlier",
    visibleText: "56789\nab",
  });
  expect(describeChatScreen({ top: 100, bottom: 1_100, lastKey: "last", rows })).toMatchObject({
    shows: "latest",
  });
  // The list has not built the last message's row, so it is far below.
  expect(describeChatScreen({ top: 100, bottom: 900, lastKey: "later", rows })).toMatchObject({
    shows: "earlier",
  });
  expect(describeChatScreen({ top: 0, bottom: 900, lastKey: undefined, rows: [] })).toEqual({
    shows: "nothing",
  });
});

it("gives what a message shows, and not the addresses behind it", () => {
  const markdown = [
    "## Plan",
    "See **the** [report](https://a.test/x?key=1 (title)) ![chart](https://a.test/y?key=2).",
    "```ts",
    "const [a](b) = 1;",
    "```",
    "Open <https://b.test> or [this][ref] <b>now</b> [https://c.test](<https://a.test/w?key=4>).",
    "",
    "[ref]: https://a.test/z?key=3",
  ].join("\n");
  const { visibleText } = describeChatScreen({
    top: 0,
    bottom: 100,
    lastKey: "a",
    rows: [row("a", 0, 100, markdown)],
  });
  expect(visibleText?.replace(/\s+/gu, " ").trim()).toBe(
    "Plan See the report . const [a](b) = 1; Open https://b.test or this now https://c.test.",
  );
});

it("measures text bounds separately from images and controls in the same row", () => {
  const rows = [
    {
      key: "with-image",
      top: 500,
      bottom: 990,
      textTop: 910,
      textBottom: 970,
      readMarkdown: () => "text still below screen",
    },
  ];
  expect(describeChatScreen({ top: 100, bottom: 900, lastKey: "with-image", rows })).toEqual({
    shows: "earlier",
    visibleText: "",
  });
  expect(describeChatScreen({ top: 100, bottom: 940, lastKey: "with-image", rows })).toEqual({
    shows: "earlier",
    visibleText: "text still b",
  });
});
