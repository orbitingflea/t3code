import { describe, expect, it } from "vite-plus/test";

import { visibleQueuedRunEntries } from "./visibleQueuedRuns";

interface TestQueuedItem {
  readonly key: string;
  readonly runId: string | null;
}

const ITEMS: ReadonlyArray<TestQueuedItem> = [
  { key: "k0", runId: "run-0" },
  { key: "k1", runId: "run-1" },
  { key: "k2", runId: "run-2" },
  { key: "k3", runId: "run-3" },
  { key: "k4", runId: null },
];

describe("visibleQueuedRunEntries", () => {
  it("returns all items with original positions when not collapsible", () => {
    const short = ITEMS.slice(0, 3);
    expect(visibleQueuedRunEntries(short, 3, false, null)).toEqual([
      { item: short[0], position: 0 },
      { item: short[1], position: 1 },
      { item: short[2], position: 2 },
    ]);
  });

  it("returns all items with original positions when expanded", () => {
    expect(visibleQueuedRunEntries(ITEMS, 3, true, null)).toEqual(
      ITEMS.map((item, position) => ({ item, position })),
    );
  });

  it("keeps the first visibleRows - 1 items when collapsed without an edited row", () => {
    expect(visibleQueuedRunEntries(ITEMS, 3, false, null)).toEqual([
      { item: ITEMS[0], position: 0 },
      { item: ITEMS[1], position: 1 },
    ]);
  });

  it("keeps a hidden edited row visible with its original queue position", () => {
    expect(visibleQueuedRunEntries(ITEMS, 3, false, "run-3")).toEqual([
      { item: ITEMS[0], position: 0 },
      { item: ITEMS[1], position: 1 },
      { item: ITEMS[3], position: 3 },
    ]);
  });

  it("does not duplicate an edited row that is already in the visible head", () => {
    expect(visibleQueuedRunEntries(ITEMS, 3, false, "run-1")).toEqual([
      { item: ITEMS[0], position: 0 },
      { item: ITEMS[1], position: 1 },
    ]);
  });
});
