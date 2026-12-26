export type TreeChatRichColorToken = "blue" | "live" | "amber" | "purple" | "red" | "muted";

export interface TreeChatBarChartSeriesItem {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly color?: TreeChatRichColorToken | undefined;
}

export interface TreeChatBarChartBlock {
  readonly type: "bar-chart";
  readonly title: string;
  readonly unit: string;
  readonly note?: string | undefined;
  readonly series: ReadonlyArray<TreeChatBarChartSeriesItem>;
}

export interface TreeChatLineChartPoint {
  readonly key: string;
  readonly xLabel: string;
  readonly value: number;
}

export interface TreeChatLineChartSeries {
  readonly key: string;
  readonly name: string;
  readonly values: ReadonlyArray<number>;
  readonly points: ReadonlyArray<TreeChatLineChartPoint>;
  readonly color?: TreeChatRichColorToken | undefined;
}

export interface TreeChatLineChartLabel {
  readonly key: string;
  readonly label: string;
}

export interface TreeChatLineChartBlock {
  readonly type: "line-chart";
  readonly title: string;
  readonly unit: string;
  readonly xLabels: ReadonlyArray<string>;
  readonly xLabelItems: ReadonlyArray<TreeChatLineChartLabel>;
  readonly series: ReadonlyArray<TreeChatLineChartSeries>;
}

export interface TreeChatGroupedBarSeries {
  readonly key: string;
  readonly name: string;
  readonly values: ReadonlyArray<number | null>;
  readonly color?: TreeChatRichColorToken | undefined;
}

export interface TreeChatGroupedBarCategory {
  readonly key: string;
  readonly label: string;
  readonly index: number;
}

export interface TreeChatGroupedBarBlock {
  readonly type: "grouped-bar";
  readonly title: string;
  readonly unit: string;
  readonly max?: number | undefined;
  readonly categories: ReadonlyArray<string>;
  readonly categoryItems: ReadonlyArray<TreeChatGroupedBarCategory>;
  readonly series: ReadonlyArray<TreeChatGroupedBarSeries>;
}

export interface TreeChatArchitectureNode {
  readonly id: string;
  readonly label: string;
  readonly sub?: string | undefined;
}

export interface TreeChatArchitectureEdge {
  readonly key: string;
  readonly from: string;
  readonly to: string;
}

export interface TreeChatArchitectureBlock {
  readonly type: "architecture";
  readonly title: string;
  readonly nodes: ReadonlyArray<TreeChatArchitectureNode>;
  readonly edges: ReadonlyArray<readonly [string, string]>;
  readonly edgeItems: ReadonlyArray<TreeChatArchitectureEdge>;
}

export interface TreeChatCodeDiffLine {
  readonly key: string;
  readonly kind: "add" | "del" | "ctx";
  readonly text: string;
}

export interface TreeChatCodeDiffBlock {
  readonly type: "code-diff";
  readonly title?: string | undefined;
  readonly filename?: string | undefined;
  readonly lines: ReadonlyArray<TreeChatCodeDiffLine>;
  readonly truncatedLineCount?: number | undefined;
}

export interface TreeChatMetricCompareItem {
  readonly key: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly delta?: string | undefined;
}

export interface TreeChatMetricCompareBlock {
  readonly type: "metric-compare";
  readonly title: string;
  readonly metrics: ReadonlyArray<TreeChatMetricCompareItem>;
}

export type TreeChatRichBlock =
  | TreeChatBarChartBlock
  | TreeChatLineChartBlock
  | TreeChatGroupedBarBlock
  | TreeChatArchitectureBlock
  | TreeChatCodeDiffBlock
  | TreeChatMetricCompareBlock;

export type TreeChatCardRichKind = "none" | "visual" | "code-diff";

export type TreeChatMarkdownSegment =
  | { readonly key: string; readonly kind: "prose"; readonly markdown: string }
  | { readonly key: string; readonly kind: "visual"; readonly markdown: string }
  | { readonly key: string; readonly kind: "code-diff"; readonly markdown: string };

