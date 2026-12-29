import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import {
  connectedServerEnvironment,
  FORECAST_PROVIDERS,
  poolEnvironment,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { Fragment, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

import { OpenAI } from "../../components/Icons";
import { Popover, PopoverCreateHandle } from "../../components/ui/popover";
import {
  ActiveSegmentPopover,
  ExternalUsageMessage,
  LimitNotices,
  ManageUsageButton,
  PoolSection,
  SegmentPopoverContext,
  type SegmentPayload,
} from "../../components/usage/UsageLimitsPooled";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { BudgetLimitsCard, BudgetLimitsCardSkeleton } from "./BudgetLimitsCard";
import { ProviderLimitsCard } from "./ProviderLimitsCard";
import { useQuotaForecastPreferences } from "./quotaForecastPreferences";
import {
  clearUsageLimitProviderFocus,
  usePendingUsageLimitProviderFocus,
  useQuotaForecastBudgets,
  useQuotaForecastHistory,
  useQuotaGlobalResets,
} from "./quotaForecastState";

const FORECAST_DRIVERS = new Set<ServerProvider["driver"]>(
  FORECAST_PROVIDERS.map((entry) => entry.driver),
);

const DEFAULT_SEVEN_DAY_HISTORY_INPUT = {
  lookbackSeconds: 2 * 24 * 3_600,
  stepSeconds: 1_800,
} as const;

export function MergedUsageLimits({
  presentations,
  selectedEnvironmentIds,
  now,
  refreshRef,
}: {
  readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly now: number;
  readonly refreshRef?: Ref<() => void> | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const preferences = useQuotaForecastPreferences();
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const nowMs = Math.max(now, openedAt, Date.parse(`${useNowMinute()}:00Z`));
  const containerRef = useRef<HTMLDivElement>(null);
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pendingFocusProvider = usePendingUsageLimitProviderFocus();
  const [highlightedProvider, setHighlightedProvider] = useState<QuotaForecastProvider | null>(
    null,
  );

  const poolEnvId = poolEnvironment(presentations);
  const resetsEnvId = connectedServerEnvironment(presentations);
  const defaultHistory = useQuotaForecastHistory(poolEnvId, DEFAULT_SEVEN_DAY_HISTORY_INPUT);
  const { budgets, refreshBudgets } = useQuotaForecastBudgets(selectedEnvironmentIds);
  const { predictions: globalResets, refreshGlobalResets } = useQuotaGlobalResets(
    resetsEnvId,
    preferences.globalResetsEnabled,
  );

  useImperativeHandle(refreshRef, () => () => {
    setOpenedAt(Date.now());
    defaultHistory.refresh();
    refreshBudgets();
    refreshGlobalResets();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the requested provider card when opened from the Thread Details mini curve
  useEffect(() => {
    if (!pendingFocusProvider) return;
    const target = containerRef.current?.querySelector<HTMLElement>(
      `[data-usage-limit-provider="${pendingFocusProvider}"]`,
    );
    clearUsageLimitProviderFocus();
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    setHighlightedProvider(pendingFocusProvider);
    const timer = globalThis.window.setTimeout(() => setHighlightedProvider(null), 1_600);
    return () => globalThis.window.clearTimeout(timer);
  }, [pendingFocusProvider]);

  const pools = collectLimitPools(collectLimitAccounts(presentations), nowMs);
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);

  const forecastProviders = FORECAST_PROVIDERS.filter(({ driver }) =>
    pools.some((pool) => pool.driver === driver),
  );
  const otherPools = pools.filter((pool) => !FORECAST_DRIVERS.has(pool.driver));
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );

  const duplicateBudgetLabels = new Set(
    budgets.budgets
      .map((entry) => entry.budget.label)
      .filter((label, index, labels) => labels.indexOf(label) !== index),
  );
  const budgetLabel = (entry: (typeof budgets.budgets)[number]) => {
    if (!duplicateBudgetLabels.has(entry.budget.label)) return entry.budget.label;
    const envLabel = presentations.get(entry.environmentId)?.entry.target.label;
    return envLabel ? `${entry.budget.label} · ${envLabel}` : entry.budget.label;
  };

  const isEmpty =
    pools.length === 0 &&
    budgets.budgets.length === 0 &&
    !budgets.loading &&
    notices.length === 0 &&
    externalLinks.length === 0 &&
    quotaSources.length === 0;

  return (
    <div ref={containerRef} className="flex flex-col gap-6">
      {isEmpty ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}

      <SegmentPopoverContext value={segmentPopover}>
        {forecastProviders.map(({ id, driver }) => (
          <ProviderLimitsCard
            key={id}
            presentations={presentations}
            providerId={id}
            pool={pools.find((pool) => pool.driver === driver)}
            poolEnvId={poolEnvId}
            defaultHistory={defaultHistory.data}
            defaultHistoryError={defaultHistory.error}
            globalResets={globalResets}
            links={externalLinks.filter((link) => link.driver === driver)}
            nowMs={nowMs}
            highlighted={highlightedProvider === id}
          />
        ))}

        {budgets.loading && budgets.budgets.length === 0 ? <BudgetLimitsCardSkeleton /> : null}

        {budgets.budgets.map((entry) => (
          <BudgetLimitsCard
            key={`${entry.environmentId}:${entry.budget.id}`}
            entry={entry}
            label={budgetLabel(entry)}
            nowMs={nowMs}
          />
        ))}

        {otherPools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection
              pool={pool}
              now={nowMs}
              links={externalLinks.filter((link) => link.driver === pool.driver)}
            />
          </Fragment>
        ))}
      </SegmentPopoverContext>

      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              presentations={presentations}
              now={nowMs}
            />
          ) : null
        }
      </Popover>

      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, nowMs, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}

      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}

      <LimitNotices notices={notices} />
    </div>
  );
}
