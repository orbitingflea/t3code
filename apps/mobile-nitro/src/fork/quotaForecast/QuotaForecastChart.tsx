import {
  formatForecastTime,
  layoutForecastChart,
} from "@t3tools/client-runtime/fork/quota-forecast-chart";
import type { QuotaForecastView } from "@t3tools/client-runtime/fork/quota-forecast-view";
import {
  flattenThemeColor,
  themeAccentWithContrast,
  themeColorWithAlpha,
  themeColorWithContrast,
} from "@t3tools/shared/mobileTheme";
import { useEffect, useMemo, useState } from "react";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader, type Image as LoadedImage } from "nitro-ui-renderer/hybrids";

import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";
import { UsageChartView } from "../../ui/UsageChartView.tsx";

const GLOBAL_RESET_COLOR = "#a855f7";
const HEIGHT = 192;
const PLOT_TOP = 8;
const PLOT_BOTTOM = HEIGHT - 26;
const MIN_PLOT_LEFT = 40;
const Y_LABEL_CHAR_WIDTH = 7.2;
const PAD_RIGHT = 8;
const X_LABEL_WIDTH = 64;
const DOT_SIZE = 10;
const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

const SCRUB_STEPS = 60;
const SCRUB_DATA = JSON.stringify(
  Array.from({ length: SCRUB_STEPS }, (_, step) => ({ day: String(step), total: 1, segments: [] })),
);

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

function LegendKey(props: { readonly color: string; readonly dashed?: boolean }) {
  return (
    <View layout={{ width: 16, flexDirection: "row", justifyContent: "space-between" }}>
      {(props.dashed ? ["first", "second"] : ["whole"]).map((dash) => (
        <View
          key={dash}
          layout={{ width: props.dashed ? 6 : 16, height: 2 }}
          style={{ background: props.color, cornerRadius: 1 }}
        />
      ))}
    </View>
  );
}

