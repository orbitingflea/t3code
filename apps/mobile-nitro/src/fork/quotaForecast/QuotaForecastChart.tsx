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
import {
  buildQuotaForecastChartSvg,
  FORECAST_CHART_HEIGHT as HEIGHT,
  FORECAST_PLOT_BOTTOM as PLOT_BOTTOM,
  FORECAST_PLOT_TOP as PLOT_TOP,
  GLOBAL_RESET_COLOR,
} from "./quotaForecastChartSvg.ts";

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

  const svg = useMemo(
    () =>
      buildQuotaForecastChartSvg({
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
      }),
    [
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
    ],
  );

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
