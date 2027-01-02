import {
  buildBudgetLimitsPanelView,
  buildProviderLimitsPanelView,
  connectedServerEnvironments,
  FORECAST_PROVIDERS,
  partitionProviderLimitWindows,
  selectProviderLimitsQuery,
  type BudgetLimitsPanelView,
  type ForecastTone,
  type QuotaForecastPreferences,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  QuotaForecastProvider,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import {
  collectLimitAccounts,
  type LimitPool,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { ArrowRightLeftIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  ExternalUsageInfo,
  type ExternalUsageLink,
  PoolBar,
  PoolWindowCard,
  UsageLimitsPooled,
} from "../../components/usage/UsageLimitsPooled";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { QuotaForecastChart } from "./QuotaForecastChart";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";
import {
  allocateUsageLimitFocusVisitId,
  consumeUsageLimitProviderScroll,
  useQuotaForecastBudgets,
  useQuotaForecastHistories,
  useQuotaGlobalResets,
  useRefreshQuotaForecastHistory,
  useUsageLimitProviderFocus,
} from "./quotaForecastState";

const BUDGET_COLOR = "#3ba982";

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

type Presentations = ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;

function providerIdForDriver(driver: LimitPool["driver"]): QuotaForecastProvider | null {
  return FORECAST_PROVIDERS.find((item) => item.driver === driver)?.id ?? null;
}

function ProviderLimitsCard({
  pool,
  providerId,
  links,
  presentations,
  preferences,
  globalResets,
  nowMs,
  defaultSection,
}: {
  readonly pool: LimitPool;
  readonly providerId: QuotaForecastProvider;
  readonly links: readonly ExternalUsageLink[];
  readonly presentations: Presentations;
  readonly preferences: QuotaForecastPreferences;
  readonly globalResets: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly nowMs: number;
  readonly defaultSection: ReactNode;
}) {
  const [visitId] = useState(allocateUsageLimitFocusVisitId);
  const [localExpanded, setLocalExpanded] = useState<boolean | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const { scrollTarget, expandTarget, expandOwnerVisitId, highlightTarget } =
    useUsageLimitProviderFocus();
  const focusExpanded =
    expandTarget === providerId && (expandOwnerVisitId === null || expandOwnerVisitId === visitId);
  const expanded = localExpanded ?? focusExpanded;
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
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
  const isScrollTarget =
    scrollTarget === providerId && (panel.view !== null || panel.waitingForHistory);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the target provider card DOM node into view when opened from ThreadDetailsMiniQuota
  useEffect(() => {
    if (!isScrollTarget) return;
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    consumeUsageLimitProviderScroll(providerId, visitId);
  }, [isScrollTarget, providerId, visitId]);

  if (!panel.view && !panel.waitingForHistory) return defaultSection;

  const color = PROVIDER_COLORS[providerId];
  const { primary, secondary } = partitionProviderLimitWindows(pool, panel.family);
  const displayedRemaining =
    panel.remainingPct === null
      ? null
      : usageLimitDisplayPercent(Math.round(panel.remainingPct), showUsed);
  const highlighted = highlightTarget === providerId;

  return (
    <section
      ref={cardRef}
      data-quota-provider={providerId}
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-border/70 p-4 transition-shadow duration-300",
        highlighted && "ring-2 ring-ring/70",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ProviderInstanceIcon
              driverKind={pool.driver}
              displayName={panel.label}
              indicatorBackground="var(--background)"
              className="size-5"
              iconClassName="size-4 text-foreground/80"
            />
            {panel.label}
          </h2>
          {!expanded && panel.families.length > 1 && panel.familyLabel ? (
            <span className="text-xs text-muted-foreground">{panel.familyLabel}</span>
          ) : null}
          {links.map((link) => (
            <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
          ))}
        </div>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setLocalExpanded(!expanded)}
        >
          Details
          {expanded ? (
            <ChevronUpIcon className="size-3.5" aria-hidden />
          ) : (
            <ChevronDownIcon className="size-3.5" aria-hidden />
          )}
        </Button>
      </div>

      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        {displayedRemaining !== null ? (
          <span className="flex items-baseline gap-1.5">
            <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
              {displayedRemaining}%
            </span>
            <span className="text-sm text-muted-foreground">{showUsed ? "used" : "left"}</span>
          </span>
        ) : null}
        {panel.waitingForHistory ? (
          <Skeleton className="h-4 w-28" />
        ) : panel.takeaway ? (
          <span className={cn("text-sm font-medium tabular-nums", TONE_CLASS[panel.takeawayTone])}>
            {panel.takeaway}
          </span>
        ) : null}
        {!panel.waitingForHistory && panel.nextResetText ? (
          <span className="text-xs text-muted-foreground tabular-nums">{panel.nextResetText}</span>
        ) : null}
        {!panel.waitingForHistory && panel.secondaryAlert ? (
          <span className="text-xs font-medium text-destructive-foreground tabular-nums">
            {panel.secondaryAlert}
          </span>
        ) : null}
      </div>

      {expanded ? (
        <div className="flex flex-wrap items-center gap-2 border-y border-border/60 py-2">
          {panel.canSwitchWindow ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() =>
                updateQuotaForecastPreferences({
                  providerHorizons: {
                    ...preferences.providerHorizons,
                    [providerId]: panel.otherWindowHorizon,
                  },
                })
              }
            >
              {panel.windowLabel}
              <ArrowRightLeftIcon className="size-3.5" aria-hidden />
            </Button>
          ) : null}
          {panel.families.length > 1 && panel.family ? (
            <ToggleGroup
              aria-label="Model family"
              variant="segmented"
              value={[panel.family]}
              onValueChange={(next) => {
                if (next[0]) updateQuotaForecastPreferences({ family: next[0] });
              }}
            >
              {panel.families.map((item) => (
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
              value={[panel.horizon.label]}
              onValueChange={(next) => {
                const chosen = panel.horizons.find((item) => item.label === next[0]);
                if (chosen) {
                  updateQuotaForecastPreferences({
                    providerHorizons: {
                      ...preferences.providerHorizons,
                      [providerId]: chosen.label,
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
          </div>
        </div>
      ) : null}

      {panel.waitingForHistory ? (
        <div role="status" aria-label={`Loading ${panel.label} quota forecast`}>
          <Skeleton shape="card" className="h-44 w-full sm:h-48" />
        </div>
      ) : panel.view ? (
        <QuotaForecastChart view={panel.view} color={color} compact />
      ) : null}

      {expanded && panel.drainSummary ? (
        <p className="text-xs text-muted-foreground tabular-nums">{panel.drainSummary}</p>
      ) : null}
      {panel.view?.note && !(panel.waitingForHistory && panel.view.note.tone === "muted") ? (
        <p className={cn("text-xs", TONE_CLASS[panel.view.note.tone])}>{panel.view.note.text}</p>
      ) : null}

      {primary.length > 0 ? (
        expanded ? (
          <div className="flex flex-col gap-3">
            {primary.map((window) => (
              <PoolWindowCard
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={nowMs}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {primary.map((window) => (
              <div
                key={`${window.kind}:${window.id}`}
                className="flex flex-col gap-2 rounded-lg border border-border/60 p-3"
              >
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="font-medium text-foreground">{window.label}</span>
                  <span className="font-semibold text-foreground tabular-nums">
                    {usageLimitDisplayPercent(window.remainingPercent, showUsed)}%{" "}
                    {showUsed ? "used" : "left"}
                  </span>
                </div>
                <PoolBar pool={window} color={color} now={nowMs} />
              </div>
            ))}
          </div>
        )
      ) : null}

      {expanded && secondary.length > 0 ? (
        <div className="flex flex-col gap-3 border-t border-border/60 pt-3">
          <h3 className="text-xs font-medium text-muted-foreground">Additional limits</h3>
          {secondary.map((window) => (
            <PoolWindowCard
              key={`${window.kind}:${window.id}`}
              pool={window}
              color={color}
              now={nowMs}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function BudgetLimitsCard({ panel }: { readonly panel: BudgetLimitsPanelView }) {
  const [expanded, setExpanded] = useState(false);
  const { view } = panel;

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border/70 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="text-sm font-medium text-foreground">{panel.label}</h2>
          {panel.periodLabel ? (
            <span className="text-xs text-muted-foreground">{panel.periodLabel}</span>
          ) : null}
        </div>
        {view && panel.accounts.length > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            Details
            {expanded ? (
              <ChevronUpIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            )}
          </Button>
        ) : null}
      </div>

      {view ? (
        <>
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="flex items-baseline gap-1.5">
              <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
                {panel.headlineValue}
              </span>
              <span className="text-sm text-muted-foreground">{panel.headlineUnit}</span>
            </span>
            <span
              className={cn("text-sm font-medium tabular-nums", TONE_CLASS[panel.takeawayTone])}
            >
              {panel.takeaway}
            </span>
            {panel.nextResetText ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {panel.nextResetText}
              </span>
            ) : null}
            {panel.staleUpdatedText ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {panel.staleUpdatedText}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">{panel.reserveSummary}</p>
          {view.warning ? (
            <p className="text-xs font-medium text-warning-foreground">{view.warning}</p>
          ) : null}
          <QuotaForecastChart view={view} color={BUDGET_COLOR} compact />
          {view.note ? (
            <p className={cn("text-xs", TONE_CLASS[view.note.tone])}>{view.note.text}</p>
          ) : null}
          {expanded ? (
            <div className="flex flex-col gap-2.5 border-t border-border/60 pt-3">
              <p className="text-xs text-muted-foreground tabular-nums">{panel.burnSummary}</p>
              {panel.accounts.map((account) => (
                <div key={account.id} className="flex flex-col gap-1">
                  <div className="flex items-baseline gap-2 text-xs">
                    <span className="truncate font-medium text-foreground">
                      {account.label}
                      {account.active ? " · Active" : ""}
                    </span>
                    <span
                      className={cn(
                        "ms-auto shrink-0 font-semibold tabular-nums",
                        TONE_CLASS[account.tone],
                      )}
                    >
                      {account.remaining}
                    </span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {account.status}
                    </span>
                  </div>
                  {account.detail ? (
                    <span className="text-2xs text-muted-foreground tabular-nums">
                      {account.detail}
                    </span>
                  ) : null}
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${Math.max(0, Math.min(100, account.remainingPct))}%`,
                        backgroundColor:
                          account.tone === "warning" ? "var(--warning-foreground)" : BUDGET_COLOR,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : panel.error ? (
        <p className="text-xs text-warning-foreground">{panel.error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          No {panel.label} monthly budget accounts reported yet.
        </p>
      )}
    </section>
  );
}

export function MergedUsageLimits({
  presentations,
  isVisible = () => true,
  selectedEnvironmentIds = null,
  now: refreshedAt,
  refreshRef,
}: {
  readonly presentations: Presentations;
  readonly isVisible?: (driver: LimitPool["driver"]) => boolean;
  readonly selectedEnvironmentIds?: ReadonlySet<EnvironmentId> | null | undefined;
  readonly now: number;
  readonly refreshRef?: Ref<() => void> | undefined;
}) {
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const nowMs = Math.max(refreshedAt, openedAt, Date.parse(`${useNowMinute()}:00Z`));
  const preferences = useQuotaForecastPreferences();
  const refreshHistory = useRefreshQuotaForecastHistory(presentations);
  const { budgets, refreshBudgets } = useQuotaForecastBudgets(selectedEnvironmentIds);

  const accounts = collectLimitAccounts(presentations);
  const hasGlobalResetProvider = accounts.some(
    (account) =>
      isVisible(account.driver) &&
      !account.limits.unavailable &&
      (account.driver === "claudeAgent" || account.driver === "codex"),
  );
  const resetsEnvIds = connectedServerEnvironments(presentations);
  const { predictions: globalResets, refreshGlobalResets } = useQuotaGlobalResets(
    resetsEnvIds,
    preferences.globalResetsEnabled && hasGlobalResetProvider,
  );

  const duplicateBudgetLabels = new Set(
    budgets.budgets
      .map((entry) => entry.budget.label)
      .filter((label, index, labels) => labels.indexOf(label) !== index),
  );
  const budgetPanels = budgets.budgets.map((entry) =>
    buildBudgetLimitsPanelView(presentations, entry, duplicateBudgetLabels, nowMs),
  );
  const showBudgetSkeleton = budgets.loading && budgetPanels.length === 0;

  useImperativeHandle(refreshRef, () => () => {
    setOpenedAt(Date.now());
    for (const envId of resetsEnvIds) refreshHistory(envId);
    refreshBudgets();
    refreshGlobalResets();
  });

  return (
    <UsageLimitsPooled
      presentations={presentations}
      isVisible={isVisible}
      now={nowMs}
      hasExtraContent={showBudgetSkeleton || budgetPanels.length > 0}
      afterPools={
        showBudgetSkeleton ? (
          <div role="status" aria-label="Loading monthly budget forecast">
            <Skeleton shape="card" className="h-44 w-full sm:h-48" />
          </div>
        ) : (
          budgetPanels.map((panel) => <BudgetLimitsCard key={panel.key} panel={panel} />)
        )
      }
      renderPool={(pool, links, defaultSection) => {
        const providerId = providerIdForDriver(pool.driver);
        if (!providerId) return defaultSection;
        return (
          <ProviderLimitsCard
            pool={pool}
            providerId={providerId}
            links={links}
            presentations={presentations}
            preferences={preferences}
            globalResets={globalResets}
            nowMs={nowMs}
            defaultSection={defaultSection}
          />
        );
      }}
    />
  );
}
