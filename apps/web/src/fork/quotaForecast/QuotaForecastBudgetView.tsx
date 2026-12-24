import type { QuotaForecastBudgetSnapshot } from "@t3tools/contracts/fork/quotaForecast";

import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";
import { buildBudgetForecastSeries, formatBudgetAmount } from "./quotaBudgetMath";
import { formatRelativeDuration } from "./quotaForecastMath";

const BUDGET_COLOR = "light-dark(#2a8560,#5fd3a4)";

export function QuotaForecastBudgetSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading monthly budget forecast"
      className="flex min-w-0 flex-col gap-4"
    >
      <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-b border-border/70 pb-4 sm:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="flex min-w-0 flex-col gap-1">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-7 w-16" />
            <Skeleton className="h-3 w-24" />
          </div>
        ))}
      </div>
      <Skeleton shape="card" className="h-56 w-full sm:h-[264px]" />
    </div>
  );
}

function formatResetDateShort(tsMs: number): string {
  return new Date(tsMs).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function QuotaForecastBudgetView({
  budget,
  nowMs,
}: {
  readonly budget: QuotaForecastBudgetSnapshot;
  readonly nowMs: number;
}) {
  const result = buildBudgetForecastSeries(budget, nowMs);
  const { series } = result;
  const resetDateShort = formatResetDateShort(result.resetAtMs);

  if (result.accounts.length === 0) {
    return (
      <div className="flex min-w-0 flex-col gap-3 py-8">
        <p className="text-sm text-muted-foreground">
          No {budget.label} monthly budget accounts reported yet.
        </p>
        {budget.error ? <p className="text-xs text-warning-foreground">{budget.error}</p> : null}
      </div>
    );
  }

  return (
    <>
      {budget.billingEnabled === false ? (
        <p className="text-xs font-medium text-destructive">
          Billing is currently disabled on this project.
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-b border-border/70 pb-4 sm:grid-cols-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">Budget remaining</span>
          <span className="text-2xl font-semibold text-foreground tabular-nums">
            {Math.round(result.currentRemainingPct)}%
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatBudgetAmount(result.remainingUsd, result.currency)} of{" "}
            {formatBudgetAmount(result.totalCap, result.currency)} cap
          </span>
        </div>

        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">Burn rate</span>
          <span className="text-2xl font-semibold text-foreground tabular-nums">
            {result.burnRateUsdPerDay >= 0.05
              ? `${formatBudgetAmount(result.burnRateUsdPerDay, result.currency)}/d`
              : "Idle"}
          </span>
          <span className="text-xs text-muted-foreground">{result.burnRateWindowLabel}</span>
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
                : formatResetDateShort(series.firstDepletionAtMs)}
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {series.firstDepletionAtMs === null
              ? `Before ${resetDateShort} reset`
              : series.firstDepletionAtMs <= nowMs
                ? "At current burn rate"
                : `In ${formatRelativeDuration(series.firstDepletionAtMs - nowMs)}`}
          </span>
        </div>

        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">Monthly reset</span>
          <span className="text-2xl font-semibold text-foreground tabular-nums">
            {result.resetGainUsd > 0.05
              ? `+${formatBudgetAmount(result.resetGainUsd, result.currency)}`
              : "Full"}
          </span>
          <span className="truncate text-xs text-muted-foreground tabular-nums">
            {result.resetAtMs > nowMs
              ? `In ${formatRelativeDuration(result.resetAtMs - nowMs)}`
              : "Resetting"}
          </span>
        </div>
      </div>

      <QuotaForecastChart
        series={series}
        color={BUDGET_COLOR}
        providerLabel={budget.label}
        formatHoverValue={(pct) =>
          `${Math.round(pct)}% left · ${formatBudgetAmount((pct / 100) * result.totalCap, result.currency)}`
        }
      />

      {budget.error ? <p className="text-xs text-warning-foreground">{budget.error}</p> : null}

      <section aria-label="Billing account breakdown" className="min-w-0">
        <div className="border-b border-border/70 pb-2 text-xs font-medium text-muted-foreground">
          Billing accounts
        </div>
        <div className="divide-y divide-border/70">
          {result.accounts.map((acct) => {
            const remPct = Math.round(acct.remainingPct);
            const detailParts = [
              `${formatBudgetAmount(acct.spent, result.currency)} / ${formatBudgetAmount(acct.cap, result.currency)} cap`,
              ...(acct.rotateAt !== undefined
                ? [`rotate ${formatBudgetAmount(acct.rotateAt, result.currency)}`]
                : []),
              ...(acct.credit !== undefined
                ? [`${formatBudgetAmount(acct.credit, result.currency)} credit`]
                : []),
            ];
            return (
              <div
                key={acct.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2.5 text-xs sm:grid-cols-[minmax(0,16rem)_minmax(6rem,1fr)_8rem]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-foreground">
                      {acct.label}
                    </span>
                    {acct.active ? (
                      <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 text-3xs font-medium text-foreground">
                        Active
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-muted-foreground tabular-nums">
                    {detailParts.join(" · ")}
                  </div>
                </div>
                <div className="order-last col-span-full flex items-center gap-2.5 sm:order-none sm:col-span-1">
                  <span
                    className={cn(
                      "w-12 shrink-0 font-medium tabular-nums",
                      remPct === 0
                        ? "text-destructive"
                        : acct.atOrPastRotate || remPct <= 10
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
                          remPct === 0
                            ? "var(--destructive)"
                            : acct.atOrPastRotate || remPct <= 10
                              ? "var(--warning-foreground)"
                              : BUDGET_COLOR,
                      }}
                    />
                  </div>
                </div>
                <div className="text-end text-muted-foreground tabular-nums">
                  {formatBudgetAmount(acct.remaining, result.currency)} left
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
