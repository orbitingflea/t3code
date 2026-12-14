import { useAtomValue } from "@effect/atom-react";
import type { QuotaForecastProvider } from "@t3tools/contracts";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { useEffect, useEffectEvent, useState } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { InlineButton } from "../../components/ui/button";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { QuotaForecastChart } from "./QuotaForecastChart";
import {
  buildForecastSeries,
  discoverAntigravityFamilies,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  FORECAST_PROVIDERS,
  formatRelativeDuration,
  HORIZON_OPTIONS,
  mergeHistoryPoints,
  SEVEN_DAY_DURATION_MS,
  type ForecastWindowKind,
} from "./quotaForecastMath";
import { useQuotaForecastHistory } from "./quotaForecastState";

export interface QuotaForecastTabHandle {
  readonly active: boolean;
  readonly openedAt: number;
  readonly refreshNonce: number;
  readonly open: () => void;
  readonly close: () => void;
  readonly refresh: () => void;
}

export function useQuotaForecastTab(): QuotaForecastTabHandle {
  const [active, setActive] = useState(false);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [refreshNonce, setRefreshNonce] = useState(0);

  return {
    active,
    openedAt,
    refreshNonce,
    open: () => {
      setOpenedAt(Date.now());
      setActive(true);
    },
    close: () => {
      setActive(false);
      setRefreshNonce(0);
    },
    refresh: () => {
      if (!active) return;
      setOpenedAt(Date.now());
      setRefreshNonce((count) => count + 1);
    },
  };
}

export function QuotaForecastNavButton({ tab }: { readonly tab: QuotaForecastTabHandle }) {
  return (
    <InlineButton
      tone={tab.active ? "picker" : "muted"}
      aria-current={tab.active ? "page" : undefined}
      title="Forecast"
      onClick={tab.open}
      touchTarget="padded"
    >
      <span className={cn(tab.active && "underline underline-offset-4")}>Forecast</span>
    </InlineButton>
  );
}

