import {
  formatForecastTime,
  layoutForecastChart,
} from "@t3tools/client-runtime/fork/quota-forecast-chart";
import type { QuotaForecastView } from "@t3tools/client-runtime/fork/quota-forecast-view";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { useEffect, useMemo, useState } from "react";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader, type Image as LoadedImage } from "nitro-ui-renderer/hybrids";

import { useTheme } from "../../ui/theme.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";
import { UsageChartView } from "../../ui/UsageChartView.tsx";

const HEIGHT = 208;
const PLOT_TOP = 8;
const PLOT_BOTTOM = HEIGHT - 24;
const PLOT_LEFT = 38;
const PAD_RIGHT = 8;
const Y_TICKS = [0, 25, 50, 75, 100];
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
  readonly series: QuotaForecastView["series"];
  readonly formatRemaining: QuotaForecastView["formatRemaining"];
  readonly color: string;
  readonly width: number;
}) {
  const { series, color, width } = props;
  const theme = useTheme();
  const [scrubStep, setScrubStep] = useState(-1);
  const surface = theme.groupedCard;
  const grid = flattenThemeColor(theme.separator, surface);
  const nowRule = flattenThemeColor(theme.tertiary, surface);
  const danger = flattenThemeColor(theme.danger, surface);

  const plotWidth = Math.max(80, width - PLOT_LEFT - PAD_RIGHT);
  const chart = useMemo(
    () =>
      layoutForecastChart(series, {
        left: PLOT_LEFT,
        right: PLOT_LEFT + plotWidth,
        top: PLOT_TOP,
        bottom: PLOT_BOTTOM,
      }),
    [plotWidth, series],
  );

  const svg = useMemo(() => {
    const { nowX, toX, toY, depletionX } = chart;
    const right = PLOT_LEFT + plotWidth;
    const dashes = dashedPath(
      series.forecastPoints.map((point) => ({ x: toX(point.tsMs), y: toY(point.remainingPct) })),
    );
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">`,
      ...Y_TICKS.map(
        (pct) =>
          `<path d="M${PLOT_LEFT},${toY(pct)} L${right},${toY(pct)}" stroke="${grid}" stroke-width="1" fill="none"/>`,
      ),
      `<path d="M${nowX},${PLOT_TOP} L${nowX},${PLOT_BOTTOM}" stroke="${nowRule}" stroke-width="1" fill="none"/>`,
      `<path d="${chart.historyArea}" fill="${color}" fill-opacity="0.2"/>`,
      `<path d="${chart.forecastArea}" fill="${color}" fill-opacity="0.08"/>`,
      `<path d="${chart.historyLine}" stroke="${color}" stroke-width="2" stroke-linejoin="round" fill="none"/>`,
      `<path d="${dashes}" stroke="${color}" stroke-width="2" fill="none"/>`,
      ...chart.resetMarkers.map(
        ({ x, y }) =>
          `<circle cx="${x}" cy="${y}" r="3.2" fill="${surface}" stroke="${color}" stroke-width="1.8"/>`,
      ),
      depletionX === null
        ? ""
        : `<circle cx="${depletionX}" cy="${toY(0)}" r="4" fill="${surface}" stroke="${danger}" stroke-width="2"/>`,
      "</svg>",
    ].join("");
  }, [chart, color, danger, grid, nowRule, plotWidth, series, surface, width]);

  // An ImageLoader blanks the view while it loads, so each redraw is decoded before it is shown.
  const [image, setImage] = useState<LoadedImage>();
  useEffect(() => {
    let latest = true;
    const load = () => rasterizeSvg(svg, Math.max(width, HEIGHT) * 3);
    void new ImageLoader(load, { allowCaching: false }).loadImage().then((loaded) => {
      if (latest) setImage(loaded);
    });
    return () => {
      latest = false;
    };
  }, [svg, width]);

  const scrubbed =
    scrubStep < 0
      ? null
      : chart.sampleAt(PLOT_LEFT + ((scrubStep + 0.5) / SCRUB_STEPS) * plotWidth);

  return (
    <View layout={{ gap: 8 }}>
      <View layout={{ height: 40, justifyContent: "center", gap: 2 }}>
        {scrubbed === null ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
            {["History", "Forecast"].map((label) => (
              <View key={label} layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <LegendKey color={color} dashed={label === "Forecast"} />
                <Text fontSize={12} color={theme.secondary}>
                  {label}
                </Text>
              </View>
            ))}
          </View>
        ) : (
          <>
            <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {props.formatRemaining(scrubbed.remainingPct)}
            </Text>
            <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
              {[
                formatForecastTime(scrubbed.tsMs),
                ...(scrubbed.resetEvents.length === 0
                  ? [scrubbed.phase === "history" ? "History" : "Forecast"]
                  : scrubbed.resetEvents.map(
                      (event) => `${event.accountLabel} +${Math.round(event.gainPct)}%`,
                    )),
              ].join(" · ")}
            </Text>
          </>
        )}
      </View>
      <View layout={{ width, height: HEIGHT }}>
        <Image image={image} layout={{ ...FILL, width, height: HEIGHT }} />
        {Y_TICKS.map((pct) => (
          <Text
            key={pct}
            fontSize={11}
            color={theme.tertiary}
            textAlign="end"
            layout={{
              position: "absolute",
              left: 0,
              top: chart.toY(pct) - 7,
              width: PLOT_LEFT - 6,
            }}
          >
            {`${pct}%`}
          </Text>
        ))}
        {chart.xTicks.map(({ tsMs, x, label }) => {
          const atEnd = tsMs === series.endMs;
          return (
            <Text
              key={tsMs}
              fontSize={11}
              color={theme.tertiary}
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
          </>
        )}
        <UsageChartView
          dataJson={SCRUB_DATA}
          ruleColor="#00000000"
          onSelectIndex={setScrubStep}
          layout={{
            position: "absolute",
            left: PLOT_LEFT,
            top: 0,
            width: plotWidth,
            height: HEIGHT,
          }}
        />
      </View>
    </View>
  );
}
