import { useAtomValue } from "@effect/atom-react";
import type { QuotaForecastBudgetEntry } from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  buildBudgetLimitsPanelView,
  buildProviderLimitsPanelView,
  connectedServerEnvironment,
  FORECAST_PROVIDERS,
  partitionProviderLimitWindows,
  poolEnvironment,
  type ForecastTone,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks, collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { memo, type ReactNode, useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { ProviderIcon } from "../../features/modelPicker/ProviderIcon.tsx";
import { useScreenSize } from "../../features/thread/embedWidth.ts";
import { useProviderColors } from "../../features/usage/usageColors.ts";
import {
  CARD_SLOT_LAYOUT,
  ExternalUsageLinkCard,
  LimitNoticesCard,
  LimitPoolCard,
  PoolWindowRow,
  QuotaSourceCard,
  selectPresentations,
} from "../../features/usage/UsageLimits.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { ToggleRow } from "../../features/settings/controls.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { QuotaForecastChart } from "./QuotaForecastChart.tsx";
import {
  budgetsAtomFor,
  DEFAULT_SEVEN_DAY_HISTORY_INPUT,
  extractHistoryState,
  globalResetsAtomFor,
  historyAtomFor,
  NO_HISTORY_ATOM,
  quotaForecastPreferencesAtom,
  saveQuotaForecastPreferences,
} from "./quotaForecastState.ts";

const LIST_PADDING = 20;
const CARD_PADDING = 16;

const FORECAST_DRIVERS = new Set<ServerProvider["driver"]>(
  FORECAST_PROVIDERS.map((entry) => entry.driver),
);

const WINDOW_OPTIONS = [
  { value: "sevenDay", label: "Weekly" },
  { value: "fiveHour", label: "5 hours" },
] as const;

const EMPTY_PRESENTATIONS_ATOM = Atom.make<
  Atom.Type<typeof environmentPresentations.presentationsWithProvidersAtom>
>(new Map());

function toneColor(theme: Theme, tone: ForecastTone): string {
  if (tone === "danger") return theme.danger;
  if (tone === "warning") return theme.warning;
  return tone === "muted" ? theme.secondary : theme.foreground;
}

function Placeholder(props: { readonly width?: number; readonly height: number }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        height: props.height,
        ...(props.width === undefined ? {} : { width: props.width }),
      }}
      style={{ background: theme.subtle, cornerRadius: 8 }}
    />
  );
}

