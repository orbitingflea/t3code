import { expect, it } from "vite-plus/test";

import { describeChatScreen } from "./chatScreen.logic.ts";

const row = (key: string, top: number, bottom: number, text: string) => ({
  key,
  top,
  bottom,
  readText: () => text,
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
  expect(describeChatScreen({ top: 0, bottom: 900, lastKey: undefined, rows: [] })).toBeNull();
});