const MAX_SERIES_ITEMS = 48;
const MAX_LINE_POINTS = 64;
const MAX_ARCH_NODES = 24;
const MAX_ARCH_EDGES = 64;
const MAX_DIFF_LINES = 240;
const MAX_METRICS = 32;

const RICH_JSON_FENCE_LANGUAGES = new Set(["tree-chart", "tree-rich", "chart"]);
const DIFF_FENCE_LANGUAGES = new Set(["diff", "patch"]);

const COLOR_TOKEN_ALIASES: Readonly<Record<string, TreeChatRichColorToken>> = {
  blue: "blue",
  "var(--blue)": "blue",
  primary: "blue",
  live: "live",
  green: "live",
  emerald: "live",
  success: "live",
  "var(--live)": "live",
  amber: "amber",
  orange: "amber",
  yellow: "amber",
  warning: "amber",
  "var(--amber)": "amber",
  purple: "purple",
  violet: "purple",
  "var(--purple)": "purple",
  red: "red",
  rose: "red",
  danger: "red",
  destructive: "red",
  "var(--red)": "red",
  muted: "muted",
  gray: "muted",
  slate: "muted",
  "var(--muted)": "muted",
  "var(--closed)": "muted",
};

const DEFAULT_COLOR_CYCLE: ReadonlyArray<TreeChatRichColorToken> = [
  "blue",
  "live",
  "amber",
  "purple",
  "red",
];

export function richColorCssVar(
  token: TreeChatRichColorToken | undefined,
  fallbackIndex = 0,
): string {
  const resolved = token ?? DEFAULT_COLOR_CYCLE[fallbackIndex % DEFAULT_COLOR_CYCLE.length]!;
  switch (resolved) {
    case "blue":
      return "var(--tree-rich-blue)";
    case "live":
      return "var(--tree-rich-live)";
    case "amber":
      return "var(--tree-rich-amber)";
    case "purple":
      return "var(--tree-rich-purple)";
    case "red":
      return "var(--tree-rich-red)";
    case "muted":
      return "var(--muted-foreground)";
  }
}

export function isRichJsonFenceLanguage(language: string): boolean {
  return RICH_JSON_FENCE_LANGUAGES.has(language.trim().toLowerCase());
}

