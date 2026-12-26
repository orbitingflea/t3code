import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastHistoryResult,
  QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import {
  budgetAxisTicks,
  buildBudgetForecastSeries,
  formatBudgetAmount,
} from "./quotaBudgetMath.ts";
import { formatForecastDate } from "./quotaForecastChart.ts";
import {
  type AntigravityFamilyOption,
  buildForecastSeries,
  collectHistoryWeights,
  discoverAntigravityFamilies,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  FIVE_HOUR_HORIZON,
  FORECAST_PROVIDERS,
  type ForecastTimeline,
  formatRelativeDuration,
  HORIZON_BY_LABEL,
  HORIZON_OPTIONS,
  mergeHistoryPoints,
  SEVEN_DAY_DURATION_MS,
  SEVEN_DAY_HORIZON,
} from "./quotaForecastMath.ts";
import type { QuotaForecastBudgetEntry, QuotaForecastBudgets } from "./quotaForecastQueries.ts";

type Presentations = ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;

export const QuotaForecastPreferences = Schema.Struct({
  provider: Schema.NullOr(Schema.String),
  horizon: Schema.Literals(HORIZON_OPTIONS.map((option) => option.label)),
  family: Schema.NullOr(Schema.String),
});
export type QuotaForecastPreferences = typeof QuotaForecastPreferences.Type;

export const DEFAULT_QUOTA_FORECAST_PREFERENCES: QuotaForecastPreferences = {
  provider: null,
  horizon: SEVEN_DAY_HORIZON.label,
  family: null,
};

const BUDGET_KEY_PREFIX = "budget:";
const budgetKey = ({ environmentId, budget }: QuotaForecastBudgetEntry) =>
  `${BUDGET_KEY_PREFIX}${encodeURIComponent(environmentId)}:${budget.id}`;
const legacyBudgetKey = (budget: QuotaForecastBudgetSnapshot) => `${BUDGET_KEY_PREFIX}${budget.id}`;

export type ForecastTone = "default" | "muted" | "warning" | "danger";

export interface ForecastStat {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly tone: ForecastTone;
  /** The value needs recorded history, so it stays a placeholder until that arrives. */
  readonly needsHistory: boolean;
}

export interface ForecastAccountRow {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly detail: string | null;
  readonly remaining: string;
  /** Fills the account's bar. */
  readonly remainingPct: number;
  readonly tone: ForecastTone;
  readonly status: string;
}

interface ForecastAxisMark {
  readonly value: number;
  readonly label: string;
}

export interface QuotaForecastView {
  readonly label: string;
  readonly warning: string | null;
  readonly stats: ReadonlyArray<ForecastStat>;
  readonly series: ForecastTimeline;
  /** From 0 to the top of the chart, in the unit of `series`. */
  readonly yTicks: ReadonlyArray<ForecastAxisMark>;
  readonly reserve: ForecastAxisMark | null;
  readonly formatRemaining: (remaining: number) => string;
  readonly formatGain: (gain: number) => string;
  readonly note: { readonly text: string; readonly tone: ForecastTone } | null;
  readonly accountsTitle: string;
  readonly accounts: ReadonlyArray<ForecastAccountRow>;
}

