import { useAtomValue } from "@effect/atom-react";
import type { QuotaForecastBudgetEntry } from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  buildBudgetLimitsPanelView,
  buildProviderLimitsPanelView,
  connectedServerEnvironments,
  FORECAST_PROVIDERS,
  type ForecastTone,
  partitionProviderLimitWindows,
  selectProviderLimitsQuery,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import { themeColorWithContrast } from "@t3tools/shared/mobileTheme";
import { type LimitPool, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { ProviderIcon } from "../../features/modelPicker/ProviderIcon.tsx";
import { ToggleRow } from "../../features/settings/controls.tsx";
import { useScreenSize } from "../../features/thread/embedWidth.ts";
import { useProviderColors } from "../../features/usage/usageColors.ts";
import {
  AccountChip,
  CARD_SLOT_LAYOUT,
  CreditCount,
  PoolWindowRow,
  selectPresentations,
  type UsageLimitBlock,
  useUsageLimitBlocks,
} from "../../features/usage/UsageLimits.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { QuotaForecastChart } from "./QuotaForecastChart.tsx";
import {
  quotaForecastPreferencesAtom,
  saveQuotaForecastPreferences,
  useQuotaForecastBudgets,
  useQuotaForecastHistories,
  useQuotaGlobalResets,
} from "./quotaForecastState.ts";

const LIST_PADDING = 20;
const CARD_PADDING = 16;
const WINDOW_OPTIONS = [
  { value: "sevenDay", label: "Weekly" },
  { value: "fiveHour", label: "5 hours" },
] as const;

const PROVIDER_BY_DRIVER = new Map(FORECAST_PROVIDERS.map((entry) => [entry.driver, entry.id]));

function toneColor(theme: Theme, tone: ForecastTone): string {
  if (tone === "danger") return themeColorWithContrast(theme.danger, theme.groupedCard, 4.5);
  if (tone === "warning") return themeColorWithContrast(theme.warning, theme.groupedCard, 4.5);
  return tone === "muted" ? theme.secondary : theme.foreground;
}

function Card(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View layout={CARD_SLOT_LAYOUT}>
      <View
        layout={{ gap: 14, padding: CARD_PADDING }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        {props.children}
      </View>
    </View>
  );
}

function Placeholder(props: { readonly height: number }) {
  const theme = useTheme();
  return (
    <View layout={{ height: props.height }} style={{ background: theme.subtle, cornerRadius: 8 }} />
  );
}

function DetailsToggle(props: { readonly expanded: boolean; readonly onToggle: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32 }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
        Details
      </Text>
      <Icon
        name={props.expanded ? "chevron.up" : "chevron.down"}
        size={12}
        color={theme.secondary}
      />
    </Pressable>
  );
}

