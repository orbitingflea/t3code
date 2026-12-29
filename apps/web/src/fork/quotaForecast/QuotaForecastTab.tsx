import { useAtomValue } from "@effect/atom-react";
import {
  connectedServerEnvironments,
  resolveQuotaForecast,
  selectQuotaForecast,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ArrowRightLeftIcon, CloudIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useState, type Ref } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";
import {
  useQuotaForecastBudgets,
  useQuotaForecastHistory,
  useQuotaGlobalResets,
  useRefreshQuotaForecastHistory,
} from "./quotaForecastState";
import { QuotaForecastBudgetSkeleton, QuotaForecastView } from "./QuotaForecastView";

export const FORECAST_TAB = { value: "forecast", label: "Forecast" } as const;

const BUDGET_COLOR = "light-dark(#2a8560,#5fd3a4)";
const PROVIDER_COLORS = {
  claude: "light-dark(#c45a37,#fa9079)",
  codex: "light-dark(#3976bf,#8bbafa)",
  agy: "#8c7bd1",
} as const;

export function QuotaForecastTab({
  selectedEnvironmentIds = null,
  now: refreshedAt,
  refreshRef,
}: {
  readonly selectedEnvironmentIds?: ReadonlySet<EnvironmentId> | null;
  readonly now: number;
  readonly refreshRef: Ref<() => void>;
}) {
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const nowMs = Math.max(refreshedAt, openedAt, Date.parse(`${useNowMinute()}:00Z`));
  const allPresentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const presentations =
    selectedEnvironmentIds === null
      ? allPresentations
      : new Map(
          [...allPresentations].filter(([environmentId]) =>
            selectedEnvironmentIds.has(environmentId),
          ),
        );
  const preferences = useQuotaForecastPreferences();
  const { budgets, refreshBudgets } = useQuotaForecastBudgets(selectedEnvironmentIds);
  const selection = selectQuotaForecast(presentations, preferences, budgets);
  const { budget, horizon, waitingForBudget } = selection;
  const history = useQuotaForecastHistory(selection.environmentId, selection.historyInput);
  const refreshHistory = useRefreshQuotaForecastHistory();
  const resetsEnvIds = connectedServerEnvironments(presentations);
  const trackGlobalResets =
    preferences.globalResetsEnabled &&
    budget === null &&
    !waitingForBudget &&
    (selection.provider.id === "claude" || selection.provider.id === "codex");
  const { predictions: globalResets, refreshGlobalResets } = useQuotaGlobalResets(
    resetsEnvIds,
    trackGlobalResets,
  );
  const { families, family, preferencesToSave, waitingForHistory, view, emptyText } =
    resolveQuotaForecast({
      presentations,
      preferences,
      selection,
      history: history.data,
      historyError: history.error,
      globalResets,
      nowMs,
    });

  useImperativeHandle(refreshRef, () => () => {
    setOpenedAt(Date.now());
    refreshHistory(selection.environmentId);
    refreshBudgets();
    refreshGlobalResets();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks the first auto-selected provider and Antigravity model family into the preferences store so later arrivals or switches keep the displayed selection.
  useEffect(() => {
    if (preferencesToSave) updateQuotaForecastPreferences(preferencesToSave);
  });

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToggleGroup
          aria-label="Provider"
          variant="segmented"
          value={[selection.key]}
          onValueChange={(next) => {
            if (next[0]) updateQuotaForecastPreferences({ provider: next[0] });
          }}
        >
          {selection.options.map((option) => (
            <Toggle key={option.key} value={option.key}>
              <span className="inline-flex items-center gap-1.5">
                {option.driver ? (
                  <ProviderInstanceIcon
                    driverKind={option.driver}
                    displayName={option.label}
                    indicatorBackground="var(--background)"
                    className="size-3.5 shrink-0"
                    iconClassName="size-3.5"
                  />
                ) : (
                  <CloudIcon aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                {option.label}
              </span>
            </Toggle>
          ))}
        </ToggleGroup>

        {budget === null && !waitingForBudget ? (
          <>
            <Button
              size="compact"
              variant="outline"
              title={horizon.windowKind === "sevenDay" ? "Switch to 5 hours" : "Switch to weekly"}
              onClick={() =>
                updateQuotaForecastPreferences({ horizon: selection.otherWindowHorizon })
              }
            >
              {selection.windowLabel}
              <ArrowRightLeftIcon aria-hidden="true" />
            </Button>

            {families.length > 1 && family ? (
              <ToggleGroup
                aria-label="Model family"
                variant="segmented"
                value={[family]}
                onValueChange={(next) => {
                  if (next[0]) updateQuotaForecastPreferences({ family: next[0] });
                }}
              >
                {families.map((item) => (
                  <Toggle key={item.key} value={item.key}>
                    {item.label}
                  </Toggle>
                ))}
              </ToggleGroup>
            ) : null}

            <div className="ms-auto">
              <ToggleGroup
                aria-label="Forecast horizon"
                variant="segmented"
                value={[horizon.label]}
                onValueChange={(next) => {
                  const selected = selection.horizons.find((item) => item.label === next[0]);
                  if (selected) updateQuotaForecastPreferences({ horizon: selected.label });
                }}
              >
                {selection.horizons.map((item) => (
                  <Toggle key={item.label} value={item.label}>
                    {item.label}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>
          </>
        ) : budget?.periodLabel ? (
          <span className="ms-auto text-xs text-muted-foreground tabular-nums">
            {budget.periodLabel}
          </span>
        ) : null}
      </div>

      {waitingForBudget ? (
        <QuotaForecastBudgetSkeleton />
      ) : view === null ? (
        <p className="py-8 text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <QuotaForecastView
          view={view}
          color={budget ? BUDGET_COLOR : PROVIDER_COLORS[selection.provider.id]}
          waitingForHistory={waitingForHistory}
        />
      )}
    </div>
  );
}
