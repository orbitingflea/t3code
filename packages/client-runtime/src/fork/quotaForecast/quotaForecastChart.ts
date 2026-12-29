import type {
  ForecastTimeline,
  ForecastTimelinePoint,
  GlobalResetOverlay,
  ResetStepEvent,
} from "./quotaForecastMath.ts";

interface ForecastReadout {
  readonly x: number;
  readonly y: number;
  readonly tsMs: number;
  readonly remaining: number;
  readonly phase: "history" | "forecast";
  readonly resetEvents: ReadonlyArray<ResetStepEvent>;
  readonly globalReset: GlobalResetOverlay | null;
  readonly globalResetRemaining: number | null;
}

export interface GlobalResetChartMarker {
  readonly x: number;
  readonly yAtBase: number;
  readonly yAfterReset: number;
  readonly postResetLine: string;
  readonly crowdsNow: boolean;
  readonly overlay: GlobalResetOverlay;
}

interface ForecastPlotArea {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const dateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const weekdayTimeFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});

export const formatForecastDate = (tsMs: number) => dateFormat.format(tsMs);
export const formatForecastTime = (tsMs: number) => timeFormat.format(tsMs);
export const formatForecastWeekdayTime = (tsMs: number) => weekdayTimeFormat.format(tsMs);

function formatAxisTick(tsMs: number, nowMs: number, spanMs: number): string {
  const diffMs = tsMs - nowMs;
  if (Math.abs(diffMs) < 90_000) return "Now";
  if (spanMs <= 48 * 3_600_000) {
    const hours = Math.round(diffMs / 3_600_000);
    if (hours === 0) return "Now";
    return hours > 0 ? `+${hours}h` : `${hours}h`;
  }
  return formatForecastDate(tsMs);
}

function buildPolylinePath(
  points: ReadonlyArray<ForecastTimelinePoint>,
  toX: (ts: number) => number,
  toY: (remaining: number) => number,
): string {
  if (points.length === 0) return "";
  let path = "";
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const cmd = i === 0 ? "M" : "L";
    path += `${cmd}${toX(pt.tsMs).toFixed(1)},${toY(pt.remaining).toFixed(1)} `;
  }
  return path.trim();
}

function buildAreaPath(
  points: ReadonlyArray<ForecastTimelinePoint>,
  toX: (ts: number) => number,
  toY: (remaining: number) => number,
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
  if (spanMs <= 0 || plotWidth <= 0) return [nowMs];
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
    28 * 24 * 3_600_000,
    56 * 24 * 3_600_000,
    112 * 24 * 3_600_000,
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
  if (endMs - nowMs >= edgeGapMs) ticks.push(endMs);
  return ticks;
}

export function interpolateTimelineAt<T extends { readonly tsMs: number }>(
  points: ReadonlyArray<T>,
  targetMs: number,
  valueOf: (point: T) => number,
): { readonly tsMs: number; readonly value: number; readonly point: T } | null {
  if (points.length === 0 || !Number.isFinite(targetMs)) return null;
  const first = points[0]!;
  if (targetMs <= first.tsMs) return { tsMs: first.tsMs, value: valueOf(first), point: first };
  const last = points[points.length - 1]!;
  if (targetMs >= last.tsMs) return { tsMs: last.tsMs, value: valueOf(last), point: last };
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    if (curr.tsMs < targetMs) continue;
    if (curr.tsMs === targetMs && i + 1 < points.length && points[i + 1]!.tsMs === targetMs) {
      continue;
    }
    const span = curr.tsMs - prev.tsMs;
    const ratio = span > 0 ? (targetMs - prev.tsMs) / span : 1;
    const a = valueOf(prev);
    return { tsMs: targetMs, value: a + (valueOf(curr) - a) * ratio, point: curr };
  }
  return { tsMs: last.tsMs, value: valueOf(last), point: last };
}

