import type {
  ForecastTone,
  QuotaForecastView as ForecastView,
} from "@t3tools/client-runtime/fork/quota-forecast-view";

import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";

const STAT_GRID = "grid grid-cols-2 gap-x-6 gap-y-3 border-b border-border/70 pb-4 sm:grid-cols-4";

const TONE_CLASS: Record<ForecastTone, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning-foreground",
  danger: "text-destructive",
};

export function QuotaForecastBudgetSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading monthly budget forecast"
      className="flex min-w-0 flex-col gap-4"
    >
      <div className={STAT_GRID}>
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

export function QuotaForecastView({
  view,
  color,
  waitingForHistory,
}: {
  readonly view: ForecastView;
  readonly color: string;
  readonly waitingForHistory: boolean;
}) {
  return (
    <>
      {view.warning ? <p className="text-xs font-medium text-destructive">{view.warning}</p> : null}

      <div className={STAT_GRID}>
        {view.stats.map((stat) => (
          <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
            <span className="text-xs text-muted-foreground">{stat.label}</span>
            {waitingForHistory && stat.needsHistory ? (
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
                <span className={cn("text-2xl font-semibold tabular-nums", TONE_CLASS[stat.tone])}>
                  {stat.value}
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">{stat.detail}</span>
              </>
            )}
          </div>
        ))}
      </div>

      {waitingForHistory ? (
        <div
          role="status"
          aria-label={`Loading ${view.label} quota forecast`}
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
          series={view.series}
          color={color}
          providerLabel={view.label}
          formatHoverValue={view.formatRemaining}
        />
      )}

      {view.note && !(waitingForHistory && view.note.tone === "muted") ? (
        <p className={cn("text-xs", TONE_CLASS[view.note.tone])}>{view.note.text}</p>
      ) : null}

      <section aria-label="Account breakdown" className="min-w-0">
        <div className="border-b border-border/70 pb-2 text-xs font-medium text-muted-foreground">
          {view.accountsTitle}
        </div>
        <div className="divide-y divide-border/70">
          {view.accounts.map((account) => (
            <div
              key={account.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2.5 text-xs sm:grid-cols-[minmax(0,16rem)_minmax(6rem,1fr)_9rem]"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-foreground">
                    {account.label}
                  </span>
                  {account.active ? (
                    <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 text-3xs font-medium text-foreground">
                      Active
                    </span>
                  ) : null}
                </div>
                {account.detail ? (
                  <div className="truncate text-muted-foreground tabular-nums">
                    {account.detail}
                  </div>
                ) : null}
              </div>
              <div className="order-last col-span-full flex items-center gap-2.5 sm:order-none sm:col-span-1">
                <span
                  className={cn("w-12 shrink-0 font-medium tabular-nums", TONE_CLASS[account.tone])}
                >
                  {account.remainingPct}%
                </span>
                <div className="relative h-1.5 min-w-0 flex-1 rounded-sm bg-foreground/15">
                  <div
                    className="absolute inset-y-0 start-0 rounded-sm"
                    style={{
                      width: `${account.remainingPct}%`,
                      backgroundColor:
                        account.tone === "warning" ? "var(--warning-foreground)" : color,
                    }}
                  />
                </div>
              </div>
              <div className="text-end text-muted-foreground tabular-nums">{account.status}</div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