function ProviderLimitsCard(props: {
  readonly pool: LimitPool;
  readonly providerId: QuotaForecastProvider;
  readonly now: number;
  readonly environmentIds: readonly EnvironmentId[] | null;
  readonly defaultNode: ReactNode;
}) {
  const { pool, providerId, environmentIds, defaultNode } = props;
  const theme = useTheme();
  const providerColors = useProviderColors();
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const preferences = useAtomValue(quotaForecastPreferencesAtom);
  const allPresentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [expanded, setExpanded] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const nowMs = Math.max(openedAt, props.now);

  const selectedIds = useMemo(
    () => (environmentIds === null ? null : new Set(environmentIds)),
    [environmentIds],
  );
  const presentations = useMemo(
    () => selectPresentations(allPresentations, selectedIds),
    [allPresentations, selectedIds],
  );
  const connectedEnvIds = useMemo(
    () => connectedServerEnvironments(presentations),
    [presentations],
  );
  const globalResets = useQuotaGlobalResets(
    connectedEnvIds,
    preferences.globalResetsEnabled && (providerId === "claude" || providerId === "codex"),
  );
  const query = selectProviderLimitsQuery({
    presentations,
    pool,
    providerId,
    preferences,
    expanded,
    nowMs,
  });
  const histories = useQuotaForecastHistories(
    query.environmentIds,
    query.historyInput,
    query.fallbackEnvironmentIds,
    query.provider.driver,
    { environmentIds: query.scopeEnvironmentIds },
  );
  const panel = buildProviderLimitsPanelView({
    presentations,
    query,
    histories,
    globalResets,
    showUsed,
    nowMs,
  });

  if (!panel.view && !panel.waitingForHistory) return defaultNode;

  const color = providerColors[providerId === "agy" ? "antigravity" : providerId];
  const single = pool.accounts.length === 1 ? pool.accounts[0] : undefined;
  const chartWidth = Math.floor(
    width - insets.left - insets.right - 2 * (LIST_PADDING + CARD_PADDING),
  );
  const { primary, secondary } = partitionProviderLimitWindows(pool, panel.family);
  const displayedPct =
    panel.remainingPct === null
      ? null
      : usageLimitDisplayPercent(Math.round(panel.remainingPct), showUsed);
  const metadata = [panel.nextResetText, panel.drainSummary].filter(Boolean).join(" · ");

  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <ProviderIcon driver={pool.driver} size={20} />
        <View layout={{ flex: 1, gap: 2 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {panel.label}
            </Text>
            {!expanded && panel.families.length > 1 && panel.familyLabel ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
                {panel.familyLabel}
              </Text>
            ) : null}
          </View>
          {single?.displayName && single.displayName !== panel.label ? (
            <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
              {single.displayName}
            </Text>
          ) : null}
        </View>
        {single?.email ? <AccountChip email={single.email} /> : null}
        {single ? <CreditCount account={single} /> : null}
        <DetailsToggle expanded={expanded} onToggle={() => setExpanded((current) => !current)} />
      </View>

      <View layout={{ gap: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          {displayedPct === null ? null : (
            <Text fontSize={28} fontWeight="bold" color={theme.foreground}>
              {`${displayedPct}%`}
            </Text>
          )}
          <Text fontSize={14} color={theme.secondary}>
            {showUsed ? "used" : "left"}
          </Text>
          <View layout={{ flex: 1 }} />
          {panel.takeaway === null ? null : (
            <Text
              fontSize={14}
              fontWeight="medium"
              color={toneColor(theme, panel.takeawayTone)}
              numberOfLines={1}
            >
              {panel.takeaway}
            </Text>
          )}
        </View>
        {metadata === "" ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {metadata}
          </Text>
        )}
        {panel.secondaryAlert === null ? null : (
          <Text
            fontSize={12}
            fontWeight="medium"
            color={toneColor(theme, "danger")}
            numberOfLines={0}
          >
            {panel.secondaryAlert}
          </Text>
        )}
      </View>

      {expanded ? (
        <View layout={{ gap: 8 }}>
          <View layout={{ flexDirection: "row", gap: 8 }}>
            {panel.canSwitchWindow ? (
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
            ) : null}
            <SegmentedControl
              options={panel.horizons.map(({ label }) => ({ value: label, label }))}
              selected={panel.horizon.label}
              onSelect={(horizon) =>
                saveQuotaForecastPreferences({
                  providerHorizons: {
                    ...preferences.providerHorizons,
                    [providerId]: horizon,
                  },
                })
              }
              compact
              flex={1}
            />
          </View>
          {panel.families.length > 1 && panel.family !== undefined ? (
            <SegmentedControl
              options={panel.families.map(({ key, label }) => ({ value: key, label }))}
              selected={panel.family}
              onSelect={(family) => saveQuotaForecastPreferences({ family })}
              compact
            />
          ) : null}
        </View>
      ) : null}

      {panel.waitingForHistory || panel.view === null ? (
        <Placeholder height={236} />
      ) : (
        <QuotaForecastChart view={panel.view} color={color} width={chartWidth} />
      )}

      {panel.view?.note && !panel.waitingForHistory ? (
        <Text fontSize={12} color={toneColor(theme, panel.view.note.tone)} numberOfLines={0}>
          {panel.view.note.text}
        </Text>
      ) : null}

      {primary.map((window) => (
        <PoolWindowRow
          key={`${window.kind}:${window.id}`}
          pool={window}
          color={color}
          now={nowMs}
          environmentIds={environmentIds}
        />
      ))}

      {expanded && secondary.length > 0 ? (
        <View layout={{ gap: 12, paddingTop: 4 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
            Additional limits
          </Text>
          {secondary.map((window) => (
            <PoolWindowRow
              key={`${window.kind}:${window.id}`}
              pool={window}
              color={color}
              now={nowMs}
              environmentIds={environmentIds}
            />
          ))}
        </View>
      ) : null}
    </Card>
  );
}

function BudgetLimitsCard(props: {
  readonly entry: QuotaForecastBudgetEntry;
  readonly duplicateLabel: boolean;
  readonly now: number;
}) {
  const { entry, duplicateLabel } = props;
  const theme = useTheme();
  const { width } = useScreenSize();
  const insets = useSafeArea("left", "right");
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [expanded, setExpanded] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const nowMs = Math.max(openedAt, props.now);
  const duplicateLabels = useMemo(
    () => (duplicateLabel ? new Set([entry.budget.label]) : new Set<string>()),
    [duplicateLabel, entry.budget.label],
  );
  const panel = buildBudgetLimitsPanelView(presentations, entry, duplicateLabels, nowMs);
  const color = theme.appearance === "dark" ? "#5fd3a4" : "#2a8560";
  const chartWidth = Math.floor(
    width - insets.left - insets.right - 2 * (LIST_PADDING + CARD_PADDING),
  );
  const metadata = [panel.nextResetText, panel.burnSummary, panel.staleUpdatedText]
    .filter(Boolean)
    .join(" · ");

  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 1 }}
        >
          {panel.label}
        </Text>
        {panel.periodLabel === null ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {panel.periodLabel}
          </Text>
        )}
        <View layout={{ flex: 1 }} />
        {panel.view !== null && panel.accounts.length > 0 ? (
          <DetailsToggle expanded={expanded} onToggle={() => setExpanded((current) => !current)} />
        ) : null}
      </View>

      {panel.view === null ? (
        <Text fontSize={14} color={panel.error ? theme.warning : theme.secondary} numberOfLines={0}>
          {panel.error ?? `No ${panel.label} monthly budget accounts reported yet.`}
        </Text>
      ) : (
        <>
          {panel.view.warning === null ? null : (
            <Text fontSize={13} color={theme.danger} numberOfLines={0}>
              {panel.view.warning}
            </Text>
          )}
          <View layout={{ gap: 4 }}>
            <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              <Text fontSize={28} fontWeight="bold" color={theme.foreground}>
                {panel.headlineValue}
              </Text>
              <Text fontSize={14} color={theme.secondary}>
                {panel.headlineUnit}
              </Text>
              <View layout={{ flex: 1 }} />
              <Text
                fontSize={14}
                fontWeight="medium"
                color={toneColor(theme, panel.takeawayTone)}
                numberOfLines={1}
              >
                {panel.takeaway}
              </Text>
            </View>
            <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
              {panel.reserveSummary}
            </Text>
            {metadata === "" ? null : (
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {metadata}
              </Text>
            )}
          </View>

          <QuotaForecastChart view={panel.view} color={color} width={chartWidth} />

          {panel.view.note === null ? null : (
            <Text fontSize={12} color={toneColor(theme, panel.view.note.tone)} numberOfLines={0}>
              {panel.view.note.text}
            </Text>
          )}

          {expanded ? (
            <View layout={{ gap: 12, paddingTop: 4 }}>
              {panel.accounts.map((account) => (
                <View key={account.id} layout={{ gap: 6 }}>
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
                      {`${account.remaining} left`}
                    </Text>
                  </View>
                  <View
                    layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
                    style={{ background: theme.border, cornerRadius: 3 }}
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
        </>
      )}
    </Card>
  );
}

export function useMergedUsageLimitBlocks(props: {
  readonly enabled: boolean;
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}): readonly UsageLimitBlock[] {
  const { enabled, now, failedLabels, selectedEnvironmentIds } = props;
  const budgets = useQuotaForecastBudgets(selectedEnvironmentIds, enabled);
  const renderPool = useCallback(
    ({
      pool,
      environmentIds,
      defaultNode,
    }: {
      readonly pool: LimitPool;
      readonly environmentIds: readonly EnvironmentId[] | null;
      readonly defaultNode: ReactNode;
    }) => {
      const providerId = PROVIDER_BY_DRIVER.get(pool.driver);
      if (providerId === undefined) return defaultNode;
      return (
        <ProviderLimitsCard
          pool={pool}
          providerId={providerId}
          now={now}
          environmentIds={environmentIds}
          defaultNode={defaultNode}
        />
      );
    },
    [now],
  );
  const extraBlocks = useMemo<readonly UsageLimitBlock[]>(() => {
    if (!enabled) return [];
    if (budgets.loading && budgets.budgets.length === 0) {
      return [
        {
          key: "limits:budget:loading",
          signature: "budget:loading",
          node: (
            <Card>
              <Placeholder height={236} />
            </Card>
          ),
        },
      ];
    }
    if (budgets.budgets.length === 0) return [];
    const duplicateLabels = new Set(
      budgets.budgets
        .map((entry) => entry.budget.label)
        .filter((label, index, labels) => labels.indexOf(label) !== index),
    );
    return budgets.budgets.map((entry) => {
      const duplicateLabel = duplicateLabels.has(entry.budget.label);
      return {
        key: `limits:budget:${entry.environmentId}:${entry.budget.id}`,
        signature: JSON.stringify([entry, duplicateLabel, now]),
        node: <BudgetLimitsCard entry={entry} duplicateLabel={duplicateLabel} now={now} />,
      };
    });
  }, [budgets.budgets, budgets.loading, enabled, now]);

  return useUsageLimitBlocks({
    enabled,
    now,
    failedLabels,
    selectedEnvironmentIds,
    renderPool,
    extraBlocks,
  });
}

export function OfficialResetsToggle() {
  const enabled = useAtomValue(
    quotaForecastPreferencesAtom,
    (preferences) => preferences.globalResetsEnabled,
  );
  return (
    <ToggleRow
      title="Official reset predictions"
      description="Show upcoming Claude and Codex resets on usage charts using public reset trackers. No account or usage data is sent."
      value={enabled}
      onChange={(globalResetsEnabled) => saveQuotaForecastPreferences({ globalResetsEnabled })}
    />
  );
}