export function isDiffFenceLanguage(language: string): boolean {
  return DIFF_FENCE_LANGUAGES.has(language.trim().toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readColorToken(value: unknown): TreeChatRichColorToken | undefined {
  if (typeof value !== "string") return undefined;
  return COLOR_TOKEN_ALIASES[value.trim().toLowerCase()];
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeBlockType(raw: unknown): TreeChatRichBlock["type"] | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "bar-chart":
    case "bar":
      return "bar-chart";
    case "line-chart":
    case "line":
      return "line-chart";
    case "grouped-bar":
    case "grouped":
    case "grouped-bar-chart":
      return "grouped-bar";
    case "architecture":
    case "flow":
    case "diagram":
      return "architecture";
    case "code-diff":
    case "diff":
      return "code-diff";
    case "metric-compare":
    case "metrics":
    case "metric":
      return "metric-compare";
    default:
      return null;
  }
}

function parseBarChart(raw: Record<string, unknown>): TreeChatBarChartBlock | null {
  if (!Array.isArray(raw.series) || raw.series.length === 0) return null;
  const series: Array<TreeChatBarChartSeriesItem> = [];
  for (const item of raw.series.slice(0, MAX_SERIES_ITEMS)) {
    if (!isRecord(item)) continue;
    const label = readTrimmedString(item.label) ?? readTrimmedString(item.name);
    const value = readFiniteNumber(item.value);
    if (label === undefined || value === null) continue;
    series.push({
      key: `bar-${series.length}-${label}`,
      label,
      value,
      color: readColorToken(item.color),
    });
  }
  if (series.length === 0) return null;
  return {
    type: "bar-chart",
    title: readTrimmedString(raw.title) ?? "",
    unit: typeof raw.unit === "string" ? raw.unit : "",
    note: readTrimmedString(raw.note),
    series,
  };
}

function parseLineChart(raw: Record<string, unknown>): TreeChatLineChartBlock | null {
  if (!Array.isArray(raw.series) || raw.series.length === 0) return null;
  const parsedSeries: Array<{
    readonly name: string;
    readonly values: ReadonlyArray<number>;
    readonly color?: TreeChatRichColorToken | undefined;
  }> = [];
  let maxLength = 0;
  for (const item of raw.series.slice(0, MAX_SERIES_ITEMS)) {
    if (!isRecord(item) || !Array.isArray(item.values)) continue;
    const values: Array<number> = [];
    for (const entry of item.values.slice(0, MAX_LINE_POINTS)) {
      const num = readFiniteNumber(entry);
      if (num === null) return null;
      values.push(num);
    }
    if (values.length === 0) continue;
    if (values.length > maxLength) maxLength = values.length;
    parsedSeries.push({
      name:
        readTrimmedString(item.name) ??
        readTrimmedString(item.label) ??
        `Series ${parsedSeries.length + 1}`,
      values,
      color: readColorToken(item.color),
    });
  }
  if (parsedSeries.length === 0 || maxLength === 0) return null;
  const rawLabels = Array.isArray(raw.xLabels)
    ? raw.xLabels
    : Array.isArray(raw.labels)
      ? raw.labels
      : [];
  const xLabels: Array<string> = [];
  const xLabelItems: Array<TreeChatLineChartLabel> = [];
  for (let index = 0; index < maxLength; index += 1) {
    const candidate = rawLabels[index];
    const label =
      typeof candidate === "string" && candidate.trim().length > 0
        ? candidate.trim()
        : `T${index + 1}`;
    xLabels.push(label);
    xLabelItems.push({ key: `xl-${index}-${label}`, label });
  }
  const series: Array<TreeChatLineChartSeries> = parsedSeries.map((entry, sIdx) => ({
    key: `ls-${sIdx}-${entry.name}`,
    name: entry.name,
    values: entry.values,
    color: entry.color,
    points: entry.values.map((value, pIdx) => ({
      key: `pt-${sIdx}-${pIdx}`,
      xLabel: xLabels[pIdx] ?? `T${pIdx + 1}`,
      value,
    })),
  }));
  return {
    type: "line-chart",
    title: readTrimmedString(raw.title) ?? "",
    unit: typeof raw.unit === "string" ? raw.unit : "",
    xLabels,
    xLabelItems,
    series,
  };
}

function parseGroupedBar(raw: Record<string, unknown>): TreeChatGroupedBarBlock | null {
  if (!Array.isArray(raw.series) || raw.series.length === 0) return null;
  if (!Array.isArray(raw.categories) || raw.categories.length === 0) return null;
  const categories = raw.categories
    .slice(0, MAX_SERIES_ITEMS)
    .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry ?? "").trim()))
    .filter((entry) => entry.length > 0);
  if (categories.length === 0) return null;

  const categoryItems: Array<TreeChatGroupedBarCategory> = categories.map((label, index) => ({
    key: `cat-${index}-${label}`,
    label,
    index,
  }));

  const series: Array<TreeChatGroupedBarSeries> = [];
  for (const item of raw.series.slice(0, MAX_SERIES_ITEMS)) {
    if (!isRecord(item) || !Array.isArray(item.values)) continue;
    const values: Array<number | null> = [];
    let hasValue = false;
    for (let index = 0; index < categories.length; index += 1) {
      const entry = item.values[index];
      if (entry === null || entry === undefined) {
        values.push(null);
        continue;
      }
      const num = readFiniteNumber(entry);
      if (num === null) return null;
      hasValue = true;
      values.push(num);
    }
    if (!hasValue) continue;
    const name =
      readTrimmedString(item.name) ??
      readTrimmedString(item.label) ??
      `Series ${series.length + 1}`;
    series.push({
      key: `gs-${series.length}-${name}`,
      name,
      values,
      color: readColorToken(item.color),
    });
  }
  if (series.length === 0) return null;
  const explicitMax = readFiniteNumber(raw.max);
  return {
    type: "grouped-bar",
    title: readTrimmedString(raw.title) ?? "",
    unit: typeof raw.unit === "string" ? raw.unit : "",
    max: explicitMax !== null && explicitMax > 0 ? explicitMax : undefined,
    categories,
    categoryItems,
    series,
  };
}

