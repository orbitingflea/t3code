import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  use,
  useId,
} from "react";

import { TreeChatRichInteractionContext } from "./TreeChatImageLightbox";
import {
  computeNiceAxisMax,
  computeNiceAxisRange,
  richColorCssVar,
  type TreeChatArchitectureBlock,
  type TreeChatBarChartBlock,
  type TreeChatCodeDiffBlock,
  type TreeChatGroupedBarBlock,
  type TreeChatLineChartBlock,
  type TreeChatMetricCompareBlock,
  type TreeChatRichBlock,
} from "./treeChatRichBlocks";

interface RichItemCallbacks {
  readonly onQuote?: ((quoteText: string) => void) | undefined;
  readonly onShowTooltip: (text: string, clientX: number, clientY: number) => void;
  readonly onHideTooltip: () => void;
}

const RICH_BLOCK_CLASS = "mt-2.5 border-t border-border pt-2.5 tabular-nums select-none";
const RICH_TITLE_CLASS = "mb-2 text-xs leading-snug font-semibold text-foreground";
const RICH_LEGEND_CLASS = "mb-1.5 flex flex-wrap gap-2.5 text-xs text-muted-foreground";
const RICH_LEGEND_ITEM_CLASS = "inline-flex items-center gap-1.5";
const RICH_SVG_CLASS = "block h-auto w-full overflow-visible";
const RICH_HIT_CLASS =
  "cursor-pointer outline-none transition-opacity duration-150 hover:opacity-85 focus-visible:rounded-xs focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

function interactiveRichProps(tooltip: string, quoteText: string, callbacks: RichItemCallbacks) {
  return {
    tabIndex: 0,
    role: "button" as const,
    "aria-label": tooltip,
    "data-slot": "tree-chat-rich-hit",
    "data-rich-quote": quoteText,
    onPointerEnter: (event: ReactPointerEvent) => {
      callbacks.onShowTooltip(tooltip, event.clientX, event.clientY);
    },
    onPointerMove: (event: ReactPointerEvent) => {
      callbacks.onShowTooltip(tooltip, event.clientX, event.clientY);
    },
    onPointerLeave: () => {
      callbacks.onHideTooltip();
    },
    onPointerDown: (event: ReactPointerEvent) => {
      event.stopPropagation();
    },
    onMouseUp: (event: ReactMouseEvent) => {
      event.stopPropagation();
    },
    onClick: (event: ReactMouseEvent) => {
      event.stopPropagation();
      callbacks.onHideTooltip();
      callbacks.onQuote?.(quoteText);
    },
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        callbacks.onHideTooltip();
        callbacks.onQuote?.(quoteText);
      }
    },
  };
}

