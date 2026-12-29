import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastHistoryResult,
  QuotaForecastBudgetSnapshot,
  QuotaForecastProvider,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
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
  FORECAST_PROVIDERS,
  type ForecastTimeline,
  formatRelativeDuration,
  type GlobalResetOverlay,
  HORIZON_BY_LABEL,
  HORIZON_OPTIONS,
  mergeHistoryPoints,
  SEVEN_DAY_DURATION_MS,
  SEVEN_DAY_HORIZON,
} from "./quotaForecastMath.ts";
import type { QuotaForecastBudgetEntry, QuotaForecastBudgets } from "./quotaForecastQueries.ts";

type Presentations = ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;

const HorizonLabelSchema = Schema.Literals(HORIZON_OPTIONS.map((option) => option.label));
export type QuotaForecastHorizonLabel = typeof HorizonLabelSchema.Type;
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

export function connectedServerEnvironments(
  presentations: Presentations,
): ReadonlyArray<EnvironmentId> {
  const ids: EnvironmentId[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
      ids.push(environmentId);
    }
  }
  return ids;
}

function poolEnvironmentPriority(
  presentation: EnvironmentPresentationWithProviders,
  driver?: (typeof FORECAST_PROVIDERS)[number]["driver"],
): number {
  const { serverConfig } = presentation;
  if (serverConfig === null) return 0;
  const pools = serverConfig.usageLimitSources?.filter((source) => source.kind === "pool") ?? [];
  const hasDriverPool =
    driver !== undefined &&
    pools.some((source) => source.accounts.some((account) => account.driver === driver));
  const hasLivePool = pools.length > 0;
  const hasConfiguredPool =
    hasLivePool ||
    Object.values(serverConfig.settings?.usageLimitSources ?? {}).some(
      (source) => source.enabled && source.kind === "pool",
    );
  if (!hasConfiguredPool) return 0;
  if (presentation.connection.phase !== "connected") return hasDriverPool ? 2 : 1;
  return hasDriverPool ? 5 : hasLivePool ? 4 : 3;
}