function parseArchitecture(raw: Record<string, unknown>): TreeChatArchitectureBlock | null {
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) return null;
  const nodes: Array<TreeChatArchitectureNode> = [];
  const seenIds = new Set<string>();
  for (const item of raw.nodes.slice(0, MAX_ARCH_NODES)) {
    if (!isRecord(item)) continue;
    const id = readTrimmedString(item.id);
    const label = readTrimmedString(item.label) ?? id;
    if (id === undefined || label === undefined || seenIds.has(id)) continue;
    seenIds.add(id);
    nodes.push({
      id,
      label,
      sub: readTrimmedString(item.sub) ?? readTrimmedString(item.subtitle),
    });
  }
  if (nodes.length === 0) return null;

  const edges: Array<readonly [string, string]> = [];
  const edgeItems: Array<TreeChatArchitectureEdge> = [];
  if (Array.isArray(raw.edges)) {
    for (const item of raw.edges.slice(0, MAX_ARCH_EDGES)) {
      let fromId: string | undefined;
      let toId: string | undefined;
      if (Array.isArray(item) && item.length >= 2) {
        fromId = readTrimmedString(item[0]);
        toId = readTrimmedString(item[1]);
      } else if (isRecord(item)) {
        fromId = readTrimmedString(item.from);
        toId = readTrimmedString(item.to);
      }
      if (fromId !== undefined && toId !== undefined && seenIds.has(fromId) && seenIds.has(toId)) {
        edges.push([fromId, toId]);
        edgeItems.push({
          key: `edge-${edgeItems.length}-${fromId}-${toId}`,
          from: fromId,
          to: toId,
        });
      }
    }
  }
  return {
    type: "architecture",
    title: readTrimmedString(raw.title) ?? "",
    nodes,
    edges,
    edgeItems,
  };
}

function parseCodeDiffJson(raw: Record<string, unknown>): TreeChatCodeDiffBlock | null {
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) return null;
  const lines: Array<TreeChatCodeDiffLine> = [];
  let truncatedLineCount = 0;
  for (const item of raw.lines) {
    if (!isRecord(item)) continue;
    if (lines.length >= MAX_DIFF_LINES) {
      truncatedLineCount += 1;
      continue;
    }
    const rawKind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "ctx";
    const kind: TreeChatCodeDiffLine["kind"] =
      rawKind === "add" || rawKind === "+"
        ? "add"
        : rawKind === "del" || rawKind === "remove" || rawKind === "-"
          ? "del"
          : "ctx";
    const text = typeof item.text === "string" ? item.text : "";
    lines.push({ key: `dl-${lines.length}-${kind}`, kind, text });
  }
  if (lines.length === 0) return null;
  return {
    type: "code-diff",
    title: readTrimmedString(raw.title),
    filename: readTrimmedString(raw.filename) ?? readTrimmedString(raw.file),
    lines,
    ...(truncatedLineCount > 0 ? { truncatedLineCount } : {}),
  };
}

