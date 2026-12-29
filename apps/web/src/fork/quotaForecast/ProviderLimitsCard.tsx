import {
  buildProviderLimitsPanelView,
  partitionProviderLimitWindows,
  type ForecastTone,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastHistoryResult,
  QuotaForecastProvider,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import {
  usageLimitDisplayPercent,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatDuration, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { PaceIcon, barColor } from "../../components/usage/UsageLimits";
import {
  ExternalUsageInfo,
  PoolBar,
  type ExternalUsageLink,
} from "../../components/usage/UsageLimitsPooled";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";
import { useQuotaForecastHistory } from "./quotaForecastState";

const PROVIDER_COLORS: Record<QuotaForecastProvider, string> = {
  claude: "light-dark(#c45a37,#fa9079)",
  codex: "light-dark(#3976bf,#8bbafa)",
  agy: "#8c7bd1",
};

const TONE_CLASS: Record<ForecastTone, string> = {
  default: "text-foreground",
  muted: "text-muted-foreground",
  warning: "text-warning-foreground",
  danger: "text-destructive-foreground",
};

function CompactWindowBar({
  window,
  color,
  now,
}: {
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const nextRefill = window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const singleWindow = window.columns.length === 1 ? window.members[0]?.window : undefined;
  const singleReset = singleWindow ? formatResetsIn(singleWindow, now, m) : null;
  const displayed = usageLimitDisplayPercent(window.remainingPercent, showUsed);

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border/55 bg-background/40 px-3.5 py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
        <span className="font-medium text-foreground">{window.label}</span>
        <span className="font-semibold text-foreground tabular-nums">
          {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining: displayed }}% left`}
        </span>
        {window.pace ? <PaceIcon pace={window.pace} /> : null}
        <span className="ms-auto text-muted-foreground tabular-nums">
          {nextRefill && window.columns.length > 1
            ? `↻ +${nextRefill.restoresPercent}% in ${formatDuration(nextRefill.at - now, m)}`
            : (singleReset ?? "")}
        </span>
      </div>
      <PoolBar pool={window} color={color} now={now} />
    </div>
  );
}

export function ProviderLimitsCard({
  presentations,
  providerId,
  pool,
  poolEnvId,
  defaultHistory,
  defaultHistoryError,
  globalResets,
  links,
  nowMs,
  highlighted,
}: {
  readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;
  readonly providerId: QuotaForecastProvider;
  readonly pool: LimitPool | undefined;
  readonly poolEnvId: EnvironmentId | null;
  readonly defaultHistory: GetQuotaForecastHistoryResult | null;
  readonly defaultHistoryError: string | null;
  readonly globalResets: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly nowMs: number;
  readonly links: ReadonlyArray<ExternalUsageLink>;
  readonly highlighted: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const preferences = useQuotaForecastPreferences();

  const preliminary = buildProviderLimitsPanelView({
    presentations,
    providerId,
    expanded,
    preferences,
    history: defaultHistory,
    historyError: defaultHistoryError,
    globalResets,
    nowMs,
  });

  const needsCustomHistory =
    expanded &&
    (preliminary.historyInput.lookbackSeconds !== 2 * 24 * 3_600 ||
      preliminary.historyInput.stepSeconds !== 1_800);
  const customHistory = useQuotaForecastHistory(
    needsCustomHistory ? poolEnvId : null,
    preliminary.historyInput,
  );
  const panel = needsCustomHistory
    ? buildProviderLimitsPanelView({
        presentations,
        providerId,
        expanded,
        preferences,
        history: customHistory.data,
        historyError: customHistory.error,
        globalResets,
        nowMs,
      })
    : preliminary;

  const { view, waitingForHistory, takeaway, hiddenFamilyAlert, nextReset, families, family } =
    panel;
  if (!view && !pool) return null;

  const color = PROVIDER_COLORS[providerId];
  const barTint = pool ? barColor(pool.driver) : color;
  const partitioned = pool
    ? partitionProviderLimitWindows(pool, expanded ? family : undefined)
    : { primary: [], secondary: [] };
  const drainStat = view?.stats[1];
  const activeFamilyLabel =
    providerId === "agy" && family ? families.find((item) => item.key === family)?.label : null;
  const shortWindowLabel = providerId === "agy" ? "5-hour" : "Session";

  return (
    <section
      data-usage-limit-provider={providerId}
      className={cn(
        "flex min-w-0 flex-col gap-4 rounded-xl border border-border/70 bg-card/30 p-5 transition-shadow",
        highlighted && "ring-2 ring-ring ring-offset-2 ring-offset-background",
      )}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ProviderInstanceIcon
              driverKind={panel.provider.driver}
              displayName={panel.provider.label}
              indicatorBackground="var(--background)"
              className="size-5 shrink-0"
              iconClassName="size-4 text-foreground/80"
            />
            <h2 className="truncate text-sm font-medium text-foreground">{panel.provider.label}</h2>
            {activeFamilyLabel ? (
              <span className="truncate text-xs text-muted-foreground">· {activeFamilyLabel}</span>
            ) : null}
            {links.map((link) => (
              <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
            ))}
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

        {view ? (
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <div className="flex items-baseline gap-1.5">
              <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
                {panel.headlineValue}
              </span>
              <span className="text-sm text-muted-foreground">left</span>
            </div>

            {waitingForHistory && takeaway.needsHistory ? (
              <Skeleton className="h-4 w-28" />
            ) : takeaway.text ? (
              <span className={cn("text-sm font-medium tabular-nums", TONE_CLASS[takeaway.tone])}>
                {takeaway.text}
              </span>
            ) : null}

            {nextReset ? (
              waitingForHistory && nextReset.needsHistory ? (
                <Skeleton className="h-3.5 w-24" />
              ) : (
                <span className="text-xs text-muted-foreground tabular-nums">
                  ↻ {nextReset.text}
                </span>
              )
            ) : null}

            {hiddenFamilyAlert ? (
              <span className="text-xs font-medium text-warning-foreground tabular-nums">
                · {hiddenFamilyAlert}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {expanded && view ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-border/50 py-2.5">
          <ToggleGroup
            aria-label={`${panel.provider.label} reset period`}
            variant="segmented"
            value={[panel.horizon.windowKind]}
            onValueChange={(next) => {
              const kind = next[0];
              if (kind && kind !== panel.horizon.windowKind) {
                updateQuotaForecastPreferences({
                  providerHorizons: {
                    ...preferences.providerHorizons,
                    [providerId]: panel.otherWindowHorizon,
                  },
                });
              }
            }}
          >
            <Toggle value="sevenDay">Weekly</Toggle>
            <Toggle value="fiveHour">{shortWindowLabel}</Toggle>
          </ToggleGroup>

          <ToggleGroup
            aria-label={`${panel.provider.label} forecast horizon`}
            variant="segmented"
            value={[panel.horizon.label]}
            onValueChange={(next) => {
              const selected = panel.horizons.find((item) => item.label === next[0]);
              if (selected) {
                updateQuotaForecastPreferences({
                  providerHorizons: {
                    ...preferences.providerHorizons,
                    [providerId]: selected.label,
                  },
                });
              }
            }}
          >
            {panel.horizons.map((item) => (
              <Toggle key={item.label} value={item.label}>
                {item.label}
              </Toggle>
            ))}
          </ToggleGroup>

          {families.length > 1 && family ? (
            <ToggleGroup
              aria-label={`${panel.provider.label} model family`}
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

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums sm:ms-auto">
            {view.accounts.length > 0 ? (
              <span>
                {view.accounts.length} {view.accounts.length === 1 ? "account" : "accounts"}
              </span>
            ) : null}
            {!waitingForHistory && drainStat ? (
              <span>{drainStat.value === "Idle" ? "Idle" : `Using ${drainStat.value}`}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {view ? (
        waitingForHistory ? (
          <div
            role="status"
            aria-label={`Loading ${panel.provider.label} quota forecast`}
            className="flex min-w-0 flex-col gap-2"
          >
            <Skeleton shape="card" className="h-[180px] w-full sm:h-[208px]" />
            <div className="flex items-center gap-4 ps-10">
              <Skeleton className="h-3.5 w-16" />
              <Skeleton className="h-3.5 w-16" />
            </div>
          </div>
        ) : (
          <QuotaForecastChart view={view} color={color} compact />
        )
      ) : null}

      {view?.note && !(waitingForHistory && view.note.tone === "muted") ? (
        <p className={cn("text-xs", TONE_CLASS[view.note.tone])}>{view.note.text}</p>
      ) : null}

      {partitioned.primary.length > 0 ? (
        <div
          className={cn(
            "grid grid-cols-1 gap-3",
            partitioned.primary.length > 1 && "md:grid-cols-2",
          )}
        >
          {partitioned.primary.map((window) => (
            <CompactWindowBar
              key={`${window.kind}:${window.id}`}
              window={window}
              color={barTint}
              now={nowMs}
            />
          ))}
        </div>
      ) : null}

      {expanded && partitioned.secondary.length > 0 ? (
        <div className="flex flex-col gap-2.5 border-t border-border/50 pt-3.5">
          <h3 className="text-xs font-medium text-muted-foreground">Additional limits</h3>
          <div
            className={cn(
              "grid grid-cols-1 gap-3",
              partitioned.secondary.length > 1 && "md:grid-cols-2",
            )}
          >
            {partitioned.secondary.map((window) => (
              <CompactWindowBar
                key={`${window.kind}:${window.id}`}
                window={window}
                color={barTint}
                now={nowMs}
              />
            ))}
          </div>
        </div>
      ) : null}

      {expanded && view && view.accounts.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border/50 pt-3.5">
          <h3 className="pb-1 text-xs font-medium text-muted-foreground">{view.accountsTitle}</h3>
          <div className="divide-y divide-border/50">
            {view.accounts.map((account) => (
              <div
                key={account.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2 text-xs sm:grid-cols-[minmax(0,15rem)_minmax(6rem,1fr)_9rem]"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground">{account.label}</div>
                  {account.detail ? (
                    <div className="text-muted-foreground tabular-nums">{account.detail}</div>
                  ) : null}
                </div>
                <div className="order-last col-span-full flex items-center gap-2.5 sm:order-none sm:col-span-1">
                  <span
                    className={cn(
                      "min-w-10 shrink-0 font-medium tabular-nums",
                      TONE_CLASS[account.tone],
                    )}
                  >
                    {account.remaining}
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
        </div>
      ) : null}
    </section>
  );
}
