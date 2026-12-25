import { useAtomValue } from "@effect/atom-react";
import {
  type ForecastTone,
  type QuotaForecastView,
  resolveQuotaForecast,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useScreenSize } from "../../features/thread/embedWidth.ts";
import { useProviderColors } from "../../features/usage/usageColors.ts";
import { useNowMinuteMs } from "../../features/usage/UsageLimits.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { QuotaForecastChart } from "./QuotaForecastChart.tsx";
import { quotaForecastAtom, saveQuotaForecastPreferences } from "./quotaForecastState.ts";

export const FORECAST_VIEW = { value: "forecast", label: "Forecast" } as const;

const LIST_PADDING = 20;
const CARD_PADDING = 16;
const WINDOW_OPTIONS = [
  { value: "sevenDay", label: "Weekly" },
  { value: "fiveHour", label: "5 hours" },
] as const;

function toneColor(theme: Theme, tone: ForecastTone): string {
  if (tone === "danger") return theme.danger;
  if (tone === "warning") return theme.warning;
  return tone === "muted" ? theme.secondary : theme.foreground;
}

function Card(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{ gap: 16, padding: CARD_PADDING }}
      style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
    >
      {props.children}
    </View>
  );
}

function Placeholder(props: { readonly width?: number; readonly height: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        height: props.height,
        ...(props.width === undefined ? {} : { width: props.width }),
      }}
      style={{ background: theme.subtle, cornerRadius: 6 }}
    />
  );
}

/** A null `value` is still loading. */
function Stat(props: {
  readonly label: string | null;
  readonly value: string | null;
  readonly detail: string | null;
  readonly tone: ForecastTone;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, gap: 2 }}>
      <View layout={{ height: 18, justifyContent: "center", alignItems: "flex-start" }}>
        {props.label === null ? (
          <Placeholder width={88} height={12} />
        ) : (
          <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
            {props.label}
          </Text>
        )}
      </View>
      <View layout={{ height: 28, justifyContent: "center", alignItems: "flex-start" }}>
        {props.value === null ? (
          <Placeholder width={64} height={20} />
        ) : (
          <Text
            fontSize={20}
            fontWeight="medium"
            color={toneColor(theme, props.tone)}
            numberOfLines={1}
          >
            {props.value}
          </Text>
        )}
      </View>
      <View layout={{ height: 16, justifyContent: "center", alignItems: "flex-start" }}>
        {props.detail === null ? (
          <Placeholder width={104} height={12} />
        ) : (
          <Text fontSize={12} color={theme.tertiary} numberOfLines={1}>
            {props.detail}
          </Text>
        )}
      </View>
    </View>
  );
}

const LOADING_STATS = Array.from({ length: 4 }, () => ({
  label: null,
  value: null,
  detail: null,
  tone: "default" as const,
}));

function Summary(props: {
  readonly view: QuotaForecastView | null;
  readonly waitingForHistory: boolean;
  readonly color: string;
  readonly chartWidth: number;
}) {
  const { view, waitingForHistory } = props;
  const theme = useTheme();
  const stats =
    view?.stats.map((stat) =>
      waitingForHistory && stat.needsHistory ? { ...stat, value: null, detail: null } : stat,
    ) ?? LOADING_STATS;
  return (
    <Card>
      {[0, 2].map((first) => (
        <View key={first} layout={{ flexDirection: "row", gap: 16 }}>
          <Stat {...stats[first]!} />
          <Stat {...stats[first + 1]!} />
        </View>
      ))}
      {view === null || waitingForHistory ? (
        <Placeholder height={256} />
      ) : (
        <QuotaForecastChart
          series={view.series}
          formatRemaining={view.formatRemaining}
          color={props.color}
          width={props.chartWidth}
        />
      )}
      {view?.note && !waitingForHistory ? (
        <Text fontSize={13} color={toneColor(theme, view.note.tone)} numberOfLines={0}>
          {view.note.text}
        </Text>
      ) : null}
    </Card>
  );
}

