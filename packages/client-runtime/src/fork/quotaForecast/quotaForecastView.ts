import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastHistoryResult,
  QuotaForecastBudgetSnapshot,
  QuotaForecastProvider,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  antigravityWindowGroup,
  collectLimitAccounts,
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import {
  budgetAxisTicks,
  buildBudgetForecastSeries,
  formatBudgetAmount,
} from "./quotaBudgetMath.ts";
import { formatForecastDate, formatForecastWeekdayTime } from "./quotaForecastChart.ts";
import {
  type AntigravityFamilyOption,
  buildForecastSeries,
  buildGlobalResetOverlay,
  collectHistoryWeights,
  discoverAntigravityFamilies,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  FIVE_HOUR_HORIZON,
  type ForecastHorizonLabel,
  FORECAST_PROVIDERS,
  type ForecastTimeline,
  formatRelativeDuration,
  type GlobalResetOverlay,
  HORIZON_BY_LABEL,
  HORIZON_OPTIONS,
  mergeHistoryPoints,
  resolveAntigravityModelFamily,
  SEVEN_DAY_DURATION_MS,
  SEVEN_DAY_HORIZON,
} from "./quotaForecastMath.ts";
import type { QuotaForecastBudgetEntry, QuotaForecastBudgets } from "./quotaForecastQueries.ts";

type Presentations = ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;

const HorizonLabelSchema = Schema.Literals(HORIZON_OPTIONS.map((option) => option.label));

export { FORECAST_PROVIDERS };

