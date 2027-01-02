import { expect, it } from "vite-plus/test";

import {
  describeChatScreen,
  isRowAttachedToWindow,
  resolveMessageTextBounds,
  resolveMessageTextSegments,
} from "./chatScreen.logic.ts";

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

it("keeps a message text view whose top lands at window coordinate zero", () => {
  const rowFrame = { y: -120, height: 320 };
  const bounds = resolveMessageTextBounds(rowFrame, { y: 0, height: 200 });
  expect(bounds).toEqual({ textTop: 0, textBottom: 200 });
  expect(
    describeChatScreen({
      top: 100,
      bottom: 900,
      lastKey: "scrolled",
      rows: [
        {
          key: "scrolled",
          top: rowFrame.y,
          bottom: rowFrame.y + rowFrame.height,
          ...bounds,
          readMarkdown: () => "0123456789",
        },
      ],
    }),
  ).toEqual({
    shows: "latest",
    visibleText: "56789",
  });

  expect(resolveMessageTextBounds({ y: 120, height: 200 }, { y: 0, height: 80 })).toEqual({
    textTop: 0,
    textBottom: 0,
  });
  expect(resolveMessageTextBounds(rowFrame, { y: 0, height: 0 })).toEqual({
    textTop: 0,
    textBottom: 0,
  });
});

it("keeps proven-attached rows starting at window coordinate zero while discarding detached ones", () => {
  const zeroInsets = { top: 0, right: 0, bottom: 0, left: 0 };

  // Detached rows measure at (0, 0) with zero insets and must never leak even when taller than top.
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame: { x: 0, y: 0, height: 220 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(false);
  expect(
    isRowAttachedToWindow({
      screenX: 320,
      rowFrame: { x: 0, y: 0, height: 220 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(false);
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame: { x: 0, y: 40, height: 0 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(false);

  // Non-zero y, split-view x, centered/inset column x, or safe-area overlap prove window attachment.
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame: { x: 0, y: -12, height: 200 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(true);
  expect(
    isRowAttachedToWindow({
      screenX: 320,
      rowFrame: { x: 320, y: 0, height: 200 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(true);
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame: { x: 40, y: 0, height: 200 },
      safeAreaInsets: zeroInsets,
    }),
  ).toBe(true);
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame: { x: 0, y: 0, height: 200 },
      safeAreaInsets: { top: 44, right: 0, bottom: 0, left: 0 },
    }),
  ).toBe(true);

  const rowFrame = { x: 0, y: 0, height: 200 };
  expect(
    isRowAttachedToWindow({
      screenX: 0,
      rowFrame,
      safeAreaInsets: { top: 44, right: 0, bottom: 0, left: 0 },
    }),
  ).toBe(true);
  const bounds = resolveMessageTextBounds(rowFrame, { y: 0, height: 200 });
  expect(
    describeChatScreen({
      top: 100,
      bottom: 900,
      lastKey: "sent-at-zero",
      rows: [
        {
          key: "sent-at-zero",
          top: rowFrame.y,
          bottom: rowFrame.y + rowFrame.height,
          ...bounds,
          readMarkdown: () => "0123456789",
        },
      ],
    }),
  ).toEqual({
    shows: "latest",
    visibleText: "56789",
  });
});

it("measures voice message text segments separately from recording controls and status rows", () => {
  const rowFrame = { y: 400, height: 520 };
  const textSegments = resolveMessageTextSegments(rowFrame, [
    // Typed text above the recording controls, status line, and retry button.
    { frame: { y: 420, height: 80 }, readMarkdown: () => "First part" },
    // Detached/invalid segment frame must be ignored without discarding valid siblings.
    { frame: { y: 0, height: 40 }, readMarkdown: () => "stale" },
    // Completed transcript below the failed recording controls (y: 500..780).
    { frame: { y: 780, height: 80 }, readMarkdown: () => "Second part" },
  ]);
  const rows = [
    {
      key: "voice-msg",
      top: rowFrame.y,
      bottom: rowFrame.y + rowFrame.height,
      textSegments,
      readMarkdown: () => "First part\n\nSecond part",
    },
  ];

  // When only the recording controls, status, and retry button are visible (510..770),
  // no offscreen text may be reported.
  expect(describeChatScreen({ top: 510, bottom: 770, lastKey: "voice-msg", rows })).toEqual({
    shows: "earlier",
    visibleText: "",
  });

  // When the viewport overlaps only the bottom half of the first text segment plus controls,
  // slice against that segment's bounds alone.
  expect(describeChatScreen({ top: 460, bottom: 770, lastKey: "voice-msg", rows })).toEqual({
    shows: "earlier",
    visibleText: " part",
  });

  // When both text segments are visible, emit them in screen order without control text.
  expect(describeChatScreen({ top: 400, bottom: 920, lastKey: "voice-msg", rows })).toEqual({
    shows: "latest",
    visibleText: "First part\nSecond part",
  });

  // A voice message with only pending/failed controls has zero text segments, yet still counts
  // toward latest-message visibility.
  expect(
    describeChatScreen({
      top: 400,
      bottom: 920,
      lastKey: "controls-only",
      rows: [
        {
          key: "controls-only",
          top: 500,
          bottom: 620,
          textSegments: [],
          readMarkdown: () => "unused",
        },
      ],
    }),
  ).toEqual({
    shows: "latest",
    visibleText: "",
  });
});
