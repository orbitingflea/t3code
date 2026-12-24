import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { ArrowRightLeftIcon, CloudIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useState, type Ref } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { QuotaForecastBudgetSkeleton, QuotaForecastBudgetView } from "./QuotaForecastBudgetView";
import { QuotaForecastPoolView } from "./QuotaForecastPoolView";
import {
  buildForecastSeries,
  collectHistoryWeights,
  discoverAntigravityFamilies,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  FIVE_HOUR_HORIZON,
  FORECAST_PROVIDERS,
  HORIZON_BY_LABEL,
  HORIZON_OPTIONS,
  mergeHistoryPoints,
  SEVEN_DAY_DURATION_MS,
  SEVEN_DAY_HORIZON,
} from "./quotaForecastMath";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";
import { useQuotaForecastBudgets, useQuotaForecastHistory } from "./quotaForecastState";

export const FORECAST_TAB = { value: "forecast", label: "Forecast" } as const;
const BUDGET_TAB_PREFIX = "budget:";

function isForecastProvider(value: string | null | undefined): value is QuotaForecastProvider {
  return FORECAST_PROVIDERS.some((item) => item.id === value);
}

function budgetTabKey(id: string): string {
  return `${BUDGET_TAB_PREFIX}${id}`;
}

function poolEnvironmentPriority(presentation: {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly usageLimitSources?: ReadonlyArray<{ readonly kind: string }> | undefined;
    readonly settings?:
      | {
          readonly usageLimitSources?:
            | Readonly<Record<string, { readonly enabled: boolean; readonly kind: string }>>
            | undefined;
        }
      | undefined;
  } | null;
}): number {
  const { serverConfig } = presentation;
  if (serverConfig === null) return 0;
  const hasLivePool =
    serverConfig.usageLimitSources?.some((source) => source.kind === "pool") ?? false;
  const hasConfiguredPool =
    hasLivePool ||
    Object.values(serverConfig.settings?.usageLimitSources ?? {}).some(
      (source) => source.enabled && source.kind === "pool",
    );
  if (!hasConfiguredPool) return 0;
  if (presentation.connection.phase !== "connected") return 1;
  return hasLivePool ? 3 : 2;
}

