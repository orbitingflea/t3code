import type { layoutForecastChart } from "@t3tools/client-runtime/fork/quota-forecast-chart";
import type { QuotaForecastView } from "@t3tools/client-runtime/fork/quota-forecast-view";

export const GLOBAL_RESET_COLOR = "#a855f7";
export const FORECAST_CHART_HEIGHT = 192;
export const FORECAST_PLOT_TOP = 8;
export const FORECAST_PLOT_BOTTOM = FORECAST_CHART_HEIGHT - 26;

/**
 * Each dash is its own stroke, so dashes do not depend on the platform's SVG renderer.
 * A gap comes first, so the solid history line visibly ends at its last sample.
 */
function dashedPath(points: readonly { readonly x: number; readonly y: number }[]): string {
  const gap = 4;
  const period = 10;
  let path = "";
  let from = 0;
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const to = from + length;
    const at = (distance: number) => {
      const ratio = (distance - from) / length;
      return `${(a.x + (b.x - a.x) * ratio).toFixed(1)},${(a.y + (b.y - a.y) * ratio).toFixed(1)}`;
    };
    for (let start = Math.floor(from / period) * period; start < to; start += period) {
      const drawFrom = Math.max(from, start + gap);
      const drawTo = Math.min(to, start + period);
      if (drawTo > drawFrom) path += `M${at(drawFrom)} L${at(drawTo)} `;
    }
    from = to;
  }
  return path;
}

export function buildQuotaForecastChartSvg(input: {
  readonly width: number;
  readonly plotLeft: number;
  readonly plotWidth: number;
  readonly yTicks: QuotaForecastView["yTicks"];
  readonly series: QuotaForecastView["series"];
  readonly reserve: QuotaForecastView["reserve"];
  readonly chart: ReturnType<typeof layoutForecastChart>;
  readonly color: string;
  readonly surface: string;
  readonly grid: string;
  readonly nowRule: string;
  readonly warning: string;
  readonly danger: string;
  readonly globalResetColor: string;
}): string {
  const {
    width,
    plotLeft,
    plotWidth,
    yTicks,
    series,
    reserve,
    chart,
    color,
    surface,
    grid,
    nowRule,
    warning,
    danger,
    globalResetColor,
  } = input;
  const { nowX, toX, toY, depletion, globalResetMarker } = chart;
  const right = plotLeft + plotWidth;
  const dashes = dashedPath(
    series.forecastPoints.map((point) => ({ x: toX(point.tsMs), y: toY(point.remaining) })),
  );
  const resetRule =
    globalResetMarker === null
      ? ""
      : dashedPath([
          { x: globalResetMarker.x, y: FORECAST_PLOT_TOP },
          { x: globalResetMarker.x, y: FORECAST_PLOT_BOTTOM },
        ]);
  const resetDashes =
    globalResetMarker === null || globalResetMarker.overlay.postResetPoints.length === 0
      ? ""
      : dashedPath(
          globalResetMarker.overlay.postResetPoints.map((point) => ({
            x: toX(point.tsMs),
            y: toY(point.remaining),
          })),
        );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${FORECAST_CHART_HEIGHT}" viewBox="0 0 ${width} ${FORECAST_CHART_HEIGHT}">`,
    ...yTicks.map(
      ({ value }) =>
        `<path d="M${plotLeft},${toY(value)} L${right},${toY(value)}" stroke="${grid}" stroke-width="1" fill="none"/>`,
    ),
    `<path d="M${nowX},${FORECAST_PLOT_TOP} L${nowX},${FORECAST_PLOT_BOTTOM}" stroke="${nowRule}" stroke-width="1" fill="none"/>`,
    `<path d="${chart.historyArea}" fill="${color}" fill-opacity="0.2"/>`,
    `<path d="${chart.forecastArea}" fill="${color}" fill-opacity="0.08"/>`,
    reserve === null
      ? ""
      : `<path d="M${plotLeft},${toY(reserve.value)} L${right},${toY(reserve.value)}" stroke="${warning}" stroke-width="1.5" fill="none"/>`,
    resetRule === ""
      ? ""
      : `<path d="${resetRule}" stroke="${globalResetColor}" stroke-width="1.2" fill="none"/>`,
    `<path d="${chart.historyLine}" stroke="${color}" stroke-width="2" stroke-linejoin="round" fill="none"/>`,
    `<path d="${dashes}" stroke="${color}" stroke-width="2" fill="none"/>`,
    resetDashes === ""
      ? ""
      : `<path d="${resetDashes}" stroke="${globalResetColor}" stroke-width="2" fill="none"/>`,
    ...chart.resetMarkers.map(
      ({ x, y }) =>
        `<circle cx="${x}" cy="${y}" r="3.2" fill="${surface}" stroke="${color}" stroke-width="1.8"/>`,
    ),
    globalResetMarker === null
      ? ""
      : `<circle cx="${globalResetMarker.x}" cy="${globalResetMarker.yAfterReset}" r="3.2" fill="${surface}" stroke="${globalResetColor}" stroke-width="1.8"/>`,
    depletion === null
      ? ""
      : `<circle cx="${depletion.x}" cy="${depletion.y}" r="4" fill="${surface}" stroke="${danger}" stroke-width="2"/>`,
    "</svg>",
  ].join("");
}
