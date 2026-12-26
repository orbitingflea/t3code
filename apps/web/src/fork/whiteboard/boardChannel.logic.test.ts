import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  insertCandidates,
  isBoardOffered,
  isFromBoardFrame,
  keepPendingFor,
} from "./boardChannel.logic";

const OWN = "https://board.example.com";
const frameWindow = { name: "board frame" };

describe("isFromBoardFrame", () => {
  it.each([
    { name: "the registered frame on this origin", origin: OWN, source: frameWindow, ok: true },
    { name: "another origin", origin: "https://evil.example.com", source: frameWindow, ok: false },
    { name: "another window on this origin", origin: OWN, source: { name: "other" }, ok: false },
    { name: "no frame registered", origin: OWN, source: null, frame: null, ok: false },
  ])("$name: $ok", ({ origin, source, frame = frameWindow, ok }) => {
    expect(isFromBoardFrame({ origin, ownOrigin: OWN, source, frameWindow: frame })).toBe(ok);
  });
});

describe("pending highlight", () => {
  const pending = { threadKey: "env:a", ref: "board://r/1,2,3,4" };

  it("survives its own thread's frame and is dropped by another thread's", () => {
    expect(keepPendingFor(pending, "env:a")).toBe(pending);
    expect(keepPendingFor(pending, "env:b")).toBeNull();
  });
});

describe("insertCandidates", () => {
  const main = { id: "main", threadKey: "env:a", connected: true };
  const sideChat = { id: "side", threadKey: "env:side", connected: true };
  const gone = { ...sideChat, id: "gone", connected: false };

  it.each([
    { name: "a focused side chat, then the main one", last: sideChat, expected: ["side", "main"] },
    { name: "the main composer when nothing was focused", last: null, expected: ["main"] },
    { name: "the main composer when the focused one is gone", last: gone, expected: ["main"] },
    { name: "the main composer once when it was focused", last: main, expected: ["main"] },
  ])("tries $name", ({ last, expected }) => {
    expect(insertCandidates([main, sideChat, gone], last, "env:a").map((c) => c.id)).toEqual(
      expected,
    );
  });
});

describe("isBoardOffered", () => {
  const primary = EnvironmentId.make("primary");
  const offered = {
    boardHost: true,
    topWindow: true,
    threadEnvironmentId: primary,
    primaryEnvironmentId: primary,
  };

  it.each([
    { name: "a thread of this machine on a board host", input: {}, ok: true },
    { name: "a machine that is not a board host", input: { boardHost: false }, ok: false },
    { name: "T3 inside the board page's chat slot", input: { topWindow: false }, ok: false },
    {
      name: "a thread of a linked environment",
      input: { threadEnvironmentId: EnvironmentId.make("linked") },
      ok: false,
    },
    { name: "no primary environment", input: { primaryEnvironmentId: null }, ok: false },
  ])("$name: $ok", ({ input, ok }) => {
    expect(isBoardOffered({ ...offered, ...input })).toBe(ok);
  });
});