function parseMetricCompare(raw: Record<string, unknown>): TreeChatMetricCompareBlock | null {
  if (!Array.isArray(raw.metrics) || raw.metrics.length === 0) return null;
  const metrics: Array<TreeChatMetricCompareItem> = [];
  for (const item of raw.metrics.slice(0, MAX_METRICS)) {
    if (!isRecord(item)) continue;
    const label = readTrimmedString(item.label) ?? readTrimmedString(item.name);
    const before =
      typeof item.before === "number" ? String(item.before) : readTrimmedString(item.before);
    const after =
      typeof item.after === "number" ? String(item.after) : readTrimmedString(item.after);
    if (label === undefined || before === undefined || after === undefined) continue;
    const delta =
      typeof item.delta === "number" ? String(item.delta) : readTrimmedString(item.delta);
    metrics.push({ key: `m-${metrics.length}-${label}`, label, before, after, delta });
  }
  if (metrics.length === 0) return null;
  return {
    type: "metric-compare",
    title: readTrimmedString(raw.title) ?? "",
    metrics,
  };
}

export function parseTreeChatRichBlock(code: string): TreeChatRichBlock | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const blockType = normalizeBlockType(parsed.type);
  if (blockType === null) return null;

  switch (blockType) {
    case "bar-chart":
      return parseBarChart(parsed);
    case "line-chart":
      return parseLineChart(parsed);
    case "grouped-bar":
      return parseGroupedBar(parsed);
    case "architecture":
      return parseArchitecture(parsed);
    case "code-diff":
      return parseCodeDiffJson(parsed);
    case "metric-compare":
      return parseMetricCompare(parsed);
  }
}

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export function parseDiffFenceBlock(
  code: string,
  fenceTitle?: string | null,
): TreeChatCodeDiffBlock | null {
  const rawLines = code.replace(/\r\n?/g, "\n").split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return null;

  let filename = readTrimmedString(fenceTitle);
  const lines: Array<TreeChatCodeDiffLine> = [];
  let hasChange = false;
  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;
  let hasHunkBody = false;
  let truncatedLineCount = 0;

  const pushLine = (kind: TreeChatCodeDiffLine["kind"], text: string) => {
    if (lines.length < MAX_DIFF_LINES) {
      lines.push({ key: `dl-${lines.length}-${kind}`, kind, text });
    } else {
      truncatedLineCount += 1;
    }
  };

  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index]!;
    if (rawLine.startsWith("diff --git ")) {
      const match = /^diff --git a\/\S+\s+b\/(.+)$/.exec(rawLine);
      if (match?.[1] && filename === undefined) {
        filename = match[1].trim();
      }
      hunkOldRemaining = 0;
      hunkNewRemaining = 0;
      hasHunkBody = false;
      continue;
    }

    const inHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;
    if (!inHunk) {
      if (rawLine.startsWith("index ") && /\.\./.test(rawLine)) {
        continue;
      }
      const nextLine = rawLines[index + 1];
      const afterNextLine = rawLines[index + 2];
      const startsFileHeaderPair =
        rawLine.startsWith("--- ") &&
        nextLine !== undefined &&
        nextLine.startsWith("+++ ") &&
        (!hasHunkBody || (afterNextLine !== undefined && afterNextLine.startsWith("@@ ")));
      if (startsFileHeaderPair) {
        const path = (nextLine.slice(4).split("\t")[0] ?? "").trim().replace(/^b\//, "");
        if (path.length > 0 && path !== "/dev/null" && filename === undefined) {
          filename = path;
        }
        hasHunkBody = true;
        index += 1;
        continue;
      }
      if (!hasHunkBody && rawLine.startsWith("+++ ")) {
        const path = (rawLine.slice(4).split("\t")[0] ?? "").trim().replace(/^b\//, "");
        if (path.length > 0 && path !== "/dev/null" && filename === undefined) {
          filename = path;
        }
        hasHunkBody = true;
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(rawLine);
    if (hunkMatch) {
      hunkOldRemaining = hunkMatch[1] === undefined ? 1 : Number(hunkMatch[1]);
      hunkNewRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      hasHunkBody = true;
      pushLine("ctx", rawLine);
      continue;
    }

    if (rawLine.startsWith("+")) {
      hasChange = true;
      hasHunkBody = true;
      if (hunkNewRemaining > 0) hunkNewRemaining -= 1;
      pushLine("add", rawLine.slice(1));
    } else if (rawLine.startsWith("-")) {
      hasChange = true;
      hasHunkBody = true;
      if (hunkOldRemaining > 0) hunkOldRemaining -= 1;
      pushLine("del", rawLine.slice(1));
    } else if (rawLine.startsWith(" ")) {
      hasHunkBody = true;
      if (hunkOldRemaining > 0) hunkOldRemaining -= 1;
      if (hunkNewRemaining > 0) hunkNewRemaining -= 1;
      pushLine("ctx", rawLine.slice(1));
    } else {
      pushLine("ctx", rawLine);
    }
  }

  if (!hasChange || lines.length === 0) return null;
  return {
    type: "code-diff",
    filename,
    lines,
    ...(truncatedLineCount > 0 ? { truncatedLineCount } : {}),
  };
}

interface NiceAxisRange {
  readonly min: number;
  readonly max: number;
  readonly ticks: ReadonlyArray<number>;
}

export function computeNiceAxisMax(maxVal: number, ticks = 4): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return ticks;
  const rawStep = maxVal / ticks;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const niceNorm =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return niceNorm * magnitude * ticks;
}

export function computeNiceAxisRange(minVal: number, maxVal: number, ticks = 4): NiceAxisRange {
  const safeMin = Number.isFinite(minVal) ? minVal : 0;
  const safeMax = Number.isFinite(maxVal) ? maxVal : 0;
  if (safeMin >= 0) {
    const max = computeNiceAxisMax(safeMax, ticks);
    return {
      min: 0,
      max,
      ticks: Array.from({ length: ticks + 1 }, (_, step) => (max * step) / ticks),
    };
  }
  const lo = Math.min(0, safeMin);
  const hi = Math.max(0, safeMax);
  const span = hi - lo;
  const rawStep = span / ticks;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const niceNorm =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  const step = niceNorm * magnitude;
  const minStep = Math.floor(lo / step + 1e-9);
  const maxStep = Math.ceil(hi / step - 1e-9);
  const tickValues: Array<number> = [];
  for (let i = minStep; i <= maxStep; i += 1) {
    tickValues.push(i === 0 ? 0 : i * step);
  }
  return {
    min: minStep === 0 ? 0 : minStep * step,
    max: maxStep === 0 ? 0 : maxStep * step,
    ticks: tickValues,
  };
}

const FENCE_OPEN_PATTERN = /^([ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/;
const STANDALONE_IMAGE_LINE_PATTERN =
  /^[ \t]*!\[(?:[^\]\\]|\\.)*\]\((?:<[^>\n]+>|[^)\n]+)\)[ \t]*$/;

function parseFenceHeader(info: string): {
  readonly language: string;
  readonly title: string | null;
} {
  const trimmed = info.trim();
  if (trimmed.length === 0) return { language: "", title: null };
  const spaceIndex = trimmed.search(/\s/);
  const language = (spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)).toLowerCase();
  const rest = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1);
  const titleMatch = /(?:^|\s)title=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(rest);
  const title = titleMatch?.[1] ?? titleMatch?.[2] ?? titleMatch?.[3] ?? null;
  return { language, title };
}

