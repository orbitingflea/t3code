import { useId, useLayoutEffect, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import type {
  ForecastSeriesResult,
  ForecastTimelinePoint,
  ResetStepEvent,
} from "./quotaForecastMath";

interface HoverReadout {
  readonly x: number;
  readonly y: number;
  readonly tsMs: number;
  readonly remainingPct: number;
  readonly phase: "history" | "forecast";
  readonly resetEvents: ReadonlyArray<ResetStepEvent>;
}

const PAD_LEFT = 42;
const PAD_RIGHT = 14;
const PAD_TOP = 24;
const PAD_BOTTOM = 28;
const Y_TICKS = [0, 25, 50, 75, 100] as const;

function formatAxisTick(tsMs: number, nowMs: number, spanMs: number): string {
  const diffMs = tsMs - nowMs;
  if (Math.abs(diffMs) < 90_000) return "Now";
  if (spanMs <= 48 * 3_600_000) {
    const hours = Math.round(diffMs / 3_600_000);
    if (hours === 0) return "Now";
    return hours > 0 ? `+${hours}h` : `${hours}h`;
  }
  const date = new Date(tsMs);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatTooltipTime(tsMs: number): string {
  const date = new Date(tsMs);
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function buildPolylinePath(
  points: ReadonlyArray<ForecastTimelinePoint>,
  toX: (ts: number) => number,
  toY: (pct: number) => number,
): string {
  if (points.length === 0) return "";
  let path = "";
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const cmd = i === 0 ? "M" : "L";
    path += `${cmd}${toX(pt.tsMs).toFixed(1)},${toY(pt.remainingPct).toFixed(1)} `;
  }
  return path.trim();
}

function buildAreaPath(
  points: ReadonlyArray<ForecastTimelinePoint>,
  toX: (ts: number) => number,
  toY: (pct: number) => number,
  baselineY: number,
): string {
  if (points.length < 2) return "";
  const line = buildPolylinePath(points, toX, toY);
  const firstX = toX(points[0]!.tsMs).toFixed(1);
  const lastX = toX(points[points.length - 1]!.tsMs).toFixed(1);
  return `${line} L${lastX},${baselineY.toFixed(1)} L${firstX},${baselineY.toFixed(1)} Z`;
}

function computeXTicks(
  startMs: number,
  nowMs: number,
  endMs: number,
  plotWidth: number,
): ReadonlyArray<number> {
  const spanMs = endMs - startMs;
  if (spanMs <= 0) return [nowMs];
  const maxTicks = Math.max(3, Math.min(7, Math.floor(plotWidth / 92)));
  const candidates = [
    3_600_000,
    2 * 3_600_000,
    3 * 3_600_000,
    6 * 3_600_000,
    12 * 3_600_000,
    24 * 3_600_000,
    48 * 3_600_000,
    4 * 24 * 3_600_000,
    7 * 24 * 3_600_000,
    10 * 24 * 3_600_000,
    14 * 24 * 3_600_000,
  ];
  let step = candidates[candidates.length - 1]!;
  for (const candidate of candidates) {
    if (spanMs / candidate <= maxTicks) {
      step = candidate;
      break;
    }
  }
  const edgeGapMs = (64 / plotWidth) * spanMs;
  const ticks: number[] = [];
  if (nowMs - startMs >= edgeGapMs) ticks.push(startMs);
  const firstOffset = Math.ceil((startMs - nowMs) / step);
  const lastOffset = Math.floor((endMs - nowMs) / step);
  for (let k = firstOffset; k <= lastOffset; k += 1) {
    const ts = nowMs + k * step;
    if (k === 0 || (ts - startMs >= edgeGapMs && endMs - ts >= edgeGapMs)) ticks.push(ts);
  }
  ticks.push(endMs);
  return ticks;
}

function sampleSeriesAt(
  series: ForecastSeriesResult,
  targetTsMs: number,
  toX: (ts: number) => number,
  toY: (pct: number) => number,
): HoverReadout | null {
  const targetX = toX(targetTsMs);
  // Prefer snapping to an explicit refill step when the pointer is within 10px of one.
  let snappedStep: ForecastTimelinePoint | null = null;
  let bestStepDist = 11;
  for (const pt of series.forecastPoints) {
    if (!pt.resetEvents?.length) continue;
    const dist = Math.abs(toX(pt.tsMs) - targetX);
    if (dist < bestStepDist) {
      bestStepDist = dist;
      snappedStep = pt;
    }
  }
  if (snappedStep) {
    return {
      x: toX(snappedStep.tsMs),
      y: toY(snappedStep.remainingPct),
      tsMs: snappedStep.tsMs,
      remainingPct: snappedStep.remainingPct,
      phase: "forecast",
      resetEvents: snappedStep.resetEvents ?? [],
    };
  }

  const isHistory = targetTsMs <= series.nowMs && series.historyPoints.length > 0;
  const pts = isHistory ? series.historyPoints : series.forecastPoints;
  if (pts.length === 0) return null;

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (targetTsMs <= first.tsMs) {
    return {
      x: toX(first.tsMs),
      y: toY(first.remainingPct),
      tsMs: first.tsMs,
      remainingPct: first.remainingPct,
      phase: first.phase,
      resetEvents: [],
    };
  }
  if (targetTsMs >= last.tsMs) {
    return {
      x: toX(last.tsMs),
      y: toY(last.remainingPct),
      tsMs: last.tsMs,
      remainingPct: last.remainingPct,
      phase: last.phase,
      resetEvents: [],
    };
  }

  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    if (curr.tsMs < targetTsMs) continue;
    const span = curr.tsMs - prev.tsMs;
    const ratio = span > 0 ? (targetTsMs - prev.tsMs) / span : 1;
    const pct = prev.remainingPct + (curr.remainingPct - prev.remainingPct) * ratio;
    return {
      x: toX(targetTsMs),
      y: toY(pct),
      tsMs: targetTsMs,
      remainingPct: pct,
      phase: curr.phase,
      resetEvents: [],
    };
  }
  return null;
}

export function QuotaForecastChart({
  series,
  color,
  providerLabel,
  formatHoverValue,
}: {
  readonly series: ForecastSeriesResult;
  readonly color: string;
  readonly providerLabel: string;
  readonly formatHoverValue?: (remainingPct: number) => string;
}) {
  const gradientPrefix = useId().replace(/:/g, "");
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  const [activeTsMs, setActiveTsMs] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures chart container width for crisp pixel-aligned SVG typography via ResizeObserver
  useLayoutEffect(() => {
    if (!container) return;
    const measure = () => {
      const next = Math.round(container.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    measure();
    return observeResize(container, measure);
  }, [container]);

  const height = width < 480 ? 224 : 264;
  const plotLeft = PAD_LEFT;
  const plotRight = Math.max(plotLeft + 80, width - PAD_RIGHT);
  const plotWidth = plotRight - plotLeft;
  const plotTop = PAD_TOP;
  const plotBottom = height - PAD_BOTTOM;
  const plotHeight = plotBottom - plotTop;
  const spanMs = Math.max(1, series.endMs - series.startMs);

  const toX = (tsMs: number) => plotLeft + ((tsMs - series.startMs) / spanMs) * plotWidth;
  const toY = (pct: number) => plotBottom - (Math.max(0, Math.min(100, pct)) / 100) * plotHeight;
  const fromClientX = (clientX: number, rect: DOMRect): number => {
    const localX = Math.max(plotLeft, Math.min(plotRight, clientX - rect.left));
    const ratio = (localX - plotLeft) / plotWidth;
    return series.startMs + ratio * spanMs;
  };

  const nowX = toX(series.nowMs);
  const historyLine = buildPolylinePath(series.historyPoints, toX, toY);
  const historyArea = buildAreaPath(series.historyPoints, toX, toY, plotBottom);
  const forecastLine = buildPolylinePath(series.forecastPoints, toX, toY);
  const forecastArea = buildAreaPath(series.forecastPoints, toX, toY, plotBottom);
  const xTicks = computeXTicks(series.startMs, series.nowMs, series.endMs, plotWidth);
  const resetMarkers = series.forecastPoints.filter((pt) => Boolean(pt.resetEvents?.length));
  const depletionX =
    series.firstDepletionAtMs !== null &&
    series.firstDepletionAtMs >= series.nowMs &&
    series.firstDepletionAtMs <= series.endMs
      ? toX(series.firstDepletionAtMs)
      : null;

  const hover = activeTsMs !== null ? sampleSeriesAt(series, activeTsMs, toX, toY) : null;
  const tooltipLeft = hover
    ? Math.max(8, Math.min(width - 216, hover.x > width * 0.62 ? hover.x - 214 : hover.x + 12))
    : 0;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        ref={setContainer}
        className="relative w-full min-w-0 select-none"
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") setActiveTsMs(null);
        }}
      >
        <svg
          role="img"
          aria-label={`${providerLabel} pooled quota history and sawtooth forecast`}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full touch-pan-y overflow-visible"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setActiveTsMs(fromClientX(event.clientX, rect));
          }}
          onPointerDown={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setActiveTsMs(fromClientX(event.clientX, rect));
          }}
        >
          <defs>
            <linearGradient id={`${gradientPrefix}-hist`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.20" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-proj`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.10" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {Y_TICKS.map((tick) => {
            const y = toY(tick);
            return (
              <g key={tick}>
                <line
                  x1={plotLeft}
                  y1={y}
                  x2={plotRight}
                  y2={y}
                  stroke="var(--border)"
                  strokeOpacity={tick === 0 ? 0.9 : 0.45}
                  strokeWidth={1}
                />
                <text
                  x={plotLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  fontSize="12"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {tick}%
                </text>
              </g>
            );
          })}

          {xTicks.map((tick) => {
            const x = toX(tick);
            const isNowTick = Math.abs(tick - series.nowMs) < 90_000;
            return (
              <text
                key={tick}
                x={x}
                y={height - 6}
                textAnchor={x - plotLeft < 24 ? "start" : plotRight - x < 24 ? "end" : "middle"}
                fill={isNowTick ? "var(--foreground)" : "var(--muted-foreground)"}
                fontWeight={isNowTick ? 500 : 400}
                fontSize="12"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {formatAxisTick(tick, series.nowMs, spanMs)}
              </text>
            );
          })}

          <line
            x1={nowX}
            y1={plotTop - 4}
            x2={nowX}
            y2={plotBottom}
            stroke="var(--muted-foreground)"
            strokeOpacity={0.5}
            strokeDasharray="3 3"
            strokeWidth={1}
          />
          <text
            x={nowX}
            y={12}
            textAnchor="middle"
            fill="var(--muted-foreground)"
            fontSize="11"
            fontWeight={500}
          >
            Now
          </text>

          {historyArea ? <path d={historyArea} fill={`url(#${gradientPrefix}-hist)`} /> : null}
          {forecastArea ? <path d={forecastArea} fill={`url(#${gradientPrefix}-proj)`} /> : null}

          {historyLine ? (
            <path
              d={historyLine}
              fill="none"
              stroke={color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {forecastLine ? (
            <path
              d={forecastLine}
              fill="none"
              stroke={color}
              strokeWidth={2}
              strokeDasharray="6 4"
              strokeLinejoin="miter"
            />
          ) : null}

          {resetMarkers.map((pt) => (
            <circle
              key={`${pt.tsMs}-${pt.remainingPct}`}
              cx={toX(pt.tsMs)}
              cy={toY(pt.remainingPct)}
              r={3.2}
              fill="var(--background)"
              stroke={color}
              strokeWidth={1.8}
            />
          ))}

          {depletionX !== null ? (
            <circle
              cx={depletionX}
              cy={toY(0)}
              r={4}
              fill="var(--background)"
              stroke="var(--destructive)"
              strokeWidth={2}
            />
          ) : null}

          {hover ? (
            <g>
              <line
                x1={hover.x}
                y1={plotTop}
                x2={hover.x}
                y2={plotBottom}
                stroke="var(--foreground)"
                strokeOpacity={0.28}
                strokeWidth={1}
              />
              <circle
                cx={hover.x}
                cy={hover.y}
                r={4.2}
                fill={color}
                stroke="var(--background)"
                strokeWidth={2}
              />
            </g>
          ) : null}
        </svg>

        {hover ? (
          <div
            className="pointer-events-none absolute top-7 z-20 w-52 rounded-md border border-border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-sm"
            style={{ left: `${tooltipLeft}px` }}
          >
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>{formatTooltipTime(hover.tsMs)}</span>
              <span>{hover.phase === "history" ? "History" : "Forecast"}</span>
            </div>
            <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {formatHoverValue
                ? formatHoverValue(hover.remainingPct)
                : `${Math.round(hover.remainingPct)}% left`}
            </div>
            {hover.resetEvents.length > 0 ? (
              <div className="mt-1 space-y-0.5 border-t border-border/60 pt-1 text-muted-foreground">
                {hover.resetEvents.map((event) => (
                  <div
                    key={event.accountId}
                    className="flex items-baseline justify-between gap-2 tabular-nums"
                  >
                    <span className="truncate text-foreground">{event.accountLabel}</span>
                    <span className="shrink-0">+{Math.round(event.gainPct)}%</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 ps-10 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <svg width="16" height="4" aria-hidden>
            <line x1="0" y1="2" x2="16" y2="2" stroke={color} strokeWidth="2" />
          </svg>
          History
        </span>
        <span className="inline-flex items-center gap-1.5">
          <svg width="16" height="4" aria-hidden>
            <line
              x1="0"
              y1="2"
              x2="16"
              y2="2"
              stroke={color}
              strokeWidth="2"
              strokeDasharray="4 3"
            />
          </svg>
          Forecast
        </span>
      </div>
    </div>
  );
}
