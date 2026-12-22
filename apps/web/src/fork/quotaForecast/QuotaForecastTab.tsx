import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { ArrowRightLeftIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useState, type Ref } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { QuotaForecastChart } from "./QuotaForecastChart";
import {
  buildForecastSeries,
  collectHistoryWeights,
  discoverAntigravityFamilies,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  FIVE_HOUR_HORIZON,
  FORECAST_PROVIDERS,
  formatRelativeDuration,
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
import { useQuotaForecastHistory } from "./quotaForecastState";

export const FORECAST_TAB = { value: "forecast", label: "Forecast" } as const;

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
  const provider = preferences.provider ?? availableProvider ?? "claude";
  const providerMeta =
    FORECAST_PROVIDERS.find((item) => item.id === provider) ?? FORECAST_PROVIDERS[0]!;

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
      if (priority === 3) break;
    }
  }
  const hasPoolSources = queryEnvId !== null;

  const lookbackSeconds = Math.round(activeHorizon.lookbackMs / 1000);
  const historyState = useQuotaForecastHistory(queryEnvId, {
    lookbackSeconds,
    stepSeconds: activeHorizon.stepSeconds,
  });

  useImperativeHandle(refreshRef, () => () => {
    setOpenedAt(Date.now());
    historyState.refetch();
  });

  const historySources = historyState.data?.sources ?? [];
  const agyFamilies =
    provider === "agy" ? discoverAntigravityFamilies(presentations, historySources) : [];
  const activeFamily =
    provider === "agy"
      ? (agyFamilies.find((f) => f.key === preferences.family)?.key ?? agyFamilies[0]?.key)
      : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks the first auto-selected provider and Antigravity model family into the preferences store so later arrivals or switches keep the displayed selection.
  useEffect(() => {
    const nextProvider = preferences.provider ?? availableProvider ?? null;
    const nextFamily = preferences.family ?? activeFamily ?? null;
    if (nextProvider !== preferences.provider || nextFamily !== preferences.family) {
      updateQuotaForecastPreferences({ provider: nextProvider, family: nextFamily });
    }
  }, [activeFamily, availableProvider, preferences.family, preferences.provider]);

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
  const showPlans = series.accounts.some((acct) => acct.plan !== series.accounts[0]?.plan);
  const hasHistory = series.historyPoints.length > 0;
  const waitingForHistory =
    hasPoolSources && historyState.data === null && historyState.error === null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToggleGroup
          aria-label="Provider"
          variant="segmented"
          value={[provider]}
          onValueChange={(next) => {
            const selected = FORECAST_PROVIDERS.find((item) => item.id === next[0]);
            if (selected) updateQuotaForecastPreferences({ provider: selected.id });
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
        </ToggleGroup>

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
      </div>

      {series.accountCount === 0 ? (
        <p className="py-8 text-sm text-muted-foreground">
          No {providerMeta.label} {windowKind === "fiveHour" ? "5-hour" : "weekly"} quota accounts
          reported yet.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-b border-border/70 pb-4 sm:grid-cols-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">Pool remaining</span>
              <span className="text-2xl font-semibold text-foreground tabular-nums">
                {Math.round(series.currentRemainingPct ?? 0)}%
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {series.equivalentAccounts.toFixed(1)} of {series.accountCount}{" "}
                {series.accountCount === 1 ? "account" : "accounts"}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">Drain rate</span>
              {waitingForHistory ? (
                <>
                  <span className="flex h-8 items-center">
                    <Skeleton className="h-6 w-20" />
                  </span>
                  <span className="flex h-4 items-center">
                    <Skeleton className="h-3 w-28" />
                  </span>
                </>
              ) : (
                <>
                  <span className="text-2xl font-semibold text-foreground tabular-nums">
                    {series.drainRatePctPerHour >= 0.05
                      ? `${series.drainRatePctPerHour.toFixed(1)}%/h`
                      : "Idle"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {hasHistory ? "Measured from history" : "Awaiting history"}
                  </span>
                </>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">First empty</span>
              {waitingForHistory ? (
                <>
                  <span className="flex h-8 items-center">
                    <Skeleton className="h-6 w-16" />
                  </span>
                  <span className="flex h-4 items-center">
                    <Skeleton className="h-3 w-24" />
                  </span>
                </>
              ) : (
                <>
                  <span
                    className={cn(
                      "text-2xl font-semibold tabular-nums",
                      series.firstDepletionAtMs !== null ? "text-destructive" : "text-foreground",
                    )}
                  >
                    {series.firstDepletionAtMs === null
                      ? "None"
                      : series.firstDepletionAtMs <= nowMs
                        ? "Now"
                        : formatRelativeDuration(series.firstDepletionAtMs - nowMs)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {series.firstDepletionAtMs !== null
                      ? "At current drain rate"
                      : `Within ${activeHorizon.label}`}
                  </span>
                </>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">Next refill</span>
              {waitingForHistory ? (
                <>
                  <span className="flex h-8 items-center">
                    <Skeleton className="h-6 w-16" />
                  </span>
                  <span className="flex h-4 items-center">
                    <Skeleton className="h-3 w-24" />
                  </span>
                </>
              ) : (
                <>
                  <span className="text-2xl font-semibold text-foreground tabular-nums">
                    {series.nextRefill ? `+${Math.round(series.nextRefill.gainPct)}%` : "Full"}
                  </span>
                  <span className="truncate text-xs text-muted-foreground tabular-nums">
                    {series.nextRefill
                      ? `In ${formatRelativeDuration(series.nextRefill.atMs - nowMs)}`
                      : "No pending reset"}
                  </span>
                </>
              )}
            </div>
          </div>

          {waitingForHistory ? (
            <div
              role="status"
              aria-label={`Loading ${providerMeta.label} quota forecast`}
              className="flex min-w-0 flex-col gap-2"
            >
              <Skeleton shape="card" className="h-56 w-full sm:h-[264px]" />
              <div className="flex items-center gap-4 ps-10">
                <Skeleton className="h-4 w-16" />
                <Skeleton className="h-4 w-16" />
              </div>
            </div>
          ) : (
            <QuotaForecastChart
              series={series}
              color={providerMeta.color}
              providerLabel={providerMeta.label}
            />
          )}

          {historyState.error ? (
            <p className="text-xs text-warning-foreground">{historyState.error}</p>
          ) : sourceErrors.length > 0 ? (
            <p className="text-xs text-warning-foreground">{sourceErrors.join(" · ")}</p>
          ) : !hasHistory && !waitingForHistory ? (
            <p className="text-xs text-muted-foreground">
              {hasPoolSources
                ? "No recorded history snapshots in this window yet. Showing live projection."
                : "Add a quota pool source in Settings to record history for drain rate calculations."}
            </p>
          ) : null}

          <section aria-label="Account breakdown" className="min-w-0">
            <div className="border-b border-border/70 pb-2 text-xs font-medium text-muted-foreground">
              Accounts in this pool
            </div>
            <div className="divide-y divide-border/70">
              {series.accounts.map((acct) => {
                const remPct = Math.round((1 - acct.usedFraction) * 100);
                const resetLabel =
                  acct.resetsAtMs !== null && acct.resetsAtMs > nowMs
                    ? `Resets in ${formatRelativeDuration(acct.resetsAtMs - nowMs)}`
                    : remPct >= 100
                      ? "Full"
                      : "Reset time unknown";
                return (
                  <div
                    key={acct.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2.5 text-xs sm:grid-cols-[minmax(0,14rem)_minmax(6rem,1fr)_9rem]"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-foreground">
                        {acct.label}
                      </div>
                      {showPlans && acct.plan ? (
                        <div className="truncate text-muted-foreground">{acct.plan}</div>
                      ) : null}
                    </div>
                    <div className="order-last col-span-full flex items-center gap-2.5 sm:order-none sm:col-span-1">
                      <span
                        className={cn(
                          "w-12 shrink-0 font-medium tabular-nums",
                          remPct === 0
                            ? "text-destructive"
                            : remPct <= 10
                              ? "text-warning-foreground"
                              : "text-foreground",
                        )}
                      >
                        {remPct}%
                      </span>
                      <div className="relative h-1.5 min-w-0 flex-1 rounded-sm bg-foreground/15">
                        <div
                          className="absolute inset-y-0 start-0 rounded-sm"
                          style={{
                            width: `${remPct}%`,
                            backgroundColor:
                              remPct <= 10 ? "var(--warning-foreground)" : providerMeta.color,
                          }}
                        />
                      </div>
                    </div>
                    <div className="text-end text-muted-foreground tabular-nums">{resetLabel}</div>
                  </div>
                );
              })}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
