import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";
import { formatRelativeDuration, type ForecastSeriesResult } from "./quotaForecastMath";

export function QuotaForecastPoolView({
  series,
  providerLabel,
  providerColor,
  windowKind,
  horizonLabel,
  nowMs,
  hasPoolSources,
  waitingForHistory,
  historyError,
  sourceErrors,
}: {
  readonly series: ForecastSeriesResult;
  readonly providerLabel: string;
  readonly providerColor: string;
  readonly windowKind: "fiveHour" | "sevenDay";
  readonly horizonLabel: string;
  readonly nowMs: number;
  readonly hasPoolSources: boolean;
  readonly waitingForHistory: boolean;
  readonly historyError: string | null;
  readonly sourceErrors: ReadonlyArray<string>;
}) {
  if (series.accountCount === 0) {
    return (
      <p className="py-8 text-sm text-muted-foreground">
        No {providerLabel} {windowKind === "fiveHour" ? "5-hour" : "weekly"} quota accounts reported
        yet.
      </p>
    );
  }

  const showPlans = series.accounts.some((acct) => acct.plan !== series.accounts[0]?.plan);
  const hasHistory = series.historyPoints.length > 0;

  return (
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
                  : `Within ${horizonLabel}`}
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
          aria-label={`Loading ${providerLabel} quota forecast`}
          className="flex min-w-0 flex-col gap-2"
        >
          <Skeleton shape="card" className="h-56 w-full sm:h-[264px]" />
          <div className="flex items-center gap-4 ps-10">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
          </div>
        </div>
      ) : (
        <QuotaForecastChart series={series} color={providerColor} providerLabel={providerLabel} />
      )}

      {historyError ? (
        <p className="text-xs text-warning-foreground">{historyError}</p>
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
                  <div className="truncate text-sm font-medium text-foreground">{acct.label}</div>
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
                        backgroundColor: remPct <= 10 ? "var(--warning-foreground)" : providerColor,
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
  );
}