function poolEnvironment(
  presentations: Presentations,
  driver?: (typeof FORECAST_PROVIDERS)[number]["driver"],
): EnvironmentId | null {
  let best: EnvironmentId | null = null;
  let bestPriority = 0;
  for (const [environmentId, presentation] of presentations) {
    const priority = poolEnvironmentPriority(presentation, driver);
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

function buildPoolForecastSeries(input: {
  readonly presentations: Presentations;
  readonly provider: (typeof FORECAST_PROVIDERS)[number];
  readonly horizon: (typeof HORIZON_OPTIONS)[number];
  readonly environmentId: EnvironmentId | null;
  readonly family: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly nowMs: number;
}) {
  const { presentations, provider, horizon, environmentId, family, history, nowMs } = input;
  const { windowKind } = horizon;
  const windowDurationMs =
    windowKind === "sevenDay" ? SEVEN_DAY_DURATION_MS : FIVE_HOUR_DURATION_MS;
  return {
    windowDurationMs,
    series: buildForecastSeries({
      nowMs,
      lookbackMs: horizon.lookbackMs,
      horizonMs: horizon.horizonMs,
      windowDurationMs,
      liveAccounts: extractLiveForecastAccounts(
        presentations,
        provider.id,
        windowKind,
        family,
        nowMs,
      ),
      historyPoints: mergeHistoryPoints(history?.sources ?? []),
      historyWeights: collectHistoryWeights(
        (environmentId && presentations.get(environmentId)?.serverConfig?.usageLimitSources) || [],
        windowKind,
      ),
      provider: provider.id,
      windowKind,
      family,
    }),
  };
}

function buildPoolForecastView(input: {
  readonly presentations: Presentations;
  readonly provider: (typeof FORECAST_PROVIDERS)[number];
  readonly horizon: (typeof HORIZON_OPTIONS)[number];
  readonly environmentId: EnvironmentId | null;
  readonly family: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly globalResetPrediction?: QuotaGlobalResetPrediction | null;
  readonly nowMs: number;
  readonly prebuilt?: ReturnType<typeof buildPoolForecastSeries>;
}): QuotaForecastView | null {
  const {
    presentations,
    provider,
    horizon,
    environmentId,
    family,
    history,
    historyError,
    globalResetPrediction = null,
    nowMs,
    prebuilt,
  } = input;
  const { series, windowDurationMs } =
    prebuilt ??
    buildPoolForecastSeries({
      presentations,
      provider,
      horizon,
      environmentId,
      family,
      history,
      nowMs,
    });
  if (series.accountCount === 0) return null;

  const { firstDepletionAtMs, nextRefill, hasMeasuredDrain } = series;
  const hasHistory = series.historyPoints.length > 0;
  const problem = poolProblem(history, historyError);
  const showPlans = series.accounts.some((account) => account.plan !== series.accounts[0]?.plan);
  const globalReset =
    provider.id === "claude" || provider.id === "codex"
      ? buildGlobalResetOverlay(
          series,
          series.drainRatePctPerHour,
          globalResetPrediction,
          windowDurationMs,
        )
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
        detail: hasMeasuredDrain ? "Measured from history" : "Awaiting history",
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
        value: nextRefill
          ? `+${Math.round(nextRefill.gainPct)}%`
          : (series.currentRemainingPct ?? 0) >= 99.5
            ? "Full"
            : "None",
        detail: nextRefill
          ? `In ${formatRelativeDuration(nextRefill.atMs - nowMs)}`
          : (series.currentRemainingPct ?? 0) >= 99.5
            ? "No pending reset"
            : `Within ${horizon.label}`,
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
      : hasMeasuredDrain
        ? null
        : {
            text:
              environmentId === null
                ? "Add a quota pool source in Settings to record history for drain rate calculations."
                : hasHistory
                  ? "Not enough recent history snapshots yet to measure drain rate."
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
  prebuilt?: ReturnType<typeof buildBudgetForecastSeries>,
): QuotaForecastView | null {
  const result = prebuilt ?? buildBudgetForecastSeries(budget, nowMs);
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

function pickGlobalResetPrediction(
  predictions: ReadonlyArray<QuotaGlobalResetPrediction>,
  provider: QuotaForecastProvider,
  enabled: boolean,
): QuotaGlobalResetPrediction | null {
  if (!enabled || (provider !== "claude" && provider !== "codex")) return null;
  return predictions.find((item) => item.provider === provider) ?? null;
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
          provider: selection.provider,
          horizon: selection.horizon,
          environmentId,
          family,
          history,
          historyError,
          globalResetPrediction,
          nowMs,
        }),
    emptyText: forecastEmptyText({ presentations, selection, history, historyError }),
  };
}

export interface ProviderLimitsPanelView {
  readonly providerId: QuotaForecastProvider;
  readonly label: string;
  readonly environmentId: EnvironmentId | null;
  readonly historyInput: { readonly lookbackSeconds: number; readonly stepSeconds: number };
  readonly horizon: (typeof HORIZON_OPTIONS)[number];
  readonly horizons: ReadonlyArray<(typeof HORIZON_OPTIONS)[number]>;
  readonly windowLabel: string;
  readonly otherWindowHorizon: QuotaForecastHorizonLabel;
  readonly canSwitchWindow: boolean;
  readonly families: ReadonlyArray<AntigravityFamilyOption>;
  readonly family: string | undefined;
  readonly familyLabel: string | null;
  readonly waitingForHistory: boolean;
  readonly remainingPct: number | null;
  readonly takeaway: string | null;
  readonly takeawayTone: ForecastTone;
  readonly nextResetText: string | null;
  readonly drainSummary: string | null;
  readonly secondaryAlert: string | null;
  readonly view: QuotaForecastView | null;
}

export function partitionProviderLimitWindows(
  pool: LimitPool,
  activeFamily?: string,
): {
  readonly primary: ReadonlyArray<LimitPoolWindow>;
  readonly secondary: ReadonlyArray<LimitPoolWindow>;
} {
  const windows = displayLimitWindows(pool);
  if (pool.driver === "antigravity") {
    const target = activeFamily?.toLowerCase() ?? "gemini";
    const primary = windows.filter((w) => {
      if (w.kind !== "session" && w.kind !== "weekly") return false;
      const sample = w.members[0]?.window;
      return sample ? antigravityWindowGroup(sample).key.toLowerCase() === target : false;
    });
    const primarySet = new Set(primary);
    return { primary, secondary: windows.filter((w) => !primarySet.has(w)) };
  }
  const session = windows.find(
    (w) => w.kind === "session" && (pool.driver !== "claudeAgent" || w.id === "five_hour"),
  );
  const weekly = windows.find(
    (w) => w.kind === "weekly" && (pool.driver !== "claudeAgent" || w.id === "seven_day"),
  );
  const primary = [session, weekly].filter((w): w is LimitPoolWindow => w !== undefined);
  const primarySet = new Set(primary);
  return { primary, secondary: windows.filter((w) => !primarySet.has(w)) };
}

export function resolveAntigravityModelFamily(
  model: string | null | undefined,
): string | undefined {
  if (!model) return undefined;
  const lower = model.toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (
    lower.includes("claude") ||
    lower.includes("gpt") ||
    lower.includes("openai") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku") ||
    lower.includes("oss")
  ) {
    return "3p";
  }
  return undefined;
}

export function resolveThreadMiniForecastTarget(
  driver: string | undefined,
  model: string | null | undefined,
): { readonly providerId: QuotaForecastProvider; readonly family?: string } | null {
  if (driver === "claudeAgent") return { providerId: "claude" };
  if (driver === "codex") return { providerId: "codex" };
  if (driver === "antigravity") {
    const family = resolveAntigravityModelFamily(model);
    return family ? { providerId: "agy", family } : { providerId: "agy" };
  }
  return null;
}

export function selectProviderLimitsQuery(input: {
  readonly presentations: Presentations;
  readonly providerId: QuotaForecastProvider;
  readonly preferences: QuotaForecastPreferences;
  readonly expanded: boolean;
  readonly familyOverride?: string | undefined;
  readonly nowMs: number;
}) {
  const { presentations, providerId, preferences, expanded, familyOverride, nowMs } = input;
  const provider =
    FORECAST_PROVIDERS.find((item) => item.id === providerId) ?? FORECAST_PROVIDERS[0]!;
  const families = providerId === "agy" ? discoverAntigravityFamilies(presentations, []) : [];
  const matchedOverride =
    providerId === "agy" && familyOverride !== undefined
      ? families.find((f) => f.key === familyOverride || f.key.startsWith(`${familyOverride}-`))
          ?.key
      : undefined;
  const familyMissing =
    providerId === "agy" && familyOverride !== undefined && matchedOverride === undefined;
  const environmentId = familyMissing ? null : poolEnvironment(presentations, provider.driver);
  const family =
    providerId !== "agy" || familyMissing
      ? undefined
      : (matchedOverride ??
        (expanded
          ? (families.find((f) => f.key === preferences.family)?.key ?? families[0]?.key)
          : (families.find((f) => f.key === "gemini")?.key ?? families[0]?.key)));
  const hasWeekly = familyMissing
    ? false
    : extractLiveForecastAccounts(presentations, providerId, "sevenDay", family, nowMs).length > 0;
  const hasFiveHour = familyMissing
    ? false
    : extractLiveForecastAccounts(presentations, providerId, "fiveHour", family, nowMs).length > 0;
  const savedHorizon = preferences.providerHorizons[providerId];
  const preferred = expanded && savedHorizon ? HORIZON_BY_LABEL[savedHorizon] : SEVEN_DAY_HORIZON;
  const horizon =
    preferred.windowKind === "sevenDay" && !hasWeekly && hasFiveHour
      ? FIVE_HOUR_HORIZON
      : preferred.windowKind === "fiveHour" && !hasFiveHour && hasWeekly
        ? SEVEN_DAY_HORIZON
        : preferred;
  return {
    provider,
    environmentId,
    families,
    family,
    familyMissing,
    hasWeekly,
    hasFiveHour,
    horizon,
    historyInput: {
      lookbackSeconds: Math.round(horizon.lookbackMs / 1000),
      stepSeconds: horizon.stepSeconds,
    },
  };
}

export function buildProviderLimitsPanelView(input: {
  readonly presentations: Presentations;
  readonly providerId: QuotaForecastProvider;
  readonly preferences: QuotaForecastPreferences;
  readonly expanded: boolean;
  readonly familyOverride?: string | undefined;
  readonly history: GetQuotaForecastHistoryResult | null;
  readonly historyError: string | null;
  readonly globalResets?: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly nowMs: number;
}): ProviderLimitsPanelView {
  const {
    presentations,
    providerId,
    preferences,
    expanded,
    familyOverride,
    history,
    historyError,
    globalResets = [],
    nowMs,
  } = input;
  const {
    provider,
    environmentId,
    families,
    family,
    familyMissing,
    hasWeekly,
    hasFiveHour,
    horizon,
    historyInput,
  } = selectProviderLimitsQuery({
    presentations,
    providerId,
    preferences,
    expanded,
    familyOverride,
    nowMs,
  });
  if (familyMissing) {
    return {
      providerId,
      label: provider.label,
      environmentId: null,
      historyInput,
      horizon,
      horizons: HORIZON_OPTIONS.filter((item) => item.windowKind === horizon.windowKind),
      windowLabel: horizon.windowKind === "sevenDay" ? "Weekly" : "5-hour",
      otherWindowHorizon: (horizon.windowKind === "sevenDay"
        ? FIVE_HOUR_HORIZON
        : SEVEN_DAY_HORIZON
      ).label,
      canSwitchWindow: false,
      families,
      family: undefined,
      familyLabel: null,
      waitingForHistory: false,
      remainingPct: null,
      takeaway: null,
      takeawayTone: "muted",
      nextResetText: null,
      drainSummary: null,
      secondaryAlert: null,
      view: null,
    };
  }
  const prebuilt = buildPoolForecastSeries({
    presentations,
    provider,
    horizon,
    environmentId,
    family,
    history,
    nowMs,
  });
  const globalResetPrediction = pickGlobalResetPrediction(
    globalResets,
    providerId,
    preferences.globalResetsEnabled,
  );
  const view = buildPoolForecastView({
    presentations,
    provider,
    horizon,
    environmentId,
    family,
    history,
    historyError,
    globalResetPrediction,
    nowMs,
    prebuilt,
  });
  const { series } = prebuilt;
  const dep = series.firstDepletionAtMs;
  const gr = view?.globalReset ?? null;
  const resetBeforeDepletion =
    gr !== null &&
    gr.kind === "scheduled" &&
    gr.postResetPoints.length > 0 &&
    dep !== null &&
    gr.predictedAtMs < dep;
  const when = dep === null ? "" : dep <= nowMs ? "now" : formatForecastWeekdayTime(dep);
  const emptyNow = dep !== null && dep <= nowMs;
  const takeaway = emptyNow
    ? "Empty now"
    : !series.hasMeasuredDrain
      ? null
      : dep === null
        ? `Lasts ${horizon.label}`
        : resetBeforeDepletion
          ? `Empty ${when} without reset`
          : `Empty ${when}`;
  const takeawayTone: ForecastTone =
    takeaway === null || dep === null ? "muted" : resetBeforeDepletion ? "warning" : "danger";

  let secondaryAlert: string | null = null;
  if (providerId === "agy" && !expanded && families.length > 1) {
    for (const other of families) {
      if (other.key === family) continue;
      const otherHorizon =
        extractLiveForecastAccounts(presentations, providerId, horizon.windowKind, other.key, nowMs)
          .length > 0
          ? horizon
          : horizon.windowKind === "sevenDay"
            ? FIVE_HOUR_HORIZON
            : SEVEN_DAY_HORIZON;
      const otherSeries = buildPoolForecastSeries({
        presentations,
        provider,
        horizon: otherHorizon,
        environmentId,
        family: other.key,
        history,
        nowMs,
      }).series;
      const otherDep = otherSeries.firstDepletionAtMs;
      if (otherDep !== null && (otherDep <= nowMs || otherSeries.hasMeasuredDrain)) {
        const otherWhen = otherDep <= nowMs ? "now" : formatForecastWeekdayTime(otherDep);
        secondaryAlert = `${other.label} empty ${otherWhen}`;
        break;
      }
    }
  }

  return {
    providerId,
    label: provider.label,
    environmentId,
    historyInput,
    horizon,
    horizons: HORIZON_OPTIONS.filter((item) => item.windowKind === horizon.windowKind),
    windowLabel: horizon.windowKind === "sevenDay" ? "Weekly" : "5-hour",
    otherWindowHorizon: (horizon.windowKind === "sevenDay" ? FIVE_HOUR_HORIZON : SEVEN_DAY_HORIZON)
      .label,
    canSwitchWindow: hasWeekly && hasFiveHour,
    families,
    family,
    familyLabel: families.find((f) => f.key === family)?.label ?? null,
    waitingForHistory: environmentId !== null && history === null && historyError === null,
    remainingPct: series.accountCount > 0 ? series.currentRemainingPct : null,
    takeaway,
    takeawayTone,
    nextResetText: series.nextRefill
      ? `Resets in ${formatRelativeDuration(series.nextRefill.atMs - nowMs)}`
      : null,
    drainSummary:
      series.accountCount === 0
        ? null
        : series.drainRatePctPerHour >= 0.05
          ? `Using ${series.drainRatePctPerHour.toFixed(1)}% per hour · ${series.accountCount} ${series.accountCount === 1 ? "account" : "accounts"}`
          : `${series.accountCount} ${series.accountCount === 1 ? "account" : "accounts"}`,
    secondaryAlert,
    view,
  };
}

export interface BudgetLimitsPanelView {
  readonly key: string;
  readonly label: string;
  readonly periodLabel: string | null;
  readonly headlineValue: string;
  readonly headlineUnit: string;
  readonly reserveSummary: string;
  readonly takeaway: string;
  readonly takeawayTone: ForecastTone;
  readonly nextResetText: string | null;
  readonly staleUpdatedText: string | null;
  readonly burnSummary: string;
  readonly error: string | null;
  readonly view: QuotaForecastView | null;
}

export function buildBudgetLimitsPanelView(
  presentations: Presentations,
  entry: QuotaForecastBudgetEntry,
  duplicateLabels: ReadonlySet<string>,
  nowMs: number,
): BudgetLimitsPanelView {
  const { budget } = entry;
  const envLabel = presentations.get(entry.environmentId)?.entry.target.label;
  const label =
    duplicateLabels.has(budget.label) && envLabel ? `${budget.label} · ${envLabel}` : budget.label;
  const result = buildBudgetForecastSeries(budget, nowMs);
  const view = buildBudgetForecastView(budget, nowMs, result);
  const money = (value: number) => formatBudgetAmount(value, result.currency);
  const { series, nextRefill, totalRemaining, totalReserve, totalUsable } = result;
  const dep = series.firstDepletionAtMs;
  const resetsMonthly = budget.refills === undefined;
  const endDate = formatForecastDate(series.endMs);
  const takeaway =
    dep === null
      ? nextRefill?.atMs === series.endMs && resetsMonthly
        ? `Lasts until ${endDate} reset`
        : `Lasts until ${endDate}`
      : dep <= nowMs
        ? totalReserve > 0
          ? "At reserve now"
          : "Empty now"
        : `${totalReserve > 0 ? "Hits reserve" : "Empty"} ${formatForecastDate(dep)}`;
  const lastSampleTs = series.historyPoints.at(-1)?.tsMs;
  const staleUpdatedText =
    lastSampleTs !== undefined && nowMs - lastSampleTs > 6 * 3_600_000
      ? `Updated ${formatForecastDate(lastSampleTs)}`
      : null;
  return {
    key: budgetKey(entry),
    label,
    periodLabel: budget.periodLabel ?? null,
    headlineValue: money(totalReserve > 0 ? totalUsable : totalRemaining),
    headlineUnit: totalReserve > 0 ? "usable" : "left",
    reserveSummary:
      totalReserve > 0
        ? `${money(totalRemaining)} balance · ${money(totalReserve)} reserve`
        : `of ${money(result.totalCap)} cap`,
    takeaway,
    takeawayTone: dep === null ? "muted" : "danger",
    nextResetText:
      nextRefill && nextRefill.atMs > nowMs
        ? `${resetsMonthly ? "Resets" : "Refills"} in ${formatRelativeDuration(nextRefill.atMs - nowMs)}`
        : null,
    staleUpdatedText,
    burnSummary:
      result.burnRatePerDay >= 0.05
        ? `${money(result.burnRatePerDay)}/d · ${result.burnRateWindowLabel}`
        : `Idle · ${result.burnRateWindowLabel}`,
    error: budget.error ?? null,
    view,
  };
}
