import {
  formatForecastTime,
  layoutForecastChart,
} from "@t3tools/client-runtime/fork/quota-forecast-chart";
import type { QuotaForecastView } from "@t3tools/client-runtime/fork/quota-forecast-view";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useLayoutEffect, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import { ensureLocalApi } from "../../localApi";

const MIN_PAD_LEFT = 42;
const PAD_RIGHT = 14;
const PAD_TOP = 24;
const PAD_BOTTOM = 28;
const Y_LABEL_CHAR_WIDTH = 7;

export const GLOBAL_RESET_COLOR = "light-dark(#7c3aed,#c084fc)";

export function QuotaForecastChart({
  view,
  color,
  compact = false,
  mini = false,
}: {
  readonly view: QuotaForecastView;
  readonly color: string;
  readonly compact?: boolean;
  readonly mini?: boolean;
}) {
  const { series, yTicks, reserve, globalReset } = view;
  const gradientPrefix = useId().replace(/:/g, "");
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(mini ? 240 : 640);
  const [activeX, setActiveX] = useState<number | null>(null);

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

  const height = mini ? 54 : compact ? (width < 480 ? 180 : 208) : width < 480 ? 224 : 264;
  const plotLeft = mini
    ? 2
    : Math.max(
        MIN_PAD_LEFT,
        12 + Y_LABEL_CHAR_WIDTH * Math.max(...yTicks.map((tick) => tick.label.length)),
      );
  const plotRight = mini
    ? Math.max(plotLeft + 40, width - 2)
    : Math.max(plotLeft + 80, width - PAD_RIGHT);
  const plotTop = mini ? 6 : PAD_TOP;
  const plotBottom = mini ? height - 6 : height - PAD_BOTTOM;
  const {
    nowX,
    toY,
    historyLine,
    historyArea,
    forecastLine,
    forecastArea,
    xTicks,
    resetMarkers,
    depletion,
    globalResetMarker,
    sampleAt,
  } = layoutForecastChart(
    series,
    { left: plotLeft, right: plotRight, top: plotTop, bottom: plotBottom },
    yTicks.at(-1)!.value,
    globalReset,
  );
  const hover = mini || activeX === null ? null : sampleAt(activeX);
  const tooltipLeft = hover
    ? Math.max(8, Math.min(width - 224, hover.x > width * 0.62 ? hover.x - 222 : hover.x + 12))
    : 0;

  if (mini) {
    return (
      <div ref={setContainer} className="relative w-full min-w-0 select-none">
        <svg
          role="img"
          aria-label={`${view.label} quota trend`}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full overflow-visible"
        >
          <defs>
            <linearGradient id={`${gradientPrefix}-hist`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.22" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-proj`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.10" />
              <stop offset="100%" stopColor={color} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          <line
            x1={plotLeft}
            y1={plotBottom}
            x2={plotRight}
            y2={plotBottom}
            stroke="var(--border)"
            strokeOpacity={0.55}
            strokeWidth={1}
          />
          <line
            x1={nowX}
            y1={plotTop}
            x2={nowX}
            y2={plotBottom}
            stroke="var(--muted-foreground)"
            strokeOpacity={0.45}
            strokeDasharray="2 2"
            strokeWidth={1}
          />
          {historyArea ? <path d={historyArea} fill={`url(#${gradientPrefix}-hist)`} /> : null}
          {forecastArea ? <path d={forecastArea} fill={`url(#${gradientPrefix}-proj)`} /> : null}
          {historyLine ? (
            <path
              d={historyLine}
              fill="none"
              stroke={color}
              strokeWidth={1.75}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}
          {forecastLine ? (
            <path
              d={forecastLine}
              fill="none"
              stroke={color}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              strokeLinejoin="miter"
            />
          ) : null}
          {globalResetMarker ? (
            <>
              <line
                x1={globalResetMarker.x}
                y1={globalResetMarker.yAfterReset}
                x2={globalResetMarker.x}
                y2={globalResetMarker.yAtBase}
                stroke={GLOBAL_RESET_COLOR}
                strokeOpacity={0.9}
                strokeDasharray="2 2"
                strokeWidth={1.25}
              />
              {globalResetMarker.postResetLine ? (
                <path
                  d={globalResetMarker.postResetLine}
                  fill="none"
                  stroke={GLOBAL_RESET_COLOR}
                  strokeWidth={1.5}
                  strokeDasharray="3 2"
                  strokeLinejoin="miter"
                />
              ) : null}
            </>
          ) : null}
          {depletion ? (
            <circle
              cx={depletion.x}
              cy={depletion.y}
              r={3}
              fill="var(--background)"
              stroke="var(--destructive)"
              strokeWidth={1.75}
            />
          ) : null}
        </svg>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        ref={setContainer}
        className="relative w-full min-w-0 select-none"
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") setActiveX(null);
        }}
      >
        <svg
          role="img"
          aria-label={`${view.label} pooled quota history and sawtooth forecast`}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full touch-pan-y overflow-visible"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setActiveX(event.clientX - rect.left);
          }}
          onPointerDown={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setActiveX(event.clientX - rect.left);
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

          {yTicks.map(({ value, label }) => {
            const y = toY(value);
            return (
              <g key={value}>
                <line
                  x1={plotLeft}
                  y1={y}
                  x2={plotRight}
                  y2={y}
                  stroke="var(--border)"
                  strokeOpacity={value === 0 ? 0.9 : 0.45}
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
                  {label}
                </text>
              </g>
            );
          })}

          {xTicks.map(({ tsMs, x, label }) => {
            const isNowTick = label === "Now";
            return (
              <text
                key={tsMs}
                x={x}
                y={height - 6}
                textAnchor={x - plotLeft < 24 ? "start" : plotRight - x < 24 ? "end" : "middle"}
                fill={isNowTick ? "var(--foreground)" : "var(--muted-foreground)"}
                fontWeight={isNowTick ? 500 : 400}
                fontSize="12"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {label}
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

          {historyArea ? <path d={historyArea} fill={`url(#${gradientPrefix}-hist)`} /> : null}
          {forecastArea ? <path d={forecastArea} fill={`url(#${gradientPrefix}-proj)`} /> : null}

          {reserve ? (
            <>
              <line
                x1={plotLeft}
                y1={toY(reserve.value)}
                x2={plotRight}
                y2={toY(reserve.value)}
                stroke="var(--warning-foreground)"
                strokeWidth={1.5}
              />
              <text
                x={plotLeft + 6}
                y={toY(reserve.value) - 6}
                fill="var(--warning-foreground)"
                fontSize="12"
                fontWeight={500}
              >
                {reserve.label}
              </text>
            </>
          ) : null}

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

          {globalResetMarker ? (
            <g>
              <line
                x1={globalResetMarker.x}
                y1={globalResetMarker.yAfterReset}
                x2={globalResetMarker.x}
                y2={globalResetMarker.yAtBase}
                stroke={GLOBAL_RESET_COLOR}
                strokeOpacity={0.9}
                strokeDasharray="4 3"
                strokeWidth={1.75}
              />
              {!globalResetMarker.crowdsNow ? (
                <text
                  x={globalResetMarker.x}
                  y={12}
                  textAnchor="middle"
                  fill={GLOBAL_RESET_COLOR}
                  fontSize="12"
                  fontWeight={500}
                >
                  {globalResetMarker.overlay.kind === "scheduled" ? "Reset" : "Watch"}
                </text>
              ) : null}
              {globalResetMarker.postResetLine ? (
                <path
                  d={globalResetMarker.postResetLine}
                  fill="none"
                  stroke={GLOBAL_RESET_COLOR}
                  strokeWidth={2}
                  strokeDasharray="5 3"
                  strokeLinejoin="miter"
                />
              ) : null}
              <circle
                cx={globalResetMarker.x}
                cy={globalResetMarker.yAfterReset}
                r={3.5}
                fill="var(--background)"
                stroke={GLOBAL_RESET_COLOR}
                strokeWidth={2}
              />
            </g>
          ) : null}

          {resetMarkers.map(({ x, y }) => (
            <circle
              key={`${x}-${y}`}
              cx={x}
              cy={y}
              r={3.2}
              fill="var(--background)"
              stroke={color}
              strokeWidth={1.8}
            />
          ))}

          {depletion ? (
            <circle
              cx={depletion.x}
              cy={depletion.y}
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
                stroke={hover.globalReset ? GLOBAL_RESET_COLOR : "var(--foreground)"}
                strokeOpacity={hover.globalReset ? 0.5 : 0.28}
                strokeWidth={1}
              />
              <circle
                cx={hover.x}
                cy={hover.y}
                r={4.2}
                fill={hover.globalReset ? GLOBAL_RESET_COLOR : color}
                stroke="var(--background)"
                strokeWidth={2}
              />
              {hover.globalResetRemaining !== null && !hover.globalReset ? (
                <circle
                  cx={hover.x}
                  cy={toY(hover.globalResetRemaining)}
                  r={3.5}
                  fill={GLOBAL_RESET_COLOR}
                  stroke="var(--background)"
                  strokeWidth={2}
                />
              ) : null}
            </g>
          ) : null}
        </svg>

        {hover ? (
          <div
            className="pointer-events-none absolute top-7 z-20 w-56 rounded-md border border-border bg-background/95 px-2.5 py-2 text-xs text-foreground shadow-md backdrop-blur-sm"
            style={{ left: `${tooltipLeft}px` }}
          >
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>{formatForecastTime(hover.tsMs)}</span>
              <span>
                {hover.globalReset
                  ? hover.globalReset.kind === "scheduled"
                    ? "Official reset"
                    : "Reset watch"
                  : hover.phase === "history"
                    ? "History"
                    : "Forecast"}
              </span>
            </div>
            <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {view.formatRemaining(hover.remaining)}
            </div>
            {hover.globalResetRemaining !== null && !hover.globalReset ? (
              <div
                className="mt-0.5 text-xs font-medium tabular-nums"
                style={{ color: GLOBAL_RESET_COLOR }}
              >
                With official reset: {view.formatRemaining(hover.globalResetRemaining)}
              </div>
            ) : null}
            {hover.globalReset ? (
              <div className="mt-1 space-y-0.5 border-t border-border/60 pt-1 text-muted-foreground">
                <div className="font-medium" style={{ color: GLOBAL_RESET_COLOR }}>
                  {hover.globalReset.kind === "scheduled"
                    ? "Announced global reset"
                    : "Possible global reset"}
                </div>
                {hover.globalReset.summary ? (
                  <div className="line-clamp-2 text-foreground/90">{hover.globalReset.summary}</div>
                ) : null}
                <div>via {hover.globalReset.trackerName}</div>
              </div>
            ) : null}
            {hover.resetEvents.length > 0 ? (
              <div className="mt-1 space-y-0.5 border-t border-border/60 pt-1 text-muted-foreground">
                {hover.resetEvents.map((event) => (
                  <div
                    key={event.accountId}
                    className="flex items-baseline justify-between gap-2 tabular-nums"
                  >
                    <span className="truncate text-foreground">{event.accountLabel}</span>
                    <span className="shrink-0">{view.formatGain(event.gain)}</span>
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
        {globalReset ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <svg width="16" height="4" aria-hidden>
              <line
                x1="0"
                y1="2"
                x2="16"
                y2="2"
                stroke={GLOBAL_RESET_COLOR}
                strokeWidth="2"
                strokeDasharray="4 2"
              />
            </svg>
            <span style={{ color: GLOBAL_RESET_COLOR }} className="font-medium tabular-nums">
              {globalReset.kind === "scheduled" ? "Official reset" : "Reset watch"}{" "}
              {formatForecastTime(globalReset.predictedAtMs)}
            </span>
            {globalReset.sourceUrl ? (
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
                onClick={() => void ensureLocalApi().shell.openExternal(globalReset.sourceUrl!)}
              >
                Source
                <ExternalLinkIcon className="size-3" aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="cursor-pointer text-muted-foreground hover:text-foreground hover:underline"
              onClick={() => void ensureLocalApi().shell.openExternal(globalReset.trackerUrl)}
            >
              via {globalReset.trackerName}
            </button>
          </span>
        ) : null}
      </div>
    </div>
  );
}
