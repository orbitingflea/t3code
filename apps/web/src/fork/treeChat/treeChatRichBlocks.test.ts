import { describe, expect, it } from "vite-plus/test";

import {
  computeNiceAxisMax,
  computeNiceAxisRange,
  parseDiffFenceBlock,
  parseTreeChatRichBlock,
  partitionTreeChatMarkdown,
} from "./treeChatRichBlocks";

describe("parseTreeChatRichBlock", () => {
  it("parses all 6 rich block types and normalizes aliases and color tokens", () => {
    const bar = parseTreeChatRichBlock(
      JSON.stringify({
        type: "bar",
        title: "Branch distribution",
        unit: " cards",
        note: "145 total",
        series: [
          { label: "Zoom", value: 42, color: "var(--live)" },
          { label: "Rich", value: 18, color: "unknown-css-injection" },
        ],
      }),
    );
    expect(bar).toEqual({
      type: "bar-chart",
      title: "Branch distribution",
      unit: " cards",
      note: "145 total",
      series: [
        { key: "bar-0-Zoom", label: "Zoom", value: 42, color: "live" },
        { key: "bar-1-Rich", label: "Rich", value: 18, color: undefined },
      ],
    });

    const line = parseTreeChatRichBlock(
      JSON.stringify({
        type: "line-chart",
        title: "Frame time",
        unit: "ms",
        xLabels: ["10%", "40%", "100%"],
        series: [{ name: "Canvas", values: [12, 15, 16], color: "blue" }],
      }),
    );
    expect(line?.type).toBe("line-chart");
    if (line?.type === "line-chart") {
      expect(line.xLabelItems.map((item) => item.label)).toEqual(["10%", "40%", "100%"]);
      expect(line.series[0]?.values).toEqual([12, 15, 16]);
    }

    const grouped = parseTreeChatRichBlock(
      JSON.stringify({
        type: "grouped-bar",
        title: "Model comparison",
        categories: ["Speed", "Clarity"],
        series: [
          { name: "Option A", values: [8, 9], color: "live" },
          { name: "Option B", values: [6, 7], color: "amber" },
        ],
      }),
    );
    expect(grouped?.type).toBe("grouped-bar");

    const arch = parseTreeChatRichBlock(
      JSON.stringify({
        type: "flow",
        title: "Render pipeline",
        nodes: [
          { id: "a", label: "Markdown", sub: "Fenced spec" },
          { id: "b", label: "SVG Card" },
        ],
        edges: [
          ["a", "b"],
          ["a", "missing"],
        ],
      }),
    );
    expect(arch).toEqual({
      type: "architecture",
      title: "Render pipeline",
      nodes: [
        { id: "a", label: "Markdown", sub: "Fenced spec" },
        { id: "b", label: "SVG Card", sub: undefined },
      ],
      edgeItems: [{ key: "edge-0-a-b", from: "a", to: "b" }],
    });

    const diff = parseTreeChatRichBlock(
      JSON.stringify({
        type: "code-diff",
        title: "Clamp rule",
        filename: "TreeChatCard.tsx",
        lines: [
          { kind: "del", text: "const max = 224;" },
          { kind: "add", text: "const max = 70;" },
        ],
      }),
    );
    expect(diff?.type).toBe("code-diff");

    const metrics = parseTreeChatRichBlock(
      JSON.stringify({
        type: "metrics",
        title: "Zoom budget",
        metrics: [{ label: "Frame time", before: "42ms", after: "16ms", delta: "-62%" }],
      }),
    );
    expect(metrics?.type).toBe("metric-compare");
  });

  it("returns null for malformed JSON or unknown block types", () => {
    expect(parseTreeChatRichBlock("{not json")).toBeNull();
    expect(parseTreeChatRichBlock(JSON.stringify({ type: "pie", series: [] }))).toBeNull();
    expect(parseTreeChatRichBlock(JSON.stringify({ type: "bar-chart", series: [] }))).toBeNull();
  });

  it("preserves negative bar/grouped-bar values and keeps missing grouped-bar cells null", () => {
    const bar = parseTreeChatRichBlock(
      JSON.stringify({
        type: "bar-chart",
        title: "Delta",
        unit: "%",
        series: [
          { label: "Latency", value: -12 },
          { label: "Memory", value: 8 },
        ],
      }),
    );
    expect(bar?.type).toBe("bar-chart");
    if (bar?.type === "bar-chart") {
      expect(bar.series.map((item) => item.value)).toEqual([-12, 8]);
    }

    const grouped = parseTreeChatRichBlock(
      JSON.stringify({
        type: "grouped-bar",
        title: "Quarterly delta",
        categories: ["Q1", "Q2", "Q3"],
        series: [{ name: "Net", values: [-15, null] }],
      }),
    );
    expect(grouped?.type).toBe("grouped-bar");
    if (grouped?.type === "grouped-bar") {
      expect(grouped.series[0]?.values).toEqual([-15, null, null]);
    }

    expect(
      parseTreeChatRichBlock(
        JSON.stringify({
          type: "grouped-bar",
          title: "Bad cell",
          categories: ["Q1", "Q2"],
          series: [{ name: "Net", values: [10, "not-a-number"] }],
        }),
      ),
    ).toBeNull();
  });
});

