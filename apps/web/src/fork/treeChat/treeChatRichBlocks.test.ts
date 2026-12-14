import { describe, expect, it } from "vite-plus/test";

import {
  computeNiceAxisMax,
  parseDiffFenceBlock,
  parseTreeChatRichBlock,
  partitionTreeChatMarkdown,
  summarizeRichFenceForPreview,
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
      expect(line.xLabels).toEqual(["10%", "40%", "100%"]);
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
      edges: [["a", "b"]],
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

describe("computeNiceAxisMax and summarizeRichFenceForPreview", () => {
  it("scales axis maxima cleanly across orders of magnitude", () => {
    expect(computeNiceAxisMax(0.75, 4)).toBe(0.8);
    expect(computeNiceAxisMax(9, 4)).toBe(10);
    expect(computeNiceAxisMax(340, 4)).toBe(400);
  });

  it("summarizes chart and diff fences for zoomed-out hover previews", () => {
    expect(
      summarizeRichFenceForPreview(
        "tree-chart",
        JSON.stringify({ type: "bar-chart", title: "Latency", series: [{ label: "A", value: 5 }] }),
      ),
    ).toBe("[Latency]");
    expect(summarizeRichFenceForPreview("diff", "+++ b/foo.ts\n-a\n+b")).toBe("[diff: foo.ts]");
    expect(summarizeRichFenceForPreview("mermaid", "graph TD; A-->B")).toBe("[diagram]");
    expect(summarizeRichFenceForPreview("ts", "const x = 1;")).toBe("[code]");
  });
});