export function QuotaForecastChart(props: {
  readonly view: QuotaForecastView;
  readonly color: string;
  readonly width: number;
}) {
  const { view, color, width } = props;
  const { series, yTicks, reserve, globalReset } = view;
  const theme = useTheme();
  const [scrubStep, setScrubStep] = useState(-1);
  const surface = theme.groupedCard;
  const grid = flattenThemeColor(
    themeColorWithAlpha(theme.secondary, theme.appearance === "dark" ? 0.25 : 0.18),
    surface,
  );
  const nowRule = flattenThemeColor(theme.tertiary, surface);
  const danger = themeColorWithContrast(flattenThemeColor(theme.danger, surface), surface, 4.5);
  const warning = flattenThemeColor(theme.warning, surface);
  const globalResetColor = themeAccentWithContrast(GLOBAL_RESET_COLOR, [surface], 3);
  const globalResetTextColor = themeColorWithContrast(globalResetColor, surface, 4.5);
  const reserveSurface = flattenThemeColor(themeColorWithAlpha(color, 0.2), surface);
  const reserveLabelColor = themeColorWithContrast(theme.warning, reserveSurface, 4.5);

  const plotLeft = Math.max(
    MIN_PLOT_LEFT,
    12 + Y_LABEL_CHAR_WIDTH * Math.max(...yTicks.map((tick) => tick.label.length)),
  );
  const plotWidth = Math.max(80, width - plotLeft - PAD_RIGHT);
  const chart = useMemo(
    () =>
      layoutForecastChart(
        series,
        { left: plotLeft, right: plotLeft + plotWidth, top: PLOT_TOP, bottom: PLOT_BOTTOM },
        yTicks.at(-1)!.value,
        globalReset,
      ),
    [globalReset, plotLeft, plotWidth, series, yTicks],
  );

  const svg = useMemo(() => {
    const { nowX, toX, toY, depletion, globalResetMarker } = chart;
    const right = plotLeft + plotWidth;
    const dashes = dashedPath(
      series.forecastPoints.map((point) => ({ x: toX(point.tsMs), y: toY(point.remaining) })),
    );
    const resetRule =
      globalResetMarker === null
        ? ""
        : dashedPath([
            { x: globalResetMarker.x, y: PLOT_TOP },
            { x: globalResetMarker.x, y: PLOT_BOTTOM },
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
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">`,
      ...yTicks.map(
        ({ value }) =>
          `<path d="M${plotLeft},${toY(value)} L${right},${toY(value)}" stroke="${grid}" stroke-width="1" fill="none"/>`,
      ),
      `<path d="M${nowX},${PLOT_TOP} L${nowX},${PLOT_BOTTOM}" stroke="${nowRule}" stroke-width="1" fill="none"/>`,
      `<path d="${chart.historyArea}" fill="${color}" fill-opacity="0.2"/>`,
      `<path d="${chart.forecastArea}" fill="${color}" fill-opacity="0.08"/>`,
      reserve === null
        ? ""
        : `<path d="M${plotLeft},${toY(reserve.value)} L${right},${toY(reserve.value)}" stroke="${warning}" stroke-width="1.5" fill="none"/>`,
      resetRule === ""
        ? ""
        : `<path d="${resetRule}" stroke="${globalResetColor}" stroke-opacity="0.5" stroke-width="1.2" fill="none"/>`,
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
  }, [
    chart,
    color,
    danger,
    globalResetColor,
    grid,
    nowRule,
    plotLeft,
    plotWidth,
    reserve,
    series,
    surface,
    warning,
    width,
    yTicks,
  ]);

  // An ImageLoader blanks the view while it loads, so each redraw is decoded before it is shown.
  const [rendered, setRendered] = useState<{
    readonly image: LoadedImage;
    readonly surface: string;
  }>();
  useEffect(() => {
    let latest = true;
    const load = () => rasterizeSvg(svg, Math.max(width, HEIGHT) * 3);
    void new ImageLoader(load, { allowCaching: false }).loadImage().then((loaded) => {
      if (latest) setRendered({ image: loaded, surface });
    });
    return () => {
      latest = false;
    };
  }, [surface, svg, width]);
  const image = rendered?.surface === surface ? rendered.image : undefined;

  const scrubbed =
    scrubStep < 0 ? null : chart.sampleAt(plotLeft + ((scrubStep + 0.5) / SCRUB_STEPS) * plotWidth);
  const scrubbedResetY =
    scrubbed !== null && scrubbed.globalResetRemaining !== null
      ? chart.toY(scrubbed.globalResetRemaining)
      : null;

  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ height: 40, justifyContent: "center", gap: 2 }}>
        {scrubbed === null ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <LegendKey color={color} />
              <Text fontSize={12} color={theme.secondary}>
                History
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <LegendKey color={color} dashed />
              <Text fontSize={12} color={theme.secondary}>
                Forecast
              </Text>
            </View>
            {chart.globalResetMarker === null ? null : (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <LegendKey color={globalResetColor} dashed />
                <Text fontSize={12} color={theme.secondary}>
                  Official reset
                </Text>
              </View>
            )}
          </View>
        ) : (
          <>
            <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
                {view.formatRemaining(scrubbed.remaining)}
              </Text>
              {scrubbed.globalResetRemaining === null ? null : (
                <Text
                  fontSize={13}
                  fontWeight="medium"
                  color={globalResetTextColor}
                  numberOfLines={1}
                >
                  {`w/ reset ${view.formatRemaining(scrubbed.globalResetRemaining)}`}
                </Text>
              )}
            </View>
            <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
              {[
                formatForecastTime(scrubbed.tsMs),
                ...(scrubbed.globalReset !== null ? ["Official reset"] : []),
                ...(scrubbed.resetEvents.length === 0
                  ? scrubbed.globalReset === null
                    ? [scrubbed.phase === "history" ? "History" : "Forecast"]
                    : []
                  : scrubbed.resetEvents.map(
                      (event) => `${event.accountLabel} ${view.formatGain(event.gain)}`,
                    )),
              ].join(" · ")}
            </Text>
          </>
        )}
      </View>
      <View layout={{ width, height: HEIGHT }}>
        <Image image={image} layout={{ ...FILL, width, height: HEIGHT }} />
        {yTicks.map(({ value, label }) => (
          <Text
            key={value}
            fontSize={12}
            color={theme.secondary}
            textAlign="end"
            layout={{
              position: "absolute",
              left: 0,
              top: chart.toY(value) - 8,
              width: plotLeft - 6,
            }}
          >
            {label}
          </Text>
        ))}
        {reserve === null ? null : (
          <Text
            fontSize={12}
            color={reserveLabelColor}
            layout={{
              position: "absolute",
              left: plotLeft + 4,
              top: chart.toY(reserve.value) - 18,
            }}
          >
            {reserve.label}
          </Text>
        )}
        {chart.xTicks.map(({ tsMs, x, label }) => {
          const atEnd = tsMs === series.endMs;
          return (
            <Text
              key={tsMs}
              fontSize={12}
              color={theme.secondary}
              textAlign={atEnd ? "end" : "center"}
              numberOfLines={1}
              layout={{
                position: "absolute",
                left: atEnd ? width - X_LABEL_WIDTH : x - X_LABEL_WIDTH / 2,
                top: PLOT_BOTTOM + 6,
                width: X_LABEL_WIDTH,
              }}
            >
              {label}
            </Text>
          );
        })}
        {scrubbed === null ? null : (
          <>
            <View
              layout={{
                position: "absolute",
                left: scrubbed.x,
                top: PLOT_TOP,
                width: 1,
                height: PLOT_BOTTOM - PLOT_TOP,
              }}
              style={{ background: theme.secondary }}
            />
            <View
              layout={{
                position: "absolute",
                left: scrubbed.x - DOT_SIZE / 2,
                top: scrubbed.y - DOT_SIZE / 2,
                width: DOT_SIZE,
                height: DOT_SIZE,
              }}
              style={{ background: color, cornerRadius: DOT_SIZE / 2 }}
            />
            {scrubbedResetY === null ? null : (
              <View
                layout={{
                  position: "absolute",
                  left: scrubbed.x - DOT_SIZE / 2,
                  top: scrubbedResetY - DOT_SIZE / 2,
                  width: DOT_SIZE,
                  height: DOT_SIZE,
                }}
                style={{ background: globalResetColor, cornerRadius: DOT_SIZE / 2 }}
              />
            )}
          </>
        )}
        <UsageChartView
          dataJson={SCRUB_DATA}
          ruleColor="#00000000"
          onSelectIndex={setScrubStep}
          style={{}}
          layout={{
            position: "absolute",
            left: plotLeft,
            top: 0,
            width: plotWidth,
            height: HEIGHT,
          }}
        />
      </View>
      {globalReset === null ? null : (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }} numberOfLines={0}>
            {`Official reset ${formatForecastTime(globalReset.predictedAtMs)}`}
          </Text>
          {globalReset.sourceUrl || globalReset.trackerUrl ? (
            <OpenLink url={globalReset.sourceUrl ?? globalReset.trackerUrl} label="Source" />
          ) : null}
        </View>
      )}
    </View>
  );
}