export function QuotaForecastTab({
  now: refreshedAt,
  refreshRef,
}: {
  readonly now: number;
  readonly refreshRef: Ref<() => void>;
}) {
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const nowMs = Math.max(refreshedAt, openedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);

  const preferences = useQuotaForecastPreferences();
  const activeHorizon = HORIZON_BY_LABEL[preferences.horizon];

  const allLimitAccounts = collectLimitAccounts(presentations);
  const availableProvider = FORECAST_PROVIDERS.find((item) =>
    allLimitAccounts.some((acct) => acct.driver === item.driver && !acct.limits.unavailable),
  )?.id;

  const { windowKind } = activeHorizon;
  const weekly = windowKind === "sevenDay";
  const windowDurationMs = weekly ? SEVEN_DAY_DURATION_MS : FIVE_HOUR_DURATION_MS;
  const windowHorizons = HORIZON_OPTIONS.filter((item) => item.windowKind === windowKind);

  let queryEnvId: EnvironmentId | null = null;
  let queryEnvPriority = 0;
  for (const [envId, presentation] of presentations) {
    const priority = poolEnvironmentPriority(presentation);
    if (priority > queryEnvPriority) {
      queryEnvId = envId;
      queryEnvPriority = priority;
    }
  }
  const hasPoolSources = queryEnvId !== null;

  const lookbackSeconds = Math.round(activeHorizon.lookbackMs / 1000);
  const historyState = useQuotaForecastHistory(queryEnvId, {
    lookbackSeconds,
    stepSeconds: activeHorizon.stepSeconds,
  });
  const budgetsState = useQuotaForecastBudgets();
  const { budgets } = budgetsState;

  const preferredBudgetId =
    preferences.provider?.startsWith(BUDGET_TAB_PREFIX) === true
      ? preferences.provider.slice(BUDGET_TAB_PREFIX.length)
      : null;
  const activeBudget =
    preferredBudgetId !== null
      ? (budgets.find((item) => item.id === preferredBudgetId) ?? null)
      : availableProvider === undefined && preferences.provider === null
        ? (budgets[0] ?? null)
        : null;
  const waitingForPreferredBudget =
    preferredBudgetId !== null && activeBudget === null && budgetsState.loading;

  const provider: QuotaForecastProvider = isForecastProvider(preferences.provider)
    ? preferences.provider
    : (availableProvider ?? "claude");
  const providerMeta =
    FORECAST_PROVIDERS.find((item) => item.id === provider) ?? FORECAST_PROVIDERS[0]!;
  const activeSelectionKey = activeBudget
    ? budgetTabKey(activeBudget.id)
    : waitingForPreferredBudget && preferences.provider !== null
      ? preferences.provider
      : provider;

  useImperativeHandle(refreshRef, () => () => {
    setOpenedAt(Date.now());
    historyState.refetch();
    budgetsState.refetch();
  });

  const historySources = historyState.data?.sources ?? [];
  const agyFamilies =
    activeBudget === null && !waitingForPreferredBudget && provider === "agy"
      ? discoverAntigravityFamilies(presentations, historySources)
      : [];
  const activeFamily =
    provider === "agy"
      ? (agyFamilies.find((f) => f.key === preferences.family)?.key ?? agyFamilies[0]?.key)
      : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks the first auto-selected provider and Antigravity model family into the preferences store so later arrivals or switches keep the displayed selection.
  useEffect(() => {
    const resolvedInitial =
      preferences.provider ??
      availableProvider ??
      (budgets[0] ? budgetTabKey(budgets[0].id) : null);
    const nextProvider =
      preferredBudgetId !== null && !waitingForPreferredBudget && activeBudget === null
        ? (availableProvider ?? "claude")
        : resolvedInitial;
    const nextFamily = preferences.family ?? activeFamily ?? null;
    if (nextProvider !== preferences.provider || nextFamily !== preferences.family) {
      updateQuotaForecastPreferences({ provider: nextProvider, family: nextFamily });
    }
  }, [
    activeBudget,
    activeFamily,
    availableProvider,
    budgets,
    preferredBudgetId,
    preferences.family,
    preferences.provider,
    waitingForPreferredBudget,
  ]);

  const liveAccounts = extractLiveForecastAccounts(
    presentations,
    provider,
    windowKind,
    activeFamily,
    nowMs,
  );
  const mergedHistory = mergeHistoryPoints(historySources);
  const liveSources =
    queryEnvId === null
      ? []
      : (presentations.get(queryEnvId)?.serverConfig?.usageLimitSources ?? []);
  const series = buildForecastSeries({
    nowMs,
    lookbackMs: activeHorizon.lookbackMs,
    horizonMs: activeHorizon.horizonMs,
    windowDurationMs,
    liveAccounts,
    historyPoints: mergedHistory,
    historyWeights: collectHistoryWeights(liveSources, windowKind),
    provider,
    windowKind,
    family: activeFamily,
  });

  const sourceErrors = historySources
    .filter((source) => source.error)
    .map((source) => `${source.label}: ${source.error}`);
  const waitingForHistory =
    hasPoolSources && historyState.data === null && historyState.error === null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToggleGroup
          aria-label="Provider"
          variant="segmented"
          value={[activeSelectionKey]}
          onValueChange={(next) => {
            const value = next[0];
            if (!value) return;
            if (isForecastProvider(value)) {
              updateQuotaForecastPreferences({ provider: value });
              return;
            }
            if (
              value.startsWith(BUDGET_TAB_PREFIX) &&
              budgets.some((item) => budgetTabKey(item.id) === value)
            ) {
              updateQuotaForecastPreferences({ provider: value });
            }
          }}
        >
          {FORECAST_PROVIDERS.map((item) => (
            <Toggle key={item.id} value={item.id}>
              <span className="inline-flex items-center gap-1.5">
                <ProviderInstanceIcon
                  driverKind={item.driver}
                  displayName={item.label}
                  indicatorBackground="var(--background)"
                  className="size-3.5 shrink-0"
                  iconClassName="size-3.5"
                />
                {item.label}
              </span>
            </Toggle>
          ))}
          {budgets.map((budget) => (
            <Toggle key={budgetTabKey(budget.id)} value={budgetTabKey(budget.id)}>
              <span className="inline-flex items-center gap-1.5">
                <CloudIcon aria-hidden="true" className="size-3.5 shrink-0" />
                {budget.label}
              </span>
            </Toggle>
          ))}
        </ToggleGroup>

        {activeBudget === null && !waitingForPreferredBudget ? (
          <>
            <Button
              size="compact"
              variant="outline"
              title={weekly ? "Switch to 5 hours" : "Switch to weekly"}
              onClick={() =>
                updateQuotaForecastPreferences({
                  horizon: (weekly ? FIVE_HOUR_HORIZON : SEVEN_DAY_HORIZON).label,
                })
              }
            >
              {weekly ? "weekly" : "5 hours"}
              <ArrowRightLeftIcon aria-hidden="true" />
            </Button>

            {provider === "agy" && agyFamilies.length > 1 && activeFamily ? (
              <ToggleGroup
                aria-label="Model family"
                variant="segmented"
                value={[activeFamily]}
                onValueChange={(next) => {
                  const val = next[0];
                  if (val) updateQuotaForecastPreferences({ family: val });
                }}
              >
                {agyFamilies.map((fam) => (
                  <Toggle key={fam.key} value={fam.key}>
                    {fam.label}
                  </Toggle>
                ))}
              </ToggleGroup>
            ) : null}

            <div className="ms-auto">
              <ToggleGroup
                aria-label="Forecast horizon"
                variant="segmented"
                value={[activeHorizon.label]}
                onValueChange={(next) => {
                  const selected = windowHorizons.find((item) => item.label === next[0]);
                  if (selected) updateQuotaForecastPreferences({ horizon: selected.label });
                }}
              >
                {windowHorizons.map((opt) => (
                  <Toggle key={opt.label} value={opt.label}>
                    {opt.label}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>
          </>
        ) : activeBudget?.periodLabel ? (
          <span className="ms-auto text-xs text-muted-foreground tabular-nums">
            {activeBudget.periodLabel}
          </span>
        ) : null}
      </div>

      {waitingForPreferredBudget ? (
        <QuotaForecastBudgetSkeleton />
      ) : activeBudget !== null ? (
        <QuotaForecastBudgetView budget={activeBudget} nowMs={nowMs} />
      ) : (
        <QuotaForecastPoolView
          series={series}
          providerLabel={providerMeta.label}
          providerColor={providerMeta.color}
          windowKind={windowKind}
          horizonLabel={activeHorizon.label}
          nowMs={nowMs}
          hasPoolSources={hasPoolSources}
          waitingForHistory={waitingForHistory}
          historyError={historyState.error}
          sourceErrors={sourceErrors}
        />
      )}
    </div>
  );
}