describe("parseDiffFenceBlock", () => {
  it("parses unified diff fences and extracts filename from git headers or fence title", () => {
    const parsed = parseDiffFenceBlock(
      [
        "diff --git a/src/card.ts b/src/card.ts",
        "index 123456..789abc 100644",
        "--- a/src/card.ts",
        "+++ b/src/card.ts",
        " const keep = true;",
        "-const oldVal = 1;",
        "+const nextVal = 2;",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      type: "code-diff",
      filename: "src/card.ts",
      lines: [
        { key: "dl-0-ctx", kind: "ctx", text: "const keep = true;" },
        { key: "dl-1-del", kind: "del", text: "const oldVal = 1;" },
        { key: "dl-2-add", kind: "add", text: "const nextVal = 2;" },
      ],
    });

    const titled = parseDiffFenceBlock("-a\n+b", "custom.tsx");
    expect(titled?.filename).toBe("custom.tsx");

    expect(parseDiffFenceBlock("no changes here\njust plain text")).toBeNull();
  });

  it("keeps deleted '-- ' and added '++ ' lines inside hunks and headerless diffs", () => {
    const unified = parseDiffFenceBlock(
      [
        "--- a/query.sql",
        "+++ b/query.sql",
        "@@ -1,3 +1,3 @@",
        " SELECT 1;",
        "--- old SQL comment",
        "+-- new SQL comment",
        "+++ count",
      ].join("\n"),
    );
    expect(unified?.filename).toBe("query.sql");
    expect(unified?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["ctx", "@@ -1,3 +1,3 @@"],
      ["ctx", "SELECT 1;"],
      ["del", "-- old SQL comment"],
      ["add", "-- new SQL comment"],
      ["add", "++ count"],
    ]);

    const headerless = parseDiffFenceBlock("--- old comment\n+-- new comment");
    expect(headerless?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["del", "-- old comment"],
      ["add", "-- new comment"],
    ]);

    const newFileDiff = parseDiffFenceBlock(
      [
        "diff --git a/x.ts b/x.ts",
        "new file mode 100644",
        "index 0000000..abc1234",
        "--- /dev/null",
        "+++ b/x.ts",
        "@@ -0,0 +1,2 @@",
        "+export const a = 1;",
        "+++ count;",
      ].join("\n"),
    );
    expect(newFileDiff?.filename).toBe("x.ts");
    expect(newFileDiff?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["ctx", "new file mode 100644"],
      ["ctx", "@@ -0,0 +1,2 @@"],
      ["add", "export const a = 1;"],
      ["add", "++ count;"],
    ]);

    const multiFileWithoutGit = parseDiffFenceBlock(
      [
        "Index: a.sql",
        "--- a/a.sql",
        "+++ b/a.sql",
        "@@ -1,2 +1,2 @@",
        "--- old comment",
        "+-- new comment",
        " SELECT 1;",
        "--- a/b.sql",
        "+++ b/b.sql",
        "@@ -1,1 +1,1 @@",
        "-SELECT 2;",
        "+SELECT 3;",
      ].join("\n"),
    );
    expect(multiFileWithoutGit?.filename).toBe("a.sql");
    expect(multiFileWithoutGit?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["ctx", "Index: a.sql"],
      ["ctx", "@@ -1,2 +1,2 @@"],
      ["del", "-- old comment"],
      ["add", "-- new comment"],
      ["ctx", "SELECT 1;"],
      ["ctx", "@@ -1,1 +1,1 @@"],
      ["del", "SELECT 2;"],
      ["add", "SELECT 3;"],
    ]);
  });

  it("counts stripped blank context lines in hunks so subsequent file headers are skipped", () => {
    const parsed = parseDiffFenceBlock(
      [
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,3 +1,3 @@",
        " a",
        "",
        "-b",
        "+c",
        "--- a/b.ts",
        "+++ b/b.ts",
        "@@ -1,1 +1,1 @@",
        "-d",
        "+e",
      ].join("\n"),
    );
    expect(parsed?.filename).toBe("a.ts");
    expect(parsed?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["ctx", "@@ -1,3 +1,3 @@"],
      ["ctx", "a"],
      ["ctx", ""],
      ["del", "b"],
      ["add", "c"],
      ["ctx", "@@ -1,1 +1,1 @@"],
      ["del", "d"],
      ["add", "e"],
    ]);

    const withNoNewline = parseDiffFenceBlock(
      [
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "\\ No newline at end of file",
        "+c",
        "\\ No newline at end of file",
        "--- a/b.ts",
        "+++ b/b.ts",
        "@@ -1,1 +1,1 @@",
        "-d",
        "+e",
      ].join("\n"),
    );
    expect(withNoNewline?.lines.map((line) => [line.kind, line.text])).toEqual([
      ["ctx", "@@ -1,2 +1,2 @@"],
      ["ctx", "a"],
      ["del", "b"],
      ["ctx", "\\ No newline at end of file"],
      ["add", "c"],
      ["ctx", "\\ No newline at end of file"],
      ["ctx", "@@ -1,1 +1,1 @@"],
      ["del", "d"],
      ["add", "e"],
    ]);
  });

  it("reports truncatedLineCount when a diff exceeds MAX_DIFF_LINES", () => {
    const body = Array.from({ length: 245 }, (_, index) => `+line ${index}`).join("\n");
    const parsed = parseDiffFenceBlock(body);
    expect(parsed?.lines).toHaveLength(240);
    expect(parsed?.truncatedLineCount).toBe(5);

    const jsonDiff = parseTreeChatRichBlock(
      JSON.stringify({
        type: "code-diff",
        lines: Array.from({ length: 243 }, (_, index) => ({ kind: "add", text: `l${index}` })),
      }),
    );
    expect(jsonDiff?.type).toBe("code-diff");
    if (jsonDiff?.type === "code-diff") {
      expect(jsonDiff.lines).toHaveLength(240);
      expect(jsonDiff.truncatedLineCount).toBe(3);
    }
  });
});