function truncateSvgLabel(label: string, maxChars: number): string {
  if (label.length <= maxChars) return label;
  return `${label.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatAxisTick(value: number): string {
  const clean = Object.is(value, -0) ? 0 : value;
  if (Number.isInteger(clean)) return String(clean);
  return Number(clean.toFixed(2)).toString();
}

function BarChartView(props: {
  readonly block: TreeChatBarChartBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const hasNegative = block.series.some((item) => item.value < 0);
  const total = block.series.reduce((sum, item) => sum + item.value, 0) || 1;
  const minVal = hasNegative ? Math.min(0, ...block.series.map((item) => item.value)) : 0;
  const maxVal = hasNegative
    ? Math.max(0, ...block.series.map((item) => item.value))
    : Math.max(1, ...block.series.map((item) => item.value));
  const span = maxVal - minVal || 1;

  const W = 388;
  const rowH = 30;
  const padTop = 3;
  const labelW = 144;
  const valueW = 58;
  const trackW = W - labelW - valueW - 8;
  const zeroX = labelW + ((0 - minVal) / span) * trackW;
  const H = padTop + block.series.length * rowH + 4;

  return (
    <div data-slot="tree-chat-rich-block" data-rich-type="bar-chart" className={RICH_BLOCK_CLASS}>
      {block.title.length > 0 ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      <svg className={RICH_SVG_CLASS} viewBox={`0 0 ${W} ${H}`} height={H}>
        {block.series.map((item, idx) => {
          const y = padTop + idx * rowH;
          const pct = ((item.value / total) * 100).toFixed(1);
          const rawW = (Math.abs(item.value) / span) * trackW;
          const barW = hasNegative
            ? item.value === 0
              ? 2
              : Math.min(
                  item.value < 0 ? zeroX - labelW : labelW + trackW - zeroX,
                  Math.max(4, rawW),
                )
            : Math.max(4, (item.value / maxVal) * trackW);
          const barX = hasNegative ? (item.value < 0 ? zeroX - barW : zeroX) : labelW;
          const color = richColorCssVar(item.color, idx);
          const suffix = hasNegative ? "" : ` (${pct}%)`;
          const tooltip = `${item.label}: ${item.value}${block.unit}${suffix}`;
          const quotePrefix = block.title.length > 0 ? `${block.title} · ` : "";
          const quoteText = `${quotePrefix}${item.label}: ${item.value}${block.unit}${suffix}`;

          return (
            <g
              key={item.key}
              className={RICH_HIT_CLASS}
              {...interactiveRichProps(tooltip, quoteText, callbacks)}
            >
              <rect x={0} y={y} width={W} height={rowH - 2} rx={5} fill="transparent" />
              <text x={2} y={y + 19} fill="var(--muted-foreground)" fontSize={12}>
                {truncateSvgLabel(item.label, 20)}
              </text>
              <rect
                x={labelW}
                y={y + 7}
                width={trackW}
                height={14}
                rx={4}
                fill="var(--tree-rich-track)"
              />
              <rect x={barX} y={y + 7} width={barW} height={14} rx={4} fill={color} />
              <text
                x={W - 2}
                y={y + 19}
                textAnchor="end"
                fill="var(--foreground)"
                fontSize={12}
                fontWeight={600}
              >
                {`${item.value}${block.unit}`}
              </text>
            </g>
          );
        })}
        {hasNegative ? (
          <line
            x1={zeroX}
            y1={padTop + 4}
            x2={zeroX}
            y2={H - 6}
            stroke="var(--muted-foreground)"
            strokeOpacity={0.5}
            strokeWidth={1}
          />
        ) : null}
      </svg>
      {block.note ? (
        <p className="mt-1.5 mb-0 text-xs leading-snug text-muted-foreground">{block.note}</p>
      ) : null}
    </div>
  );
}

function LineChartView(props: {
  readonly block: TreeChatLineChartBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const allVals = block.series.flatMap((series) => series.values);
  const rawMin = allVals.length > 0 ? Math.min(...allVals) : 0;
  const rawMax = allVals.length > 0 ? Math.max(...allVals) : 0;
  const axis = computeNiceAxisRange(rawMin, rawMax, 4);
  const axisSpan = axis.max - axis.min || 1;

  const W = 388;
  const H = 156;
  const padL = 42;
  const padR = 14;
  const padT = 10;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xCount = block.xLabelItems.length;
  const xAt = (index: number) =>
    xCount <= 1 ? padL + plotW / 2 : padL + (index / (xCount - 1)) * plotW;
  const yAt = (value: number) => padT + plotH - ((value - axis.min) / axisSpan) * plotH;
  const quotePrefix = block.title.length > 0 ? `${block.title} · ` : "";

  return (
    <div data-slot="tree-chat-rich-block" data-rich-type="line-chart" className={RICH_BLOCK_CLASS}>
      {block.title.length > 0 ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      <div className={RICH_LEGEND_CLASS}>
        {block.series.map((series, idx) => (
          <span key={series.key} className={RICH_LEGEND_ITEM_CLASS}>
            <span
              className="inline-block size-2.5 flex-none rounded-xs"
              style={{ backgroundColor: richColorCssVar(series.color, idx) }}
            />
            <span>{series.name}</span>
          </span>
        ))}
      </div>
      <svg className={RICH_SVG_CLASS} viewBox={`0 0 ${W} ${H}`} height={H}>
        {axis.ticks.map((val) => {
          const y = yAt(val);
          const isZeroLine = axis.min < 0 && val === 0;
          return (
            <g key={val}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke={isZeroLine ? "var(--muted-foreground)" : "var(--border)"}
                strokeOpacity={isZeroLine ? 0.5 : 1}
                strokeWidth={1}
              />
              <text
                x={padL - 6}
                y={y + 4}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize={11.5}
              >
                {formatAxisTick(val)}
              </text>
            </g>
          );
        })}

        {block.xLabelItems.map((item, idx) => (
          <text
            key={item.key}
            x={xAt(idx)}
            y={H - 6}
            textAnchor="middle"
            fill="var(--muted-foreground)"
            fontSize={11.5}
          >
            {truncateSvgLabel(item.label, 10)}
          </text>
        ))}

        {block.series.map((series, seriesIdx) => {
          if (series.values.length === 0) return null;
          const color = richColorCssVar(series.color, seriesIdx);
          const d = series.values
            .map((val, i) => `${i === 0 ? "M" : "L"} ${xAt(i).toFixed(1)} ${yAt(val).toFixed(1)}`)
            .join(" ");
          return (
            <path
              key={series.key}
              d={d}
              fill="none"
              stroke={color}
              strokeWidth={2.2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          );
        })}

        {block.series.map((series, seriesIdx) => {
          const color = richColorCssVar(series.color, seriesIdx);
          return series.points.map((point, pointIdx) => {
            const cx = xAt(pointIdx);
            const cy = yAt(point.value);
            const tooltip = `${point.xLabel} · ${series.name}: ${point.value}${block.unit}`;
            const quoteText = `${quotePrefix}${point.xLabel} ${series.name} = ${point.value}${block.unit}`;
            return (
              <g
                key={point.key}
                className={RICH_HIT_CLASS}
                {...interactiveRichProps(tooltip, quoteText, callbacks)}
              >
                <circle cx={cx} cy={cy} r={10} fill="transparent" />
                <circle cx={cx} cy={cy} r={4} fill={color} stroke="var(--card)" strokeWidth={1.6} />
              </g>
            );
          });
        })}
      </svg>
    </div>
  );
}

function GroupedBarView(props: {
  readonly block: TreeChatGroupedBarBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const allVals = block.series
    .flatMap((series) => series.values)
    .filter((value): value is number => value !== null);
  const rawMin = allVals.length > 0 ? Math.min(...allVals) : 0;
  const rawMax = allVals.length > 0 ? Math.max(...allVals) : 0;
  const hasNegative = rawMin < 0;
  const axis = hasNegative
    ? computeNiceAxisRange(
        rawMin,
        block.max !== undefined ? Math.max(block.max, rawMax) : rawMax,
        4,
      )
    : (() => {
        const maxVal = block.max ?? computeNiceAxisMax(Math.max(0, rawMax), 4);
        return { min: 0, max: maxVal, ticks: [0, maxVal * 0.5, maxVal] };
      })();
  const axisSpan = axis.max - axis.min || 1;

  const W = 388;
  const H = 160;
  const padL = hasNegative ? 42 : 36;
  const padR = 8;
  const padT = 10;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yAt = (value: number) => padT + plotH - ((value - axis.min) / axisSpan) * plotH;
  const zeroY = yAt(0);

  const catCount = Math.max(1, block.categoryItems.length);
  const groupW = plotW / catCount;
  const innerPad = Math.min(10, groupW * 0.14);
  const barGap = 4;
  const seriesCount = Math.max(1, block.series.length);
  const barW = Math.max(6, (groupW - innerPad * 2 - barGap * (seriesCount - 1)) / seriesCount);
  const quotePrefix = block.title.length > 0 ? `${block.title} · ` : "";

  return (
    <div data-slot="tree-chat-rich-block" data-rich-type="grouped-bar" className={RICH_BLOCK_CLASS}>
      {block.title.length > 0 ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      <div className={RICH_LEGEND_CLASS}>
        {block.series.map((series, idx) => (
          <span key={series.key} className={RICH_LEGEND_ITEM_CLASS}>
            <span
              className="inline-block size-2.5 flex-none rounded-xs"
              style={{ backgroundColor: richColorCssVar(series.color, idx) }}
            />
            <span>{series.name}</span>
          </span>
        ))}
      </div>
      <svg className={RICH_SVG_CLASS} viewBox={`0 0 ${W} ${H}`} height={H}>
        {axis.ticks.map((tick) => {
          const y = yAt(tick);
          const isZeroLine = hasNegative && tick === 0;
          return (
            <g key={tick}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke={isZeroLine ? "var(--muted-foreground)" : "var(--border)"}
                strokeOpacity={isZeroLine ? 0.5 : 1}
                strokeWidth={1}
              />
              <text
                x={padL - 6}
                y={y + 4}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize={11.5}
              >
                {formatAxisTick(tick)}
              </text>
            </g>
          );
        })}

        {block.categoryItems.map((category) => {
          const gx = padL + category.index * groupW;
          return (
            <g key={category.key}>
              <text
                x={gx + groupW / 2}
                y={H - 8}
                textAnchor="middle"
                fill="var(--muted-foreground)"
                fontSize={11.5}
              >
                {truncateSvgLabel(category.label, 12)}
              </text>
              {block.series.map((series, seriesIdx) => {
                const val = series.values[category.index] ?? null;
                if (val === null) return null;
                const bh = Math.max(2, (Math.abs(val) / axisSpan) * plotH);
                const bx = gx + innerPad + seriesIdx * (barW + barGap);
                const by = val < 0 ? zeroY : zeroY - bh;
                const color = richColorCssVar(series.color, seriesIdx);
                const suffix = block.max !== undefined ? ` / ${block.max}` : block.unit;
                const tooltip = `${series.name} · ${category.label}: ${val}${suffix}`;
                const quoteText = `${quotePrefix}${series.name} (${category.label} = ${val}${suffix})`;
                return (
                  <rect
                    key={`${category.key}-${series.key}`}
                    x={bx}
                    y={by}
                    width={barW}
                    height={bh}
                    rx={3}
                    fill={color}
                    className={RICH_HIT_CLASS}
                    {...interactiveRichProps(tooltip, quoteText, callbacks)}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

interface ArchBox {
  readonly id: string;
  readonly label: string;
  readonly sub?: string | undefined;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function layoutArchitectureNodes(
  nodes: TreeChatArchitectureBlock["nodes"],
  width: number,
): { readonly boxes: ReadonlyMap<string, ArchBox>; readonly height: number } {
  const boxes = new Map<string, ArchBox>();
  const count = nodes.length;
  if (count === 4) {
    const boxW = 162;
    const boxH = 44;
    const coords = [
      { x: 4, y: 8 },
      { x: 222, y: 8 },
      { x: 222, y: 74 },
      { x: 4, y: 74 },
    ] as const;
    nodes.forEach((node, idx) => {
      const pos = coords[idx]!;
      boxes.set(node.id, { ...node, x: pos.x, y: pos.y, w: boxW, h: boxH });
    });
    return { boxes, height: 126 };
  }

  const cols = count <= 3 ? Math.max(1, count) : 3;
  const gapX = cols === 3 ? 14 : 18;
  const gapY = 22;
  const padX = 4;
  const padY = 8;
  const boxW = Math.floor((width - padX * 2 - gapX * (cols - 1)) / cols);
  const boxH = 46;
  const rows = Math.ceil(count / cols);

  nodes.forEach((node, idx) => {
    const row = Math.floor(idx / cols);
    const col = idx % cols;
    const rowItems = row === rows - 1 ? count - row * cols : cols;
    const rowWidth = rowItems * boxW + Math.max(0, rowItems - 1) * gapX;
    const rowOffsetX = Math.round((width - rowWidth) / 2);
    boxes.set(node.id, {
      ...node,
      x: rowOffsetX + col * (boxW + gapX),
      y: padY + row * (boxH + gapY),
      w: boxW,
      h: boxH,
    });
  });

  return { boxes, height: Math.max(66, padY * 2 + rows * boxH + Math.max(0, rows - 1) * gapY) };
}

function ArchitectureView(props: {
  readonly block: TreeChatArchitectureBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const rawId = useId();
  const markerId = `tree-rich-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const W = 388;
  const { boxes, height: H } = layoutArchitectureNodes(block.nodes, W);
  const quotePrefix = block.title.length > 0 ? `${block.title} · ` : "";

  return (
    <div
      data-slot="tree-chat-rich-block"
      data-rich-type="architecture"
      className={RICH_BLOCK_CLASS}
    >
      {block.title.length > 0 ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      <svg className={RICH_SVG_CLASS} viewBox={`0 0 ${W} ${H}`} height={H}>
        <defs>
          <marker
            id={markerId}
            viewBox="0 0 10 10"
            refX={8}
            refY={5}
            markerWidth={6}
            markerHeight={6}
            orient="auto-start-reverse"
          >
            <path d="M 1 1 L 9 5 L 1 9 z" fill="var(--muted-foreground)" />
          </marker>
        </defs>

        {block.edgeItems.map((edge) => {
          const a = boxes.get(edge.from);
          const b = boxes.get(edge.to);
          if (!a || !b) return null;
          let x1: number;
          let y1: number;
          let x2: number;
          let y2: number;
          if (Math.abs(a.y - b.y) < 10) {
            if (b.x > a.x) {
              x1 = a.x + a.w;
              y1 = a.y + a.h / 2;
              x2 = b.x - 2;
              y2 = b.y + b.h / 2;
            } else {
              x1 = a.x;
              y1 = a.y + a.h / 2;
              x2 = b.x + b.w + 2;
              y2 = b.y + b.h / 2;
            }
          } else if (b.y > a.y) {
            x1 = a.x + a.w / 2;
            y1 = a.y + a.h;
            x2 = b.x + b.w / 2;
            y2 = b.y - 2;
          } else {
            x1 = a.x + a.w / 2;
            y1 = a.y;
            x2 = b.x + b.w / 2;
            y2 = b.y + b.h + 2;
          }
          return (
            <line
              key={edge.key}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke="var(--muted-foreground)"
              strokeWidth={1.5}
              markerEnd={`url(#${markerId})`}
            />
          );
        })}

        {[...boxes.values()].map((box) => {
          const detail = box.sub ? `${box.label} (${box.sub})` : box.label;
          const quoteText = `${quotePrefix}${detail}`;
          const maxLabelChars = Math.max(8, Math.floor(box.w / 8.5));
          return (
            <g
              key={box.id}
              className={RICH_HIT_CLASS}
              {...interactiveRichProps(detail, quoteText, callbacks)}
            >
              <rect
                x={box.x}
                y={box.y}
                width={box.w}
                height={box.h}
                rx={8}
                fill="var(--tree-rich-surface)"
                stroke="var(--border)"
                strokeWidth={1}
              />
              <text
                x={box.x + box.w / 2}
                y={box.sub ? box.y + 19 : box.y + 27}
                textAnchor="middle"
                fill="var(--foreground)"
                fontSize={12}
                fontWeight={600}
              >
                {truncateSvgLabel(box.label, maxLabelChars)}
              </text>
              {box.sub ? (
                <text
                  x={box.x + box.w / 2}
                  y={box.y + 35}
                  textAnchor="middle"
                  fill="var(--muted-foreground)"
                  fontSize={11}
                >
                  {truncateSvgLabel(box.sub, maxLabelChars + 2)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function CodeDiffView(props: {
  readonly block: TreeChatCodeDiffBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const headerLabel = block.filename || block.title || "diff";

  return (
    <div data-slot="tree-chat-rich-block" data-rich-type="code-diff" className={RICH_BLOCK_CLASS}>
      {block.title ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      {block.filename ? (
        <div
          data-slot="tree-chat-diff-header"
          className="rounded-t-md border border-b-0 border-border bg-(--tree-rich-surface) px-2 py-1 font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          {block.filename}
        </div>
      ) : null}
      <div
        data-slot="tree-chat-diff-wrap"
        data-has-header={block.filename ? "true" : "false"}
        className="relative"
      >
        <div
          data-slot="tree-chat-diff-lines"
          className={
            block.filename
              ? "overflow-hidden rounded-b-md border border-border bg-(--tree-rich-surface) font-mono text-xs leading-normal"
              : "overflow-hidden rounded-md border border-border bg-(--tree-rich-surface) font-mono text-xs leading-normal"
          }
        >
          {block.lines.map((line) => {
            const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
            const trimmed = line.text.trim();
            const tooltip = `Quote line: ${prefix} ${trimmed}`;
            const quoteText = `${headerLabel}: ${prefix} ${trimmed}`;
            const lineToneClass =
              line.kind === "add"
                ? "bg-(--tree-rich-add-bg) text-(--tree-rich-add-fg)"
                : line.kind === "del"
                  ? "bg-(--tree-rich-del-bg) text-(--tree-rich-del-fg)"
                  : "text-foreground";
            return (
              <div
                key={line.key}
                data-kind={line.kind}
                className={`flex gap-1.5 px-2 py-0.5 break-all whitespace-pre-wrap hover:brightness-95 ${lineToneClass} ${RICH_HIT_CLASS}`}
                {...interactiveRichProps(tooltip, quoteText, callbacks)}
              >
                <span className="w-2.5 flex-none opacity-80 select-none" aria-hidden="true">
                  {prefix}
                </span>
                <span className="min-w-0 flex-1">{line.text}</span>
              </div>
            );
          })}
          {block.truncatedLineCount !== undefined && block.truncatedLineCount > 0 ? (
            <div
              data-slot="tree-chat-diff-truncated"
              className="border-t border-border px-2 py-1 text-2xs text-muted-foreground"
            >
              {`… ${block.truncatedLineCount} more ${block.truncatedLineCount === 1 ? "line" : "lines"} omitted`}
            </div>
          ) : null}
        </div>
        <div data-slot="tree-chat-diff-fade" aria-hidden="true" />
      </div>
    </div>
  );
}

function MetricCompareView(props: {
  readonly block: TreeChatMetricCompareBlock;
  readonly callbacks: RichItemCallbacks;
}) {
  const { block, callbacks } = props;
  const quotePrefix = block.title.length > 0 ? `${block.title} · ` : "";

  return (
    <div
      data-slot="tree-chat-rich-block"
      data-rich-type="metric-compare"
      className={RICH_BLOCK_CLASS}
    >
      {block.title.length > 0 ? <div className={RICH_TITLE_CLASS}>{block.title}</div> : null}
      <div className="flex flex-col gap-1">
        {block.metrics.map((metric) => {
          const deltaSuffix = metric.delta ? ` (${metric.delta})` : "";
          const tooltip = `${metric.label}: ${metric.before} → ${metric.after}${deltaSuffix}`;
          const quoteText = `${quotePrefix}${tooltip}`;
          return (
            <div
              key={metric.key}
              className={`flex items-center justify-between gap-2 rounded-md bg-(--tree-rich-surface) px-2 py-1.5 text-xs hover:bg-(--tree-rich-track) ${RICH_HIT_CLASS}`}
              {...interactiveRichProps(tooltip, quoteText, callbacks)}
            >
              <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                {metric.label}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 tabular-nums">
                <span className="text-muted-foreground">{metric.before}</span>
                <span aria-hidden="true" className="text-muted-foreground">
                  →
                </span>
                <span className="font-semibold text-foreground">{metric.after}</span>
                {metric.delta ? (
                  <span className="min-w-10 text-right font-semibold text-(--tree-rich-live)">
                    {metric.delta}
                  </span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TreeChatRichBlockView(props: {
  readonly block: TreeChatRichBlock;
  readonly onQuote?: ((quoteText: string) => void) | undefined;
}) {
  const interaction = use(TreeChatRichInteractionContext);
  const callbacks: RichItemCallbacks = {
    onQuote: props.onQuote,
    onShowTooltip: interaction.onShowTooltip,
    onHideTooltip: interaction.onHideTooltip,
  };

  switch (props.block.type) {
    case "bar-chart":
      return <BarChartView block={props.block} callbacks={callbacks} />;
    case "line-chart":
      return <LineChartView block={props.block} callbacks={callbacks} />;
    case "grouped-bar":
      return <GroupedBarView block={props.block} callbacks={callbacks} />;
    case "architecture":
      return <ArchitectureView block={props.block} callbacks={callbacks} />;
    case "code-diff":
      return <CodeDiffView block={props.block} callbacks={callbacks} />;
    case "metric-compare":
      return <MetricCompareView block={props.block} callbacks={callbacks} />;
  }
}