function sampleSeriesAt(
  series: ForecastTimeline,
  targetTsMs: number,
  toX: (ts: number) => number,
  toY: (remaining: number) => number,
  globalResetMarker: GlobalResetChartMarker | null,
): ForecastReadout | null {
  const targetX = toX(targetTsMs);
  const sampleGlobalResetRemaining = (tsMs: number): number | null => {
    if (!globalResetMarker || tsMs < globalResetMarker.overlay.predictedAtMs) return null;
    const pts = globalResetMarker.overlay.postResetPoints;
    if (pts.length === 0) return null;
    const interpolated = interpolateTimelineAt(pts, tsMs, (pt) => pt.remaining);
    return interpolated ? interpolated.value : null;
  };
  // Prefer snapping to the closest explicit reset marker (official or ordinary refill) within 10px.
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
  const globalResetDist = globalResetMarker
    ? Math.abs(globalResetMarker.x - targetX)
    : Number.POSITIVE_INFINITY;
  if (globalResetMarker && globalResetDist < 11 && globalResetDist <= bestStepDist) {
    const sample = interpolateTimelineAt(
      series.forecastPoints,
      globalResetMarker.overlay.predictedAtMs,
      (pt) => pt.remaining,
    );
    const remaining = sample?.value ?? 0;
    const afterRemaining =
      globalResetMarker.overlay.postResetPoints[1]?.remaining ??
      globalResetMarker.overlay.postResetPoints[0]?.remaining ??
      null;
    const coincidentEvents = series.forecastPoints.flatMap((pt) =>
      pt.resetEvents?.length && Math.abs(pt.tsMs - globalResetMarker.overlay.predictedAtMs) <= 1_000
        ? pt.resetEvents
        : [],
    );
    return {
      x: globalResetMarker.x,
      y: afterRemaining !== null ? globalResetMarker.yAfterReset : globalResetMarker.yAtBase,
      tsMs: globalResetMarker.overlay.predictedAtMs,
      remaining,
      phase: "forecast",
      resetEvents: coincidentEvents,
      globalReset: globalResetMarker.overlay,
      globalResetRemaining: afterRemaining,
    };
  }
  if (snappedStep) {
    return {
      x: toX(snappedStep.tsMs),
      y: toY(snappedStep.remaining),
      tsMs: snappedStep.tsMs,
      remaining: snappedStep.remaining,
      phase: "forecast",
      resetEvents: snappedStep.resetEvents ?? [],
      globalReset: null,
      globalResetRemaining: sampleGlobalResetRemaining(snappedStep.tsMs),
    };
  }

  const historyEnd = series.historyPoints.at(-1);
  const isHistory = historyEnd !== undefined && targetTsMs <= historyEnd.tsMs;
  const sample = interpolateTimelineAt(
    isHistory ? series.historyPoints : series.forecastPoints,
    targetTsMs,
    (pt) => pt.remaining,
  );
  if (sample === null) return null;
  return {
    x: toX(sample.tsMs),
    y: toY(sample.value),
    tsMs: sample.tsMs,
    remaining: sample.value,
    phase: sample.point.phase,
    resetEvents: [],
    globalReset: null,
    globalResetRemaining: sampleGlobalResetRemaining(sample.tsMs),
  };
}

export function layoutForecastChart(
  series: ForecastTimeline,
  area: ForecastPlotArea,
  maxRemaining: number,
  globalReset: GlobalResetOverlay | null = null,
) {
  const { left, right, top, bottom } = area;
  const plotWidth = right - left;
  const spanMs = Math.max(1, series.endMs - series.startMs);
  const safeMax = Number.isFinite(maxRemaining) && maxRemaining > 0 ? maxRemaining : 1;
  const toX = (tsMs: number) => left + ((tsMs - series.startMs) / spanMs) * plotWidth;
  const toY = (remaining: number) =>
    bottom -
    (Math.max(0, Math.min(safeMax, Number.isFinite(remaining) ? remaining : 0)) / safeMax) *
      (bottom - top);
  const { historyPoints, forecastPoints } = series;
  const depletion = forecastPoints.find((point) => point.tsMs === series.firstDepletionAtMs);

  let globalResetMarker: GlobalResetChartMarker | null = null;
  if (
    globalReset !== null &&
    globalReset.predictedAtMs > series.nowMs &&
    globalReset.predictedAtMs <= series.endMs
  ) {
    const x = toX(globalReset.predictedAtMs);
    const baseSample = interpolateTimelineAt(
      forecastPoints,
      globalReset.predictedAtMs,
      (pt) => pt.remaining,
    );
    const yAtBase = toY(baseSample?.value ?? 0);
    const postPoints = globalReset.postResetPoints;
    const yAfterReset = postPoints.length >= 2 ? toY(postPoints[1]!.remaining) : yAtBase;
    globalResetMarker = {
      x,
      yAtBase,
      yAfterReset,
      postResetLine: buildPolylinePath(postPoints, toX, toY),
      crowdsNow: x < left + 18 || right - x < 24,
      overlay: globalReset,
    };
  }

  return {
    nowX: toX(series.nowMs),
    toX,
    toY,
    historyLine: buildPolylinePath(historyPoints, toX, toY),
    historyArea: buildAreaPath(historyPoints, toX, toY, bottom),
    forecastLine: buildPolylinePath(forecastPoints, toX, toY),
    forecastArea: buildAreaPath(forecastPoints, toX, toY, bottom),
    xTicks: computeXTicks(series.startMs, series.nowMs, series.endMs, plotWidth).map((tsMs) => ({
      tsMs,
      x: toX(tsMs),
      label: formatAxisTick(tsMs, series.nowMs, spanMs),
    })),
    resetMarkers: forecastPoints
      .filter((point) => Boolean(point.resetEvents?.length))
      .map((point) => ({ x: toX(point.tsMs), y: toY(point.remaining) })),
    depletion: depletion ? { x: toX(depletion.tsMs), y: toY(depletion.remaining) } : null,
    globalResetMarker,
    sampleAt: (x: number) => {
      const ratio = plotWidth > 0 ? (Math.max(left, Math.min(right, x)) - left) / plotWidth : 0;
      return sampleSeriesAt(series, series.startMs + ratio * spanMs, toX, toY, globalResetMarker);
    },
  };
}