function Accounts(props: { readonly view: QuotaForecastView; readonly color: string }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 8, paddingTop: 12 }}>
      <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: LIST_PADDING }}>
        {props.view.accountsTitle}
      </Text>
      <Card>
        {props.view.accounts.map((account) => (
          <View key={account.id} layout={{ gap: 6 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                fontSize={15}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {account.label}
              </Text>
              {account.active ? (
                <Text fontSize={12} color={theme.secondary}>
                  Active
                </Text>
              ) : null}
              <View layout={{ flex: 1 }} />
              <Text fontSize={15} fontWeight="medium" color={toneColor(theme, account.tone)}>
                {`${account.remainingPct}%`}
              </Text>
            </View>
            <View
              layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
              style={{ background: theme.subtle, cornerRadius: 3 }}
            >
              <View
                layout={{ width: `${account.remainingPct}%` }}
                style={{
                  background: account.tone === "warning" ? theme.warning : props.color,
                  cornerRadius: 3,
                }}
              />
            </View>
            <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
              {[account.detail, account.status].filter(Boolean).join(" · ")}
            </Text>
          </View>
        ))}
      </Card>
    </View>
  );
}

export function QuotaForecast() {
  const theme = useTheme();
  const providerColors = useProviderColors();
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  const [openedAt] = useState(() => Date.now());
  const nowMs = Math.max(openedAt, useNowMinuteMs());
  const forecast = useAtomValue(quotaForecastAtom);
  const { selection } = forecast;
  const { families, family, preferencesToSave, waitingForHistory, view, emptyText } = useMemo(
    () => resolveQuotaForecast({ ...forecast, nowMs }),
    [forecast, nowMs],
  );

  // Saves the first automatic picks, so a provider that reports later does not switch the forecast on screen.
  useEffect(() => {
    if (preferencesToSave) saveQuotaForecastPreferences(preferencesToSave);
  }, [preferencesToSave]);

  const color = selection.budget
    ? theme.appearance === "dark"
      ? "#5fd3a4"
      : "#2a8560"
    : providerColors[selection.provider.id === "agy" ? "antigravity" : selection.provider.id];
  const chartWidth = Math.floor(
    width - insets.left - insets.right - 2 * (LIST_PADDING + CARD_PADDING),
  );

  return (
    <View layout={{ gap: 12, paddingTop: 10 }}>
      <SegmentedControl
        options={selection.options.map(({ key, label }) => ({ value: key, label }))}
        selected={selection.key}
        onSelect={(provider) => saveQuotaForecastPreferences({ provider })}
        compact
      />
      {selection.budget !== null || selection.waitingForBudget ? null : (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <SegmentedControl
            options={WINDOW_OPTIONS}
            selected={selection.horizon.windowKind}
            onSelect={(windowKind) => {
              if (windowKind !== selection.horizon.windowKind) {
                saveQuotaForecastPreferences({ horizon: selection.otherWindowHorizon });
              }
            }}
            compact
            flex={1}
          />
          <SegmentedControl
            options={selection.horizons.map(({ label }) => ({ value: label, label }))}
            selected={selection.horizon.label}
            onSelect={(horizon) => saveQuotaForecastPreferences({ horizon })}
            compact
            flex={1}
          />
        </View>
      )}
      {families.length > 1 ? (
        <SegmentedControl
          options={families.map(({ key, label }) => ({ value: key, label }))}
          selected={family}
          onSelect={(next) => saveQuotaForecastPreferences({ family: next })}
          compact
        />
      ) : null}
      {view?.warning ? (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {view.warning}
        </Text>
      ) : null}
      {view === null && !selection.waitingForBudget ? (
        <Text
          fontSize={16}
          color={theme.secondary}
          textAlign="center"
          numberOfLines={0}
          layout={{ paddingTop: 48, paddingBottom: 48 }}
        >
          {emptyText}
        </Text>
      ) : (
        <Summary
          key={[selection.key, selection.horizon.label, family].join()}
          view={selection.waitingForBudget ? null : view}
          waitingForHistory={waitingForHistory}
          color={color}
          chartWidth={chartWidth}
        />
      )}
      {view === null || selection.waitingForBudget ? null : <Accounts view={view} color={color} />}
    </View>
  );
}