export function QuotaForecastTab({
  now: refreshedAt,
  tab,
}: {
  readonly now: number;
  readonly tab: QuotaForecastTabHandle;
}) {
  const nowMs = Math.max(refreshedAt, tab.openedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);

  const [selectedProvider, setSelectedProvider] = useState<QuotaForecastProvider | null>(null);
  const [windowKind, setWindowKind] = useState<ForecastWindowKind>("fiveHour");
  const [horizonId, setHorizonId] = useState<"6h" | "24h" | "1d" | "3d" | "7d">("6h");
  const [selectedFamily, setSelectedFamily] = useState<string | null>(null);

  const allLimitAccounts = collectLimitAccounts(presentations);
  const firstAvailableProvider =
    FORECAST_PROVIDERS.find((item) =>
      allLimitAccounts.some((acct) => acct.driver === item.driver && !acct.limits.unavailable),
    )?.id ?? "claude";
  const provider = selectedProvider ?? firstAvailableProvider;
  const providerMeta =
    FORECAST_PROVIDERS.find((item) => item.id === provider) ?? FORECAST_PROVIDERS[0]!;

  const windowHorizons = HORIZON_OPTIONS[windowKind];
  const activeHorizon = windowHorizons.find((item) => item.id === horizonId) ?? windowHorizons[0]!;

  // Pick the first connected environment that has a pool source, else the first connected environment.
  let queryEnvId = null;
  for (const [envId, presentation] of presentations) {
    if (presentation.serverConfig === null) continue;
    if (queryEnvId === null) queryEnvId = envId;
    if (presentation.serverConfig.usageLimitSources?.some((s) => s.kind === "pool")) {
      queryEnvId = envId;
      break;
    }
  }

  // Round query window to whole minutes so the RPC query key stays stable between renders.
  const roundedNowSec = Math.floor(nowMs / 60_000) * 60;
  const lookbackSec = Math.round(activeHorizon.lookbackMs / 1000);
  const historyState = useQuotaForecastHistory(queryEnvId, {
    since: roundedNowSec - lookbackSec,
    until: roundedNowSec + 60,
    provider,
    stepSeconds: activeHorizon.stepSeconds,
    limit: 2_000,
  });

  const triggerRefresh = useEffectEvent(() => {
    historyState.refetch();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches quota history when the parent Usage header Refresh button is clicked
  useEffect(() => {
    if (tab.refreshNonce > 0) triggerRefresh();
  }, [tab.refreshNonce]);

  const historySources = historyState.data?.sources ?? [];
  const agyFamilies =
    provider === "agy" ? discoverAntigravityFamilies(presentations, historySources) : [];
  const activeFamily =
    provider === "agy"
      ? (agyFamilies.find((f) => f.key === selectedFamily)?.key ?? agyFamilies[0]?.key)
      : undefined;

  const liveAccounts = extractLiveForecastAccounts(
    presentations,
    provider,
    windowKind,
    activeFamily,
    nowMs,
  );
  const mergedHistory = mergeHistoryPoints(historySources);
  const series = buildForecastSeries({
    nowMs,
    lookbackMs: activeHorizon.lookbackMs,
    horizonMs: activeHorizon.horizonMs,
    windowDurationMs: windowKind === "fiveHour" ? FIVE_HOUR_DURATION_MS : SEVEN_DAY_DURATION_MS,
    liveAccounts,
    historyPoints: mergedHistory,
    provider,
    windowKind,
    family: activeFamily,
  });

  const sourceErrors = historySources
    .filter((source) => source.error)
    .map((source) => `${source.label}: ${source.error}`);
  const showPlans = series.accounts.some((acct) => acct.plan !== series.accounts[0]?.plan);
  const hasHistory = series.historyPoints.length > 0;
  const hasPoolSources = [...presentations.values()].some((p) =>
    p.serverConfig?.usageLimitSources?.some((s) => s.kind === "pool"),
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToggleGroup
          aria-label="Provider"
          variant="segmented"
          value={[provider]}
          onValueChange={(next) => {
            const val = next[0] as QuotaForecastProvider | undefined;
            if (val) setSelectedProvider(val);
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

        <ToggleGroup
          aria-label="Quota window"
          variant="segmented"
          value={[windowKind]}
          onValueChange={(next) => {
            const val = next[0] as ForecastWindowKind | undefined;
            if (!val) return;
            setWindowKind(val);
            setHorizonId(HORIZON_OPTIONS[val][0]!.id);
          }}
        >
          <Toggle value="fiveHour">5-hour</Toggle>
          <Toggle value="sevenDay">7-day</Toggle>
        </ToggleGroup>

        {provider === "agy" && agyFamilies.length > 1 && activeFamily ? (
          <ToggleGroup
            aria-label="Model family"
            variant="segmented"
            value={[activeFamily]}
            onValueChange={(next) => {
              const val = next[0];
              if (val) setSelectedFamily(val);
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
            value={[activeHorizon.id]}
            onValueChange={(next) => {
              const val = next[0] as "6h" | "24h" | "1d" | "3d" | "7d" | undefined;
              if (val) setHorizonId(val);
            }}
          >
            {windowHorizons.map((opt) => (
              <Toggle key={opt.id} value={opt.id}>
                {opt.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
      </div>

      {series.accountCount === 0 ? (
        <p className="py-8 text-sm text-muted-foreground">
          No {providerMeta.label} {windowKind === "fiveHour" ? "5-hour" : "7-day"} quota accounts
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
              <span className="text-2xl font-semibold text-foreground tabular-nums">
                {series.drainRatePctPerHour >= 0.05
                  ? `${series.drainRatePctPerHour.toFixed(1)}%/h`
                  : "Idle"}
              </span>
              <span className="text-xs text-muted-foreground">
                {hasHistory ? "Measured from history" : "Awaiting history"}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">First empty</span>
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
            </div>

            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">Next refill</span>
              <span className="text-2xl font-semibold text-foreground tabular-nums">
                {series.nextRefill ? `+${Math.round(series.nextRefill.gainPct)}%` : "Full"}
              </span>
              <span className="truncate text-xs text-muted-foreground tabular-nums">
                {series.nextRefill
                  ? `In ${formatRelativeDuration(series.nextRefill.atMs - nowMs)}`
                  : "No pending reset"}
              </span>
            </div>
          </div>

          <QuotaForecastChart
            series={series}
            color={providerMeta.color}
            providerLabel={providerMeta.label}
          />

          {historyState.error ? (
            <p className="text-xs text-warning-foreground">{historyState.error}</p>
          ) : sourceErrors.length > 0 ? (
            <p className="text-xs text-warning-foreground">{sourceErrors.join(" · ")}</p>
          ) : !hasHistory && !historyState.loading ? (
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
