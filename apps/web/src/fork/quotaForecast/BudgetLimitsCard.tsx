import type { QuotaForecastBudgetEntry } from "@t3tools/client-runtime/fork/quota-forecast-queries";
import {
  buildBudgetLimitsPanelView,
  type ForecastTone,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import { ChevronDownIcon, CloudIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";

const BUDGET_COLOR = "light-dark(#2a8560,#5fd3a4)";

const TONE_CLASS: Record<ForecastTone, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning-foreground",
  danger: "text-destructive-foreground",
};

export function BudgetLimitsCardSkeleton() {
  return (
    <section
      role="status"
      aria-label="Loading monthly cloud budget"
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-border/70 bg-card/30 p-5"
    >
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-24" />
        <div className="flex items-baseline gap-4">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-4 w-32" />
        </div>
      </div>
      <Skeleton shape="card" className="h-[180px] w-full sm:h-[208px]" />
    </section>
  );
}

export function BudgetLimitsCard({
  entry,
  label,
  nowMs,
}: {
  readonly entry: QuotaForecastBudgetEntry;
  readonly label: string;
  readonly nowMs: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const panel = buildBudgetLimitsPanelView({ entry, label, nowMs });
  const { view, takeaway, nextReset } = panel;
  if (!view) return null;

  const burnStat = view.stats[1];

  return (
    <section
      data-usage-limit-budget={entry.budget.id}
      className="flex min-w-0 flex-col gap-4 rounded-xl border border-border/70 bg-card/30 p-5"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CloudIcon aria-hidden="true" className="size-4 shrink-0 text-foreground/80" />
            <h2 className="truncate text-sm font-medium text-foreground">{panel.label}</h2>
            {panel.periodLabel ? (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                · {panel.periodLabel}
              </span>
            ) : null}
          </div>

          <Button
            size="xs"
            variant="ghost"
            className="shrink-0"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "Hide details" : "Details"}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
            />
          </Button>
        </div>

        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <div className="flex items-baseline gap-1.5">
            <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
              {panel.headlineValue}
            </span>
            <span className="text-sm text-muted-foreground">left</span>
            {panel.usableNote ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                ({panel.usableNote})
              </span>
            ) : null}
          </div>

          {takeaway.text ? (
            <span className={cn("text-sm font-medium tabular-nums", TONE_CLASS[takeaway.tone])}>
              {takeaway.text}
            </span>
          ) : null}

          {nextReset ? (
            <span className="text-xs text-muted-foreground tabular-nums">↻ {nextReset.text}</span>
          ) : null}
        </div>
      </div>

      {view.warning ? <p className="text-xs font-medium text-destructive">{view.warning}</p> : null}

      {expanded ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-y border-border/50 py-2 text-xs text-muted-foreground tabular-nums">
          <span>{panel.headlineDetail}</span>
          {burnStat ? (
            <span>
              {burnStat.value === "Idle" ? "Idle" : `Using ${burnStat.value} (${burnStat.detail})`}
            </span>
          ) : null}
        </div>
      ) : null}

      <QuotaForecastChart view={view} color={BUDGET_COLOR} compact />

      {view.note ? (
        <p className={cn("text-xs", TONE_CLASS[view.note.tone])}>{view.note.text}</p>
      ) : null}

      {view.accounts.length > 0 ? (
        <div
          className={cn(
            "grid grid-cols-1 gap-3",
            !expanded && view.accounts.length > 1 && "md:grid-cols-2",
          )}
        >
          {view.accounts.map((account) => (
            <div
              key={account.id}
              className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/55 bg-background/40 px-3.5 py-2.5 text-xs"
            >
              <div className="flex min-h-5 items-center gap-2">
                <span className="truncate font-medium text-foreground">{account.label}</span>
                {account.active ? (
                  <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 text-3xs font-medium text-foreground">
                    Active
                  </span>
                ) : null}
                <span
                  className={cn(
                    "ms-auto shrink-0 font-semibold tabular-nums",
                    TONE_CLASS[account.tone],
                  )}
                >
                  {account.remaining}
                </span>
              </div>
              <div className="relative h-2 min-w-0 rounded-full bg-muted">
                <div
                  className="absolute inset-y-0 start-0 rounded-full"
                  style={{
                    width: `${account.remainingPct}%`,
                    backgroundColor:
                      account.tone === "warning" ? "var(--warning-foreground)" : BUDGET_COLOR,
                  }}
                />
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-muted-foreground tabular-nums">
                {expanded && account.detail ? <span>{account.detail}</span> : null}
                <span className={cn(!expanded && "ms-auto")}>{account.status}</span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