function classifyFenceBlock(
  language: string,
  title: string | null,
  body: string,
): "visual" | "code-diff" | "prose" {
  if (language === "mermaid" && body.trim().length > 0) {
    return "visual";
  }
  if (isDiffFenceLanguage(language)) {
    return parseDiffFenceBlock(body, title) !== null ? "code-diff" : "prose";
  }
  if (isRichJsonFenceLanguage(language)) {
    const parsed = parseTreeChatRichBlock(body);
    if (parsed === null) return "prose";
    return parsed.type === "code-diff" ? "code-diff" : "visual";
  }
  return "prose";
}

/**
 * Splits top-level Markdown into prose, visual (charts/diagrams/mermaid/standalone images), and
 * code-diff segments so collapsed visual cards can compact lead prose while keeping figures visible.
 */
export function partitionTreeChatMarkdown(text: string): {
  readonly richKind: TreeChatCardRichKind;
  readonly segments: ReadonlyArray<TreeChatMarkdownSegment>;
} {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const segments: Array<TreeChatMarkdownSegment> = [];
  let proseBuffer: Array<string> = [];
  let hasVisual = false;
  let hasCodeDiff = false;

  const flushProse = () => {
    const joined = proseBuffer.join("\n").trim();
    proseBuffer = [];
    if (joined.length > 0) {
      segments.push({ key: `seg-${segments.length}-prose`, kind: "prose", markdown: joined });
    }
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const markerChar = marker[0]!;
      const markerLen = marker.length;
      const { language, title } = parseFenceHeader(fenceMatch[3] ?? "");
      const bodyLines: Array<string> = [];
      let endIndex = index + 1;
      let closed = false;
      while (endIndex < lines.length) {
        const candidate = lines[endIndex]!;
        const trimmedEnd = candidate.trim();
        if (
          trimmedEnd.length >= markerLen &&
          trimmedEnd[0] === markerChar &&
          /^[`~]+$/.test(trimmedEnd) &&
          trimmedEnd.split("").every((ch) => ch === markerChar)
        ) {
          closed = true;
          break;
        }
        bodyLines.push(candidate);
        endIndex += 1;
      }
      const rawFenceLines = lines.slice(index, closed ? endIndex + 1 : endIndex);
      const fenceKind = classifyFenceBlock(language, title, bodyLines.join("\n"));
      if (fenceKind === "visual") {
        hasVisual = true;
        flushProse();
        segments.push({
          key: `seg-${segments.length}-visual`,
          kind: "visual",
          markdown: rawFenceLines.join("\n"),
        });
      } else if (fenceKind === "code-diff") {
        hasCodeDiff = true;
        flushProse();
        segments.push({
          key: `seg-${segments.length}-code-diff`,
          kind: "code-diff",
          markdown: rawFenceLines.join("\n"),
        });
      } else {
        proseBuffer.push(...rawFenceLines);
      }
      index = closed ? endIndex + 1 : endIndex;
      continue;
    }

    if (STANDALONE_IMAGE_LINE_PATTERN.test(line)) {
      const prevBlank = index === 0 || lines[index - 1]!.trim().length === 0;
      const nextBlank = index === lines.length - 1 || lines[index + 1]!.trim().length === 0;
      if (prevBlank && nextBlank) {
        hasVisual = true;
        flushProse();
        segments.push({
          key: `seg-${segments.length}-visual`,
          kind: "visual",
          markdown: line.trim(),
        });
        index += 1;
        continue;
      }
    }

    proseBuffer.push(line);
    index += 1;
  }

  flushProse();

  const richKind: TreeChatCardRichKind = hasVisual ? "visual" : hasCodeDiff ? "code-diff" : "none";
  return { richKind, segments };
}

/** Extracts a readable summary label for rich fences in zoomed-out card previews. */
export function summarizeRichFenceForPreview(language: string, body: string): string {
  const normalizedLang = language.trim().toLowerCase();
  if (isRichJsonFenceLanguage(normalizedLang)) {
    const parsed = parseTreeChatRichBlock(body);
    if (parsed !== null) {
      if (parsed.type === "code-diff") {
        return parsed.filename ? `[diff: ${parsed.filename}]` : "[diff]";
      }
      return parsed.title.length > 0 ? `[${parsed.title}]` : `[${parsed.type}]`;
    }
  }
  if (isDiffFenceLanguage(normalizedLang)) {
    const parsed = parseDiffFenceBlock(body);
    if (parsed !== null) {
      return parsed.filename ? `[diff: ${parsed.filename}]` : "[diff]";
    }
  }
  if (normalizedLang === "mermaid") {
    return "[diagram]";
  }
  return "[code]";
}