function poolEnvironmentPriority(presentation: EnvironmentPresentationWithProviders): number {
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

function poolEnvironment(presentations: Presentations): EnvironmentId | null {
  let best: EnvironmentId | null = null;
  let bestPriority = 0;
  for (const [environmentId, presentation] of presentations) {
    const priority = poolEnvironmentPriority(presentation);
    if (priority > bestPriority) {
      best = environmentId;
      bestPriority = priority;
    }
  }
  return best;
}

export type QuotaForecastSelection = ReturnType<typeof selectQuotaForecast>;

/** Resolves saved preferences against what is reported now, before pool history is loaded. */
export function selectQuotaForecast(
  presentations: Presentations,
  preferences: QuotaForecastPreferences,
  { budgets, loading }: QuotaForecastBudgets,
) {
  const horizon = HORIZON_BY_LABEL[preferences.horizon];
  const accounts = collectLimitAccounts(presentations);
  const available = FORECAST_PROVIDERS.find(
    (p) =>
      extractLiveForecastAccounts(presentations, p.id, horizon.windowKind, undefined, 0).length > 0,
  )?.id;
  const anyProvider = FORECAST_PROVIDERS.find((item) =>
    accounts.some((account) => account.driver === item.driver && !account.limits.unavailable),
  )?.id;
  const { provider: saved } = preferences;
  const savedIsBudget = saved?.startsWith(BUDGET_KEY_PREFIX) === true;
  const savedBudget = savedIsBudget
    ? (budgets.find((entry) => budgetKey(entry) === saved) ??
      (loading ? undefined : budgets.find((entry) => legacyBudgetKey(entry.budget) === saved)))
    : undefined;
  const savedBudgetMissing = savedIsBudget && savedBudget === undefined;
  const savedBudgetEnvKey = savedIsBudget ? saved.slice(BUDGET_KEY_PREFIX.length) : "";
  const savedBudgetInScope =
    !savedBudgetEnvKey.includes(":") ||
    [...presentations.keys()].some((id) =>
      savedBudgetEnvKey.startsWith(`${encodeURIComponent(id)}:`),
    );
  const waitingForBudget = savedBudgetMissing && savedBudgetInScope && loading;
  const firstKey = available ?? (anyProvider || !budgets[0] ? null : budgetKey(budgets[0]));
  const key =
    (savedBudget
      ? budgetKey(savedBudget)
      : savedBudgetMissing && !waitingForBudget
        ? null
        : saved) ??
    firstKey ??
    anyProvider ??
    "claude";
  const duplicateBudgetLabels = new Set(
    budgets
      .map((entry) => entry.budget.label)
      .filter((label, index, labels) => labels.indexOf(label) !== index),
  );
  const budgetOptionLabel = (entry: QuotaForecastBudgetEntry) => {
    if (!duplicateBudgetLabels.has(entry.budget.label)) return entry.budget.label;
    const envLabel = presentations.get(entry.environmentId)?.entry.target.label;
    return envLabel ? `${entry.budget.label} · ${envLabel}` : entry.budget.label;
  };
  const environmentId = poolEnvironment(presentations);
  return {
    /** The provider or budget on screen; `waitingForBudget` when its budget has not loaded. */
    key,
    keyToSave: (savedBudget ? budgetKey(savedBudget) : saved) ?? firstKey,
    options: [
      ...FORECAST_PROVIDERS.map(({ id, driver, label }) => ({ key: id as string, driver, label })),
      ...budgets.map((entry) => ({
        key: budgetKey(entry),
        driver: null,
        label: budgetOptionLabel(entry),
      })),
    ],
    budget: budgets.find((entry) => budgetKey(entry) === key)?.budget ?? null,
    waitingForBudget,
    provider: FORECAST_PROVIDERS.find((item) => item.id === key) ?? FORECAST_PROVIDERS[0]!,
    horizon,
    horizons: HORIZON_OPTIONS.filter((item) => item.windowKind === horizon.windowKind),
    windowLabel: horizon.windowKind === "sevenDay" ? "weekly" : "5 hours",
    otherWindowHorizon: (horizon.windowKind === "sevenDay" ? FIVE_HOUR_HORIZON : SEVEN_DAY_HORIZON)
      .label,
    environmentId,
    historyInput: {
      lookbackSeconds: Math.round(horizon.lookbackMs / 1000),
      stepSeconds: horizon.stepSeconds,
    },
  };
}

function selectForecastFamily(
  presentations: Presentations,
  preferences: QuotaForecastPreferences,
  selection: QuotaForecastSelection,
  history: GetQuotaForecastHistoryResult | null,
): { readonly families: ReadonlyArray<AntigravityFamilyOption>; readonly family?: string } {
  if (selection.key !== "agy") return { families: [] };
  const families = discoverAntigravityFamilies(presentations, history?.sources ?? []);
  const family = families.find((item) => item.key === preferences.family) ?? families[0];
  return family === undefined ? { families } : { families, family: family.key };
}

const remainingTone = (remainingPct: number, low = remainingPct <= 10): ForecastTone =>
  remainingPct === 0 ? "danger" : low ? "warning" : "default";

const POOL_Y_TICKS = [0, 25, 50, 75, 100].map((value) => ({ value, label: `${value}%` }));

const poolProblem = (history: GetQuotaForecastHistoryResult | null, historyError: string | null) =>
  historyError ??
  (history?.sources ?? [])
    .filter((source) => source.error)
    .map((source) => `${source.label}: ${source.error}`)
    .join(" · ");

function buildPoolForecastView(input: {
  readonly presentations: Presentations;
  readonly selection: QuotaForecastSelection;
  readonly family: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly nowMs: number;
}): QuotaForecastView | null {
  const { presentations, selection, family, history, historyError, nowMs } = input;
  const { provider, horizon, environmentId } = selection;
  const { windowKind } = horizon;
  const sources = history?.sources ?? [];
  const series = buildForecastSeries({
    nowMs,
    lookbackMs: horizon.lookbackMs,
    horizonMs: horizon.horizonMs,
    windowDurationMs: windowKind === "sevenDay" ? SEVEN_DAY_DURATION_MS : FIVE_HOUR_DURATION_MS,
    liveAccounts: extractLiveForecastAccounts(
      presentations,
      provider.id,
      windowKind,
      family,
      nowMs,
    ),
    historyPoints: mergeHistoryPoints(sources),
    historyWeights: collectHistoryWeights(
      (environmentId && presentations.get(environmentId)?.serverConfig?.usageLimitSources) || [],
      windowKind,
    ),
    provider: provider.id,
    windowKind,
    family,
  });
  if (series.accountCount === 0) return null;

  const { firstDepletionAtMs, nextRefill } = series;
  const hasHistory = series.historyPoints.length > 0;
  const problem = poolProblem(history, historyError);
  const showPlans = series.accounts.some((account) => account.plan !== series.accounts[0]?.plan);
  return {
    label: provider.label,
    warning: null,
    stats: [
      {
        label: "Pool remaining",
        value: `${Math.round(series.currentRemainingPct ?? 0)}%`,
        detail: `${series.equivalentAccounts.toFixed(1)} of ${series.accountCount} ${
          series.accountCount === 1 ? "account" : "accounts"
        }`,
        tone: "default",
        needsHistory: false,
      },
      {
        label: "Drain rate",
        value:
          series.drainRatePctPerHour >= 0.05
            ? `${series.drainRatePctPerHour.toFixed(1)}%/h`
            : "Idle",
        detail: hasHistory ? "Measured from history" : "Awaiting history",
        tone: "default",
        needsHistory: true,
      },
      {
        label: "First empty",
        value:
          firstDepletionAtMs === null
            ? "None"
            : firstDepletionAtMs <= nowMs
              ? "Now"
              : formatRelativeDuration(firstDepletionAtMs - nowMs),
        detail: firstDepletionAtMs === null ? `Within ${horizon.label}` : "At current drain rate",
        tone: firstDepletionAtMs === null ? "default" : "danger",
        needsHistory: true,
      },
      {
        label: "Next refill",
        value: nextRefill ? `+${Math.round(nextRefill.gainPct)}%` : "Full",
        detail: nextRefill
          ? `In ${formatRelativeDuration(nextRefill.atMs - nowMs)}`
          : "No pending reset",
        tone: "default",
        needsHistory: true,
      },
    ],
    series,
    yTicks: POOL_Y_TICKS,
    reserve: null,
    formatRemaining: (pct) => `${Math.round(pct)}% left`,
    formatGain: (pct) => `+${Math.round(pct)}%`,
    note: problem
      ? { text: problem, tone: "warning" }
      : hasHistory
        ? null
        : {
            text:
              environmentId === null
                ? "Add a quota pool source in Settings to record history for drain rate calculations."
                : "No recorded history snapshots in this window yet. Showing live projection.",
            tone: "muted",
          },
    accountsTitle: "Accounts in this pool",
    accounts: series.accounts.map((account) => {
      const remainingPct = Math.round((1 - account.usedFraction) * 100);
      return {
        id: account.id,
        label: account.label,
        active: false,
        detail: showPlans ? (account.plan ?? null) : null,
        remaining: `${remainingPct}%`,
        remainingPct,
        tone: remainingTone(remainingPct),
        status:
          account.resetsAtMs !== null && account.resetsAtMs > nowMs
            ? `Resets in ${formatRelativeDuration(account.resetsAtMs - nowMs)}`
            : remainingPct >= 100
              ? "Full"
              : "Reset time unknown",
      };
    }),
  };
}

function buildBudgetForecastView(
  budget: QuotaForecastBudgetSnapshot,
  nowMs: number,
): QuotaForecastView | null {
  const result = buildBudgetForecastSeries(budget, nowMs);
  if (result.accounts.length === 0) return null;
  const { series, nextRefill, totalRemaining, totalReserve } = result;
  const { firstDepletionAtMs } = series;
  const resetsMonthly = budget.refills === undefined;
  const money = (value: number, d?: number) => formatBudgetAmount(value, result.currency, d);
  const top = Math.max(
    result.totalCap,
    totalReserve,
    ...series.historyPoints.map((point) => point.remaining),
    ...series.forecastPoints.map((point) => point.remaining),
  );
  const ticks = budgetAxisTicks(top);
  const tickStep = ticks[1] ?? 1;
  const tickDecimals = tickStep < 1 ? Math.min(100, -Math.floor(Math.log10(tickStep) + 1e-9)) : 0;
  return {
    label: budget.label,
    warning:
      budget.billingEnabled === false ? "Billing is currently disabled on this project." : null,
    stats: [
      {
        label: "Budget remaining",
        value: money(totalRemaining),
        detail:
          totalReserve > 0
            ? `${money(result.totalUsable)} usable · ${money(totalRemaining - result.totalUsable)} reserved`
            : `of ${money(result.totalCap)} cap`,
        tone: "default",
        needsHistory: false,
      },
      {
        label: "Burn rate",
        value: result.burnRatePerDay >= 0.05 ? `${money(result.burnRatePerDay)}/d` : "Idle",
        detail: result.burnRateWindowLabel,
        tone: "default",
        needsHistory: false,
      },
      {
        label: totalReserve > 0 ? "Reserve reached" : "First empty",
        value:
          firstDepletionAtMs === null
            ? "None"
            : firstDepletionAtMs <= nowMs
              ? "Now"
              : formatForecastDate(firstDepletionAtMs),
        detail:
          firstDepletionAtMs === null
            ? `Before ${formatForecastDate(series.endMs)}${
                nextRefill?.atMs === series.endMs && resetsMonthly ? " reset" : ""
              }`
            : firstDepletionAtMs <= nowMs
              ? "At current burn rate"
              : `In ${formatRelativeDuration(firstDepletionAtMs - nowMs)}`,
        tone: firstDepletionAtMs === null ? "default" : "danger",
        needsHistory: false,
      },
      {
        label: resetsMonthly ? "Monthly reset" : "Next refill",
        value:
          nextRefill === null
            ? "None"
            : nextRefill.amount > 0.05 || !resetsMonthly
              ? `+${money(nextRefill.amount)}`
              : "Full",
        detail:
          nextRefill === null
            ? "None scheduled"
            : nextRefill.atMs > nowMs
              ? `In ${formatRelativeDuration(nextRefill.atMs - nowMs)}`
              : resetsMonthly
                ? "Resetting"
                : "Due now",
        tone: "default",
        needsHistory: false,
      },
    ],
    series,
    yTicks: ticks.map((value) => ({ value, label: money(value, tickDecimals) })),
    reserve:
      totalReserve > 0 ? { value: totalReserve, label: `${money(totalReserve)} reserve` } : null,
    formatRemaining: (amount) => `${money(amount)} left`,
    formatGain: (amount) => `+${money(amount)}`,
    note: budget.error ? { text: budget.error, tone: "warning" } : null,
    accountsTitle: "Billing accounts",
    accounts: result.accounts.map((account) => {
      const { remainingPct, reserve, cap } = account;
      return {
        id: account.id,
        label: account.label,
        active: account.active,
        detail: [
          `${money(account.spent)} / ${money(cap)} cap`,
          ...(reserve > 0 ? [`${money(reserve)} reserve`] : []),
          ...(account.rotateAt === undefined ? [] : [`rotate ${money(account.rotateAt)}`]),
          ...(account.credit === undefined ? [] : [`${money(account.credit)} credit`]),
        ].join(" · "),
        remaining: money(account.remaining),
        remainingPct,
        tone: remainingTone(remainingPct, account.atOrPastRotate || account.usable <= cap / 10),
        status: reserve > 0 ? `${money(account.usable)} usable` : `of ${money(cap)} left`,
      };
    }),
  };
}

function forecastEmptyText(input: {
  readonly presentations: Presentations;
  readonly selection: QuotaForecastSelection;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
}): string {
  const { budget, provider, horizon } = input.selection;
  if (budget !== null) {
    return [`No ${budget.label} monthly budget accounts reported yet.`, budget.error]
      .filter(Boolean)
      .join(" ");
  }
  const connecting: string[] = [];
  const reconnecting: string[] = [];
  const offline: string[] = [];
  for (const { connection, entry } of input.presentations.values()) {
    const { phase, awaitingApproval } = connection;
    if (phase === "connecting") connecting.push(entry.target.label);
    else if (phase === "reconnecting" && !awaitingApproval) reconnecting.push(entry.target.label);
    else if (phase !== "connected") offline.push(entry.target.label);
  }
  const window = horizon.windowKind === "fiveHour" ? "5-hour" : "weekly";
  return [
    `No ${provider.label} ${window} quota accounts reported yet.`,
    connecting.length > 0 && `Connecting to ${connecting.join(", ")}...`,
    reconnecting.length > 0 && `Reconnecting to ${reconnecting.join(", ")}...`,
    offline.length > 0 && `Not connected to ${offline.join(", ")}.`,
    poolProblem(input.history, input.historyError),
  ]
    .filter(Boolean)
    .join(" ");
}

/** What a client draws for `selection`, given the state of its pool history query. */
export function resolveQuotaForecast(input: {
  readonly presentations: Presentations;
  readonly preferences: QuotaForecastPreferences;
  readonly selection: QuotaForecastSelection;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly nowMs: number;
}) {
  const { presentations, preferences, selection, history, historyError, nowMs } = input;
  const { budget, environmentId, keyToSave } = selection;
  const { families, family } = selectForecastFamily(presentations, preferences, selection, history);
  const familyToSave = preferences.family ?? family ?? null;
  return {
    /** The Antigravity model families to choose from; empty for other providers. */
    families,
    family,
    /** Automatic picks to save, so a provider that reports later cannot replace the one shown. */
    preferencesToSave:
      keyToSave === preferences.provider && familyToSave === preferences.family
        ? null
        : { provider: keyToSave, family: familyToSave },
    waitingForHistory:
      budget === null && environmentId !== null && history === null && historyError === null,
    /** Null when nothing reports this window yet; `emptyText` says so. */
    view: budget
      ? buildBudgetForecastView(budget, nowMs)
      : buildPoolForecastView({ presentations, selection, family, history, historyError, nowMs }),
    emptyText: forecastEmptyText({ presentations, selection, history, historyError }),
  };
}