const ProviderLimitsBlock = memo(function ProviderLimitsBlock(props: {
  readonly providerId: QuotaForecastProvider;
  readonly pool: LimitPool;
  readonly now: number;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly environmentIds: readonly string[] | null;
}) {
  const { providerId, pool, now, selectedEnvironmentIds, environmentIds } = props;
  const theme = useTheme();
  const providerColors = useProviderColors();
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  const [expanded, setExpanded] = useState(false);

  const allPresentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const presentations = useMemo(
    () => selectPresentations(allPresentations, selectedEnvironmentIds),
    [allPresentations, selectedEnvironmentIds],
  );
  const preferences = useAtomValue(quotaForecastPreferencesAtom);
  const poolEnvId = useMemo(() => poolEnvironment(presentations), [presentations]);
  const resetsEnvId = useMemo(() => connectedServerEnvironment(presentations), [presentations]);

  const defaultHistoryResult = useAtomValue(
    useMemo(
      () => historyAtomFor(presentations, poolEnvId, DEFAULT_SEVEN_DAY_HISTORY_INPUT),
      [presentations, poolEnvId],
    ),
  );
  const defaultHistory = useMemo(
    () => extractHistoryState(defaultHistoryResult),
    [defaultHistoryResult],
  );

  const resetsResult = useAtomValue(
    useMemo(
      () => globalResetsAtomFor(resetsEnvId, preferences.globalResetsEnabled),
      [resetsEnvId, preferences.globalResetsEnabled],
    ),
  );
  const globalResets = useMemo(
    () =>
      preferences.globalResetsEnabled
        ? (AsyncResult.getOrElse(resetsResult, () => null)?.predictions ?? [])
        : [],
    [preferences.globalResetsEnabled, resetsResult],
  );

  const preliminary = useMemo(
    () =>
      buildProviderLimitsPanelView({
        presentations,
        providerId,
        expanded,
        preferences,
        history: defaultHistory.data,
        historyError: defaultHistory.error,
        globalResets,
        nowMs: now,
      }),
    [presentations, providerId, expanded, preferences, defaultHistory, globalResets, now],
  );

  const needsCustomHistory =
    expanded &&
    (preliminary.historyInput.lookbackSeconds !== DEFAULT_SEVEN_DAY_HISTORY_INPUT.lookbackSeconds ||
      preliminary.historyInput.stepSeconds !== DEFAULT_SEVEN_DAY_HISTORY_INPUT.stepSeconds);
  const customHistoryResult = useAtomValue(
    useMemo(
      () =>
        needsCustomHistory
          ? historyAtomFor(presentations, poolEnvId, preliminary.historyInput)
          : NO_HISTORY_ATOM,
      [needsCustomHistory, presentations, poolEnvId, preliminary.historyInput],
    ),
  );
  const panel = useMemo(() => {
    if (!needsCustomHistory) return preliminary;
    const custom = extractHistoryState(customHistoryResult);
    return buildProviderLimitsPanelView({
      presentations,
      providerId,
      expanded,
      preferences,
      history: custom.data,
      historyError: custom.error,
      globalResets,
      nowMs: now,
    });
  }, [
    needsCustomHistory,
    preliminary,
    customHistoryResult,
    presentations,
    providerId,
    expanded,
    preferences,
    globalResets,
    now,
  ]);

  const color = providerColors[providerId === "agy" ? "antigravity" : providerId];
  const chartWidth = Math.floor(
    width - insets.left - insets.right - 2 * (LIST_PADDING + CARD_PADDING),
  );
  const { view, waitingForHistory, takeaway, hiddenFamilyAlert, nextReset, families, family } =
    panel;
  const partitioned = useMemo(
    () => partitionProviderLimitWindows(pool, expanded ? family : undefined),
    [pool, expanded, family],
  );
  const drainStat = view?.stats[1];
  const activeFamilyLabel =
    providerId === "agy" && family ? families.find((item) => item.key === family)?.label : null;

  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 14, padding: CARD_PADDING }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View layout={{ flex: 1, gap: 6 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ProviderIcon driver={pool.driver} size={20} />
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {panel.provider.label}
              </Text>
              {activeFamilyLabel ? (
                <Text fontSize={13} color={theme.secondary}>
                  {`· ${activeFamilyLabel}`}
                </Text>
              ) : null}
            </View>
            {view ? (
              <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
                <Text fontSize={28} fontWeight="bold" color={theme.foreground}>
                  {panel.headlineValue}
                </Text>
                <Text fontSize={13} color={theme.secondary}>
                  left
                </Text>
                {waitingForHistory && takeaway.needsHistory ? (
                  <Placeholder width={84} height={14} />
                ) : takeaway.text ? (
                  <Text
                    fontSize={14}
                    fontWeight="medium"
                    color={toneColor(theme, takeaway.tone)}
                    numberOfLines={1}
                    layout={{ flexShrink: 1 }}
                  >
                    {takeaway.text}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {nextReset ? (
              waitingForHistory && nextReset.needsHistory ? (
                <Placeholder width={104} height={12} />
              ) : (
                <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                  {`↻ ${nextReset.text}`}
                </Text>
              )
            ) : null}
            {hiddenFamilyAlert ? (
              <Text fontSize={12} fontWeight="medium" color={theme.warning} numberOfLines={1}>
                {hiddenFamilyAlert}
              </Text>
            ) : null}
          </View>
          <Pressable
            onPress={() => setExpanded((current) => !current)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 6,
              paddingBottom: 6,
            }}
            style={{ background: theme.subtle, cornerRadius: 12 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
              {expanded ? "Hide" : "Details"}
            </Text>
            <Icon
              name={expanded ? "chevron.up" : "chevron.down"}
              size={11}
              color={theme.secondary}
            />
          </Pressable>
        </View>

        {expanded && view ? (
          <View layout={{ gap: 8 }}>
            <View layout={{ flexDirection: "row", gap: 8 }}>
              <SegmentedControl
                options={WINDOW_OPTIONS}
                selected={panel.horizon.windowKind}
                onSelect={(windowKind) => {
                  if (windowKind !== panel.horizon.windowKind) {
                    saveQuotaForecastPreferences({
                      providerHorizons: {
                        ...preferences.providerHorizons,
                        [providerId]: panel.otherWindowHorizon,
                      },
                    });
                  }
                }}
                compact
                flex={1}
              />
              <SegmentedControl
                options={panel.horizons.map(({ label }) => ({ value: label, label }))}
                selected={panel.horizon.label}
                onSelect={(horizon) =>
                  saveQuotaForecastPreferences({
                    providerHorizons: { ...preferences.providerHorizons, [providerId]: horizon },
                  })
                }
                compact
                flex={1}
              />
            </View>
            {families.length > 1 && family ? (
              <SegmentedControl
                options={families.map(({ key, label }) => ({ value: key, label }))}
                selected={family}
                onSelect={(next) => saveQuotaForecastPreferences({ family: next })}
                compact
              />
            ) : null}
            {!waitingForHistory && drainStat ? (
              <Text fontSize={12} color={theme.secondary}>
                {`${view.accounts.length} ${view.accounts.length === 1 ? "account" : "accounts"} · ${drainStat.value === "Idle" ? "Idle" : `Using ${drainStat.value}`}`}
              </Text>
            ) : null}
          </View>
        ) : null}

        {view ? (
          waitingForHistory ? (
            <Placeholder height={232} />
          ) : (
            <QuotaForecastChart view={view} color={color} width={chartWidth} />
          )
        ) : null}

        {view?.note && !(waitingForHistory && view.note.tone === "muted") ? (
          <Text fontSize={12} color={toneColor(theme, view.note.tone)} numberOfLines={0}>
            {view.note.text}
          </Text>
        ) : null}

        {partitioned.primary.length > 0 ? (
          <View layout={{ gap: 14 }}>
            {partitioned.primary.map((window) => (
              <PoolWindowRow
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={now}
                environmentIds={environmentIds}
              />
            ))}
          </View>
        ) : null}

        {expanded && partitioned.secondary.length > 0 ? (
          <View layout={{ gap: 12, paddingTop: 4 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
              Additional limits
            </Text>
            {partitioned.secondary.map((window) => (
              <PoolWindowRow
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={now}
                environmentIds={environmentIds}
              />
            ))}
          </View>
        ) : null}

        {expanded && view && view.accounts.length > 0 ? (
          <View layout={{ gap: 10, paddingTop: 4 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
              {view.accountsTitle}
            </Text>
            {view.accounts.map((account) => (
              <View key={account.id} layout={{ gap: 4 }}>
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text
                    fontSize={14}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                    layout={{ flex: 1 }}
                  >
                    {account.label}
                  </Text>
                  <Text fontSize={14} fontWeight="medium" color={toneColor(theme, account.tone)}>
                    {account.remaining}
                  </Text>
                </View>
                <View
                  layout={{ height: 5, flexDirection: "row", overflow: "hidden" }}
                  style={{ background: theme.subtle, cornerRadius: 3 }}
                >
                  <View
                    layout={{ width: `${account.remainingPct}%` }}
                    style={{
                      background: account.tone === "warning" ? theme.warning : color,
                      cornerRadius: 3,
                    }}
                  />
                </View>
                <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                  {[account.detail, account.status].filter(Boolean).join(" · ")}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const BudgetLimitsBlock = memo(function BudgetLimitsBlock(props: {
  readonly entry: QuotaForecastBudgetEntry;
  readonly label: string;
  readonly now: number;
}) {
  const { entry, label, now } = props;
  const theme = useTheme();
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  const [expanded, setExpanded] = useState(false);

  const panel = useMemo(
    () => buildBudgetLimitsPanelView({ entry, label, nowMs: now }),
    [entry, label, now],
  );
  const { view, takeaway, nextReset } = panel;
  if (!view) return null;

  const color = theme.appearance === "dark" ? "#5fd3a4" : "#2a8560";
  const chartWidth = Math.floor(
    width - insets.left - insets.right - 2 * (LIST_PADDING + CARD_PADDING),
  );
  const burnStat = view.stats[1];

  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 14, padding: CARD_PADDING }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View layout={{ flex: 1, gap: 6 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="cloud" size={18} color={theme.foreground} />
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {panel.label}
              </Text>
              {panel.periodLabel ? (
                <Text fontSize={12} color={theme.secondary}>
                  {panel.periodLabel}
                </Text>
              ) : null}
            </View>
            <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
              <Text fontSize={28} fontWeight="bold" color={theme.foreground}>
                {panel.headlineValue}
              </Text>
              <Text fontSize={13} color={theme.secondary}>
                left
              </Text>
              {takeaway.text ? (
                <Text
                  fontSize={14}
                  fontWeight="medium"
                  color={toneColor(theme, takeaway.tone)}
                  numberOfLines={1}
                  layout={{ flexShrink: 1 }}
                >
                  {takeaway.text}
                </Text>
              ) : null}
            </View>
            {nextReset ? (
              <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                {`↻ ${nextReset.text}`}
              </Text>
            ) : null}
          </View>
          <Pressable
            onPress={() => setExpanded((current) => !current)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 6,
              paddingBottom: 6,
            }}
            style={{ background: theme.subtle, cornerRadius: 12 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
              {expanded ? "Hide" : "Details"}
            </Text>
            <Icon
              name={expanded ? "chevron.up" : "chevron.down"}
              size={11}
              color={theme.secondary}
            />
          </Pressable>
        </View>

        {view.warning ? (
          <Text fontSize={13} color={theme.danger} numberOfLines={0}>
            {view.warning}
          </Text>
        ) : null}

        {expanded && burnStat ? (
          <Text fontSize={12} color={theme.secondary}>
            {`${panel.headlineDetail} · Burn ${burnStat.value} (${burnStat.detail})`}
          </Text>
        ) : null}

        <QuotaForecastChart view={view} color={color} width={chartWidth} />

        {view.note ? (
          <Text fontSize={12} color={toneColor(theme, view.note.tone)} numberOfLines={0}>
            {view.note.text}
          </Text>
        ) : null}

        {view.accounts.length > 0 ? (
          <View layout={{ gap: 10 }}>
            {view.accounts.map((account) => (
              <View key={account.id} layout={{ gap: 4 }}>
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text
                    fontSize={14}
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
                  <Text fontSize={14} fontWeight="medium" color={toneColor(theme, account.tone)}>
                    {account.remaining}
                  </Text>
                </View>
                <View
                  layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
                  style={{ background: theme.subtle, cornerRadius: 3 }}
                >
                  <View
                    layout={{ width: `${account.remainingPct}%` }}
                    style={{
                      background: account.tone === "warning" ? theme.warning : color,
                      cornerRadius: 3,
                    }}
                  />
                </View>
                <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                  {(expanded ? [account.detail, account.status] : [account.status])
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
});

export function useMergedUsageLimitBlocks(props: {
  readonly enabled: boolean;
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}): readonly { readonly key: string; readonly node: ReactNode; readonly signature: string }[] {
  const { enabled, now, failedLabels, selectedEnvironmentIds } = props;
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(
    enabled ? environmentPresentations.presentationsWithProvidersAtom : EMPTY_PRESENTATIONS_ATOM,
  );
  const budgetsState = useAtomValue(
    useMemo(() => budgetsAtomFor(selectedEnvironmentIds), [selectedEnvironmentIds]),
  );
  const environmentIds = useMemo(
    () => (selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]),
    [selectedEnvironmentIds],
  );

  return useMemo(() => {
    if (!enabled) return [];
    const selected = selectPresentations(presentations, selectedEnvironmentIds);
    const pools = collectLimitPools(collectLimitAccounts(selected), now);
    const quotaSources = collectHttpQuotaSources(selected);
    const notices = collectLimitNotices(selected, m);
    const externalLinks = collectExternalUsageLinks(selected, m);
    const blocks: { readonly key: string; readonly node: ReactNode; readonly signature: string }[] =
      [];

    if (
      pools.length === 0 &&
      budgetsState.budgets.length === 0 &&
      !budgetsState.loading &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0
    ) {
      const emptyText =
        selected.size === 0
          ? m(msg("Select an environment to see limits."))
          : m(msg("No provider on the selected environments reports subscription limits."));
      blocks.push({
        key: "limits:empty",
        signature: `empty:${emptyText}`,
        node: (
          <View layout={CARD_SLOT_LAYOUT}>
            <Text
              fontSize={16}
              color={theme.secondary}
              textAlign="center"
              numberOfLines={0}
              layout={{ paddingTop: 48, paddingBottom: 48 }}
            >
              {emptyText}
            </Text>
          </View>
        ),
      });
      return blocks;
    }

    for (const { id, driver } of FORECAST_PROVIDERS) {
      const pool = pools.find((candidate) => candidate.driver === driver);
      if (!pool) continue;
      blocks.push({
        key: `limits:forecast:${id}`,
        signature: JSON.stringify([pool, now, environmentIds]),
        node: (
          <ProviderLimitsBlock
            providerId={id}
            pool={pool}
            now={now}
            selectedEnvironmentIds={selectedEnvironmentIds}
            environmentIds={environmentIds}
          />
        ),
      });
    }

    if (budgetsState.loading && budgetsState.budgets.length === 0) {
      blocks.push({
        key: "limits:budgets:loading",
        signature: "budgets:loading",
        node: (
          <View layout={CARD_SLOT_LAYOUT}>
            <View
              layout={{ gap: 14, padding: CARD_PADDING }}
              style={{ background: theme.groupedCard, cornerRadius: 24 }}
            >
              <Placeholder width={120} height={18} />
              <Placeholder width={96} height={28} />
              <Placeholder height={192} />
            </View>
          </View>
        ),
      });
    }

    const duplicateBudgetLabels = new Set(
      budgetsState.budgets
        .map((entry) => entry.budget.label)
        .filter((label, index, labels) => labels.indexOf(label) !== index),
    );
    for (const entry of budgetsState.budgets) {
      const envLabel = selected.get(entry.environmentId)?.entry.target.label;
      const label =
        duplicateBudgetLabels.has(entry.budget.label) && envLabel
          ? `${entry.budget.label} · ${envLabel}`
          : entry.budget.label;
      blocks.push({
        key: `limits:budget:${entry.environmentId}:${entry.budget.id}`,
        signature: JSON.stringify([entry, label, now]),
        node: <BudgetLimitsBlock entry={entry} label={label} now={now} />,
      });
    }

    for (const pool of pools) {
      if (FORECAST_DRIVERS.has(pool.driver)) continue;
      blocks.push({
        key: `limits:pool:${pool.driver}`,
        signature: JSON.stringify([pool, now, environmentIds]),
        node: <LimitPoolCard pool={pool} now={now} environmentIds={environmentIds} />,
      });
    }

    for (const source of quotaSources) {
      blocks.push({
        key: `limits:quota:${source.key}`,
        signature: JSON.stringify([source, now]),
        node: <QuotaSourceCard source={source} now={now} />,
      });
    }

    for (const link of externalLinks) {
      blocks.push({
        key: `limits:link:${link.driver}:${link.url}`,
        signature: JSON.stringify(link),
        node: <ExternalUsageLinkCard link={link} />,
      });
    }

    if (notices.length > 0 || failedLabels.length > 0) {
      blocks.push({
        key: "limits:notices",
        signature: JSON.stringify([notices, failedLabels]),
        node: <LimitNoticesCard notices={notices} failedLabels={failedLabels} />,
      });
    }

    return blocks;
  }, [
    enabled,
    presentations,
    selectedEnvironmentIds,
    budgetsState,
    now,
    m,
    failedLabels,
    theme.secondary,
    theme.groupedCard,
    environmentIds,
  ]);
}

export function GlobalResetsPreferenceRow() {
  const enabled = useAtomValue(quotaForecastPreferencesAtom).globalResetsEnabled;
  return (
    <ToggleRow
      title="Official reset predictions"
      description="Show upcoming Claude and Codex resets on usage charts using public reset trackers. No account or usage data is sent."
      value={enabled}
      onChange={(globalResetsEnabled) => saveQuotaForecastPreferences({ globalResetsEnabled })}
    />
  );
}