describe("partitionTreeChatMarkdown", () => {
  it("classifies visual chart, standalone image, code-diff, and plain cards", () => {
    const chartCard = partitionTreeChatMarkdown(
      [
        "Lead paragraph explaining the latency measurements.",
        "",
        "```tree-chart",
        JSON.stringify({
          type: "bar-chart",
          title: "Latency",
          series: [{ label: "P95", value: 18 }],
        }),
        "```",
        "",
        "Trailing notes after the chart.",
      ].join("\n"),
    );
    expect(chartCard.richKind).toBe("visual");
    expect(chartCard.segments.map((segment) => segment.kind)).toEqual(["prose", "visual", "prose"]);

    const imageCard = partitionTreeChatMarkdown(
      ["Overview mockup:", "", "![Layout mockup](/tmp/mockup.png)", "", "Detail paragraph."].join(
        "\n",
      ),
    );
    expect(imageCard.richKind).toBe("visual");
    expect(imageCard.segments.map((segment) => segment.kind)).toEqual(["prose", "visual", "prose"]);

    const diffCard = partitionTreeChatMarkdown(
      ["Proposed tweak:", "", '```diff title="card.ts"', "-old", "+new", "```"].join("\n"),
    );
    expect(diffCard.richKind).toBe("code-diff");
    expect(diffCard.segments.map((segment) => segment.kind)).toEqual(["prose", "code-diff"]);

    const plainCard = partitionTreeChatMarkdown("Just plain text and `inline/code.ts`.");
    expect(plainCard.richKind).toBe("none");
    expect(plainCard.segments).toEqual([
      { key: "seg-0-prose", kind: "prose", markdown: "Just plain text and `inline/code.ts`." },
    ]);
  });
});

describe("computeNiceAxisMax", () => {
  it("scales axis maxima cleanly across orders of magnitude", () => {
    expect(computeNiceAxisMax(0.75, 4)).toBe(0.8);
    expect(computeNiceAxisMax(9, 4)).toBe(10);
    expect(computeNiceAxisMax(340, 4)).toBe(400);

    const mixed = computeNiceAxisRange(-12, 25, 4);
    expect(mixed.min).toBe(-20);
    expect(mixed.max).toBe(30);
    expect(mixed.ticks).toEqual([-20, -10, 0, 10, 20, 30]);

    const allNegative = computeNiceAxisRange(-30, -5, 4);
    expect(allNegative.min).toBe(-30);
    expect(allNegative.max).toBe(0);
    expect(allNegative.ticks).toEqual([-30, -20, -10, 0]);
  });
});