export const QuotaForecastPreferences = Schema.Struct({
  provider: Schema.NullOr(Schema.String),
  horizon: HorizonLabelSchema,
  family: Schema.NullOr(Schema.String),
  globalResetsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  providerHorizons: Schema.Record(Schema.String, HorizonLabelSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type QuotaForecastPreferences = typeof QuotaForecastPreferences.Type;

export const DEFAULT_QUOTA_FORECAST_PREFERENCES: QuotaForecastPreferences = {
  provider: null,
  horizon: SEVEN_DAY_HORIZON.label,
  family: null,
  globalResetsEnabled: true,
  providerHorizons: {},
};

const BUDGET_KEY_PREFIX = "budget:";
const budgetKey = ({ environmentId, budget }: QuotaForecastBudgetEntry) =>
  `${BUDGET_KEY_PREFIX}${encodeURIComponent(environmentId)}:${budget.id}`;
const legacyBudgetKey = (budget: QuotaForecastBudgetSnapshot) => `${BUDGET_KEY_PREFIX}${budget.id}`;

export type ForecastTone = "default" | "muted" | "warning" | "danger";

interface ForecastStat {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly tone: ForecastTone;
  readonly needsHistory: boolean;
}

interface ForecastAccountRow {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly detail: string | null;
  readonly remaining: string;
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
  readonly yTicks: ReadonlyArray<ForecastAxisMark>;
  readonly reserve: ForecastAxisMark | null;
  readonly globalReset: GlobalResetOverlay | null;
  readonly formatRemaining: (remaining: number) => string;
  readonly formatGain: (gain: number) => string;
  readonly note: { readonly text: string; readonly tone: ForecastTone } | null;
  readonly accountsTitle: string;
  readonly accounts: ReadonlyArray<ForecastAccountRow>;
}

export interface ForecastTakeaway {
  readonly text: string;
  readonly tone: ForecastTone;
  readonly needsHistory: boolean;
}

export interface ProviderLimitsPanelView {
  readonly provider: (typeof FORECAST_PROVIDERS)[number];
  readonly horizon: (typeof HORIZON_OPTIONS)[number];
  readonly horizons: ReadonlyArray<(typeof HORIZON_OPTIONS)[number]>;
  readonly windowLabel: "weekly" | "5 hours";
  readonly otherWindowHorizon: ForecastHorizonLabel;
  readonly historyInput: { readonly lookbackSeconds: number; readonly stepSeconds: number };
  readonly families: ReadonlyArray<AntigravityFamilyOption>;
  readonly family: string | undefined;
  readonly waitingForHistory: boolean;
  readonly headlineValue: string;
  readonly headlineDetail: string;
  readonly takeaway: ForecastTakeaway;
  readonly hiddenFamilyAlert: string | null;
  readonly nextReset: { readonly text: string; readonly needsHistory: boolean } | null;
  readonly view: QuotaForecastView | null;
}

export interface BudgetLimitsPanelView {
  readonly key: string;
  readonly label: string;
  readonly periodLabel: string | undefined;
  readonly headlineValue: string;
  readonly headlineDetail: string;
  readonly usableNote: string | null;
  readonly takeaway: ForecastTakeaway;
  readonly nextReset: { readonly text: string; readonly needsHistory: boolean } | null;
  readonly view: QuotaForecastView | null;
}

export interface PartitionedLimitWindows {
  readonly primary: ReadonlyArray<LimitPoolWindow>;
  readonly secondary: ReadonlyArray<LimitPoolWindow>;
}

export interface ThreadMiniForecastTarget {
  readonly providerId: QuotaForecastProvider;
  readonly family?: string;
}

export function connectedServerEnvironment(presentations: Presentations): EnvironmentId | null {
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
      return environmentId;
    }
  }
  return null;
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

export function poolEnvironment(presentations: Presentations): EnvironmentId | null {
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

type QuotaForecastSelection = ReturnType<typeof selectQuotaForecast>;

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
  readonly selection: Pick<QuotaForecastSelection, "provider" | "horizon" | "environmentId">;
  readonly family: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly globalResetPrediction?: QuotaGlobalResetPrediction | null;
  readonly nowMs: number;
}): QuotaForecastView | null {
  const {
    presentations,
    selection,
    family,
    history,
    historyError,
    globalResetPrediction = null,
    nowMs,
  } = input;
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
  const globalReset =
    provider.id === "claude" || provider.id === "codex"
      ? buildGlobalResetOverlay(series, series.drainRatePctPerHour, globalResetPrediction)
      : null;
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
    globalReset,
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
    globalReset: null,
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

export function resolveQuotaForecast(input: {
  readonly presentations: Presentations;
  readonly preferences: QuotaForecastPreferences;
  readonly selection: QuotaForecastSelection;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly globalResets?: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly nowMs: number;
}) {
  const {
    presentations,
    preferences,
    selection,
    history,
    historyError,
    globalResets = [],
    nowMs,
  } = input;
  const { budget, environmentId, keyToSave } = selection;
  const { families, family } = selectForecastFamily(presentations, preferences, selection, history);
  const familyToSave = preferences.family ?? family ?? null;
  const globalResetPrediction = pickGlobalResetPrediction(
    globalResets,
    selection.provider.id,
    preferences.globalResetsEnabled,
  );
  return {
    families,
    family,
    preferencesToSave:
      keyToSave === preferences.provider && familyToSave === preferences.family
        ? null
        : { provider: keyToSave, family: familyToSave },
    waitingForHistory:
      budget === null && environmentId !== null && history === null && historyError === null,
    view: budget
      ? buildBudgetForecastView(budget, nowMs)
      : buildPoolForecastView({
          presentations,
          selection,
          family,
          history,
          historyError,
          globalResetPrediction,
          nowMs,
        }),
    emptyText: forecastEmptyText({ presentations, selection, history, historyError }),
  };
}

export function pickGlobalResetPrediction(
  predictions: ReadonlyArray<QuotaGlobalResetPrediction>,
  provider: QuotaForecastProvider,
  enabled: boolean,
): QuotaGlobalResetPrediction | null {
  if (!enabled || (provider !== "claude" && provider !== "codex")) return null;
  return predictions.find((item) => item.provider === provider) ?? null;
}

export function partitionProviderLimitWindows(
  pool: LimitPool,
  activeFamilyKey?: string,
): PartitionedLimitWindows {
  const windows = displayLimitWindows(pool);
  if (pool.driver === "claudeAgent") {
    const fiveHour =
      windows.find((w) => w.id === "five_hour") ?? windows.find((w) => w.kind === "session");
    const sevenDay =
      windows.find((w) => w.id === "seven_day") ??
      windows.find((w) => w.kind === "weekly" && !w.id.startsWith("seven_day_"));
    const primary = [fiveHour, sevenDay].filter((w): w is LimitPoolWindow => w !== undefined);
    const primarySet = new Set(primary);
    return { primary, secondary: windows.filter((w) => !primarySet.has(w)) };
  }
  if (pool.driver === "codex") {
    const fiveHour =
      windows.find((w) => w.id === "primary") ?? windows.find((w) => w.kind === "session");
    const sevenDay =
      windows.find((w) => w.id === "secondary") ?? windows.find((w) => w.kind === "weekly");
    const primary = [fiveHour, sevenDay].filter((w): w is LimitPoolWindow => w !== undefined);
    const primarySet = new Set(primary);
    return { primary, secondary: windows.filter((w) => !primarySet.has(w)) };
  }
  if (pool.driver === "antigravity") {
    const byGroup = (groupKey: string) =>
      windows.filter((w) => antigravityWindowGroup(w).key.toLowerCase() === groupKey);
    const preferred = activeFamilyKey ? byGroup(activeFamilyKey.toLowerCase()) : [];
    const gemini = byGroup("gemini");
    const primaryGroup =
      preferred.length > 0
        ? preferred
        : gemini.length > 0
          ? gemini
          : windows[0]
            ? byGroup(antigravityWindowGroup(windows[0]).key.toLowerCase())
            : [];
    const session = primaryGroup.find((w) => w.kind === "session");
    const weekly = primaryGroup.find((w) => w.kind === "weekly");
    const primary = [session, weekly].filter((w): w is LimitPoolWindow => w !== undefined);
    const primarySet = new Set(primary);
    return { primary, secondary: windows.filter((w) => !primarySet.has(w)) };
  }
  return { primary: windows, secondary: [] };
}

export function resolveThreadMiniForecastTarget(
  driver: ServerProvider["driver"] | undefined,
  model: string | null | undefined,
): ThreadMiniForecastTarget | null {
  if (driver === "claudeAgent") return { providerId: "claude" };
  if (driver === "codex") return { providerId: "codex" };
  if (driver === "antigravity") {
    return { providerId: "agy", family: resolveAntigravityModelFamily(model) };
  }
  return null;
}

function poolTakeaway(
  view: QuotaForecastView,
  horizonLabel: ForecastHorizonLabel,
  nowMs: number,
): ForecastTakeaway {
  const drainStat = view.stats[1];
  const isIdle = drainStat?.value === "Idle";
  const depletionAtMs = view.series.firstDepletionAtMs;
  if (depletionAtMs !== null) {
    if (depletionAtMs <= nowMs) {
      return { text: "Empty now", tone: "danger", needsHistory: false };
    }
    const deltaMs = depletionAtMs - nowMs;
    const baseText =
      deltaMs < 24 * 3_600_000
        ? `Empty in ${formatRelativeDuration(deltaMs)}`
        : `Empty ${formatForecastWeekdayTime(depletionAtMs)}`;
    const resetBeforeDepletion =
      view.globalReset?.kind === "scheduled" && view.globalReset.predictedAtMs < depletionAtMs;
    return {
      text: resetBeforeDepletion ? `${baseText} without reset` : baseText,
      tone: resetBeforeDepletion ? "warning" : "danger",
      needsHistory: true,
    };
  }
  if (isIdle) {
    return { text: "Idle", tone: "muted", needsHistory: true };
  }
  const spanLabel =
    horizonLabel === "7d"
      ? "Lasts the week"
      : horizonLabel === "5h"
        ? "Lasts 5h"
        : `Lasts ${horizonLabel}`;
  return { text: spanLabel, tone: "default", needsHistory: true };
}

export function buildProviderLimitsPanelView(input: {
  readonly presentations: Presentations;
  readonly providerId: QuotaForecastProvider;
  readonly expanded: boolean;
  readonly preferences: QuotaForecastPreferences;
  readonly familyOverride?: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly globalResets?: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly nowMs: number;
}): ProviderLimitsPanelView {
  const {
    presentations,
    providerId,
    expanded,
    preferences,
    familyOverride,
    history,
    historyError,
    globalResets = [],
    nowMs,
  } = input;
  const provider = FORECAST_PROVIDERS.find((item) => item.id === providerId)!;
  const environmentId = poolEnvironment(presentations);
  const families =
    providerId === "agy" ? discoverAntigravityFamilies(presentations, history?.sources ?? []) : [];
  const defaultFamily =
    families.find((item) => item.key === "gemini")?.key ?? families[0]?.key ?? undefined;
  const family =
    providerId !== "agy"
      ? undefined
      : familyOverride !== undefined
        ? (families.find((item) => item.key === familyOverride)?.key ?? defaultFamily)
        : expanded
          ? (families.find((item) => item.key === preferences.family)?.key ?? defaultFamily)
          : defaultFamily;
  const hasWeeklyAccounts =
    extractLiveForecastAccounts(presentations, providerId, "sevenDay", family, nowMs).length > 0;
  const hasFiveHourAccounts =
    !hasWeeklyAccounts &&
    extractLiveForecastAccounts(presentations, providerId, "fiveHour", family, nowMs).length > 0;
  const defaultHorizonLabel: ForecastHorizonLabel = hasFiveHourAccounts
    ? FIVE_HOUR_HORIZON.label
    : SEVEN_DAY_HORIZON.label;
  const horizonLabel: ForecastHorizonLabel = expanded
    ? (preferences.providerHorizons[providerId] ?? defaultHorizonLabel)
    : defaultHorizonLabel;
  const horizon = HORIZON_BY_LABEL[horizonLabel];

  const globalResetPrediction = pickGlobalResetPrediction(
    globalResets,
    providerId,
    preferences.globalResetsEnabled,
  );
  const view = buildPoolForecastView({
    presentations,
    selection: { provider, horizon, environmentId },
    family,
    history,
    historyError,
    globalResetPrediction,
    nowMs,
  });
  const waitingForHistory = environmentId !== null && history === null && historyError === null;
  const remainingStat = view?.stats[0];
  const refillStat = view?.stats[3];
  const nextReset =
    refillStat && refillStat.value !== "Full" && refillStat.detail
      ? {
          text: `Resets ${refillStat.detail.toLowerCase()}`,
          needsHistory: refillStat.needsHistory,
        }
      : refillStat?.value === "Full"
        ? { text: "Full", needsHistory: refillStat.needsHistory }
        : null;

  let hiddenFamilyAlert: string | null = null;
  if (!expanded && !waitingForHistory && providerId === "agy" && families.length > 1) {
    for (const candidate of families) {
      if (candidate.key === family) continue;
      const otherView = buildPoolForecastView({
        presentations,
        selection: { provider, horizon, environmentId },
        family: candidate.key,
        history,
        historyError,
        globalResetPrediction: null,
        nowMs,
      });
      const otherDepletion = otherView?.series.firstDepletionAtMs ?? null;
      if (otherDepletion !== null) {
        const when =
          otherDepletion <= nowMs
            ? "now"
            : otherDepletion - nowMs < 24 * 3_600_000
              ? `in ${formatRelativeDuration(otherDepletion - nowMs)}`
              : formatForecastWeekdayTime(otherDepletion);
        hiddenFamilyAlert = `${candidate.label} empty ${when}`;
        break;
      }
    }
  }

  return {
    provider,
    horizon,
    horizons: HORIZON_OPTIONS.filter((item) => item.windowKind === horizon.windowKind),
    windowLabel: horizon.windowKind === "sevenDay" ? "weekly" : "5 hours",
    otherWindowHorizon: (horizon.windowKind === "sevenDay" ? FIVE_HOUR_HORIZON : SEVEN_DAY_HORIZON)
      .label,
    historyInput: {
      lookbackSeconds: Math.round(horizon.lookbackMs / 1000),
      stepSeconds: horizon.stepSeconds,
    },
    families,
    family,
    waitingForHistory,
    headlineValue: remainingStat?.value ?? "0%",
    headlineDetail: remainingStat?.detail ?? "",
    takeaway: view
      ? poolTakeaway(view, horizon.label, nowMs)
      : { text: "", tone: "muted", needsHistory: false },
    hiddenFamilyAlert,
    nextReset,
    view,
  };
}

export function buildBudgetLimitsPanelView(input: {
  readonly entry: QuotaForecastBudgetEntry;
  readonly label: string;
  readonly nowMs: number;
}): BudgetLimitsPanelView {
  const { entry, label, nowMs } = input;
  const view = buildBudgetForecastView(entry.budget, nowMs);
  const remainingStat = view?.stats[0];
  const burnStat = view?.stats[1];
  const depletionStat = view?.stats[2];
  const refillStat = view?.stats[3];
  const hasReserve = view?.reserve !== null;
  let takeaway: ForecastTakeaway = { text: "Idle", tone: "muted", needsHistory: false };
  if (view) {
    const depletionAtMs = view.series.firstDepletionAtMs;
    if (depletionAtMs !== null) {
      const prefix = hasReserve ? "Reserve" : "Empty";
      takeaway = {
        text:
          depletionAtMs <= nowMs
            ? `${prefix} reached`
            : `${prefix} ${formatForecastDate(depletionAtMs)}`,
        tone: "danger",
        needsHistory: false,
      };
    } else if (burnStat?.value !== "Idle") {
      const untilPhrase = depletionStat?.detail
        ? depletionStat.detail.replace(/^Before\s+/i, "until ")
        : null;
      takeaway = {
        text: untilPhrase ? `Lasts ${untilPhrase}` : "On track",
        tone: "default",
        needsHistory: false,
      };
    }
  }
  const nextReset =
    refillStat && refillStat.value !== "None"
      ? {
          text:
            refillStat.value === "Full"
              ? "Full"
              : refillStat.detail
                ? `Resets ${refillStat.detail.toLowerCase()}`
                : refillStat.value,
          needsHistory: false,
        }
      : null;

  const usableDetailMatch = remainingStat?.detail.match(/^(\$[\d,]+(?:\.\d+)?\s+usable)/i);
  const usableNote = hasReserve && usableDetailMatch ? usableDetailMatch[1]! : null;

  return {
    key: budgetKey(entry),
    label,
    periodLabel: entry.budget.periodLabel,
    headlineValue: remainingStat?.value ?? "$0",
    headlineDetail: remainingStat?.detail ?? "",
    usableNote,
    takeaway,
    nextReset,
    view,
  };
}
