import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  QuotaForecastBudgetSnapshot,
  QuotaForecastHistorySource,
  QuotaForecastProvider,
  QuotaGlobalResetPrediction,
} from "@t3tools/contracts/fork/quotaForecast";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  antigravityWindowGroup,
  displayLimitWindows,
  limitSourceFilter,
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
  createHistoryAccountCanonicalizer,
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
  type LiveForecastAccount,
  mergeHistoryPoints,
  nextPoolWindowRefill,
  SEVEN_DAY_DURATION_MS,
  SEVEN_DAY_HORIZON,
} from "./quotaForecastMath.ts";
import {
  environmentPoolSourceIds,
  poolSourceIdentity,
  poolSourceMatchesDriver,
  type QuotaForecastBudgetEntry,
  type QuotaForecastHistoryEntry,
} from "./quotaForecastQueries.ts";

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

export type ForecastTone = "default" | "muted" | "warning" | "danger";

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
  readonly series: ForecastTimeline;
  readonly yTicks: ReadonlyArray<ForecastAxisMark>;
  readonly reserve: ForecastAxisMark | null;
  readonly globalReset: GlobalResetOverlay | null;
  readonly formatRemaining: (remaining: number) => string;
  readonly formatGain: (gain: number) => string;
  readonly note: { readonly text: string; readonly tone: ForecastTone } | null;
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

function poolEnvironments(
  presentations: Presentations,
  driver?: (typeof FORECAST_PROVIDERS)[number]["driver"],
): {
  readonly primary: ReadonlyArray<EnvironmentId>;
  readonly fallbacks: ReadonlyArray<EnvironmentId>;
} {
  const candidates = [...presentations]
    .map(([environmentId, presentation]) => ({
      environmentId,
      presentation,
      priority: poolEnvironmentPriority(presentation, driver),
    }))
    .filter((candidate) => candidate.priority > 0)
    .sort((left, right) => right.priority - left.priority);

  const claimed = new Set<string>();
  const primary: EnvironmentId[] = [];
  const fallbacks: EnvironmentId[] = [];
  for (const { environmentId, presentation } of candidates) {
    const identities = environmentPoolSourceIds(presentations, environmentId, driver).map(
      (sourceId) => poolSourceIdentity(environmentId, presentation, sourceId).identity,
    );
    if (identities.some((identity) => !claimed.has(identity))) {
      primary.push(environmentId);
      for (const identity of identities) claimed.add(identity);
    } else if (identities.length > 0 && presentation.connection.phase === "connected") {
      fallbacks.push(environmentId);
    }
  }
  return { primary, fallbacks };
}

const RAW_TRANSPORT_ERROR_RE =
  /\b(?:HttpClientError|Transport error|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|WebSocket)\b|https?:\/\//i;

const displayHistoryError = (message: string, fallback: string) =>
  RAW_TRANSPORT_ERROR_RE.test(message) ? fallback : message;

function mergeEnvironmentHistories(input: {
  readonly presentations: Presentations;
  readonly driver?: (typeof FORECAST_PROVIDERS)[number]["driver"] | undefined;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly histories: ReadonlyArray<QuotaForecastHistoryEntry>;
}): {
  readonly sources: ReadonlyArray<QuotaForecastHistorySource & { readonly scopeKey: string }>;
  readonly weightSources: ReadonlyArray<
    UsageLimitSourceSnapshot & {
      readonly scopeKey: string;
      readonly environmentId: EnvironmentId;
    }
  >;
  readonly problem: string;
  readonly waitingForHistory: boolean;
} {
  const { presentations, driver, environmentIds, histories } = input;
  const byEnv = new Map(histories.map((entry) => [entry.environmentId, entry]));
  const orderedEnvIds = [...environmentIds];
  const seenEnvIds = new Set(orderedEnvIds);
  for (const entry of histories) {
    if (!seenEnvIds.has(entry.environmentId)) {
      seenEnvIds.add(entry.environmentId);
      orderedEnvIds.push(entry.environmentId);
    }
  }
  const isSelected = limitSourceFilter(presentations);
  const claimed = new Set<string>();
  const staleClaimed = new Set<string>();
  const sources: Array<QuotaForecastHistorySource & { readonly scopeKey: string }> = [];
  const weightSources: Array<
    UsageLimitSourceSnapshot & {
      readonly scopeKey: string;
      readonly environmentId: EnvironmentId;
    }
  > = [];
  const problems: string[] = [];
  const envErrors: Array<{
    readonly identities: ReadonlyArray<string>;
    readonly message: string;
  }> = [];
  const failedProblems = new Map<string, string>();
  let waitingForHistory = false;

  for (const environmentId of orderedEnvIds) {
    const presentation = presentations.get(environmentId);
    const entry = byEnv.get(environmentId) ?? { environmentId, data: null, error: null };
    if (
      presentation?.connection.phase === "connected" &&
      entry.data === null &&
      entry.error === null
    ) {
      waitingForHistory = true;
    }
    const envPrefix =
      orderedEnvIds.length > 1 && presentation?.entry.target.label
        ? `${presentation.entry.target.label} · `
        : "";
    if (entry.error) {
      const identities = presentation
        ? environmentPoolSourceIds(presentations, environmentId, driver).map(
            (sourceId) => poolSourceIdentity(environmentId, presentation, sourceId).identity,
          )
        : [];
      envErrors.push({
        identities,
        message: `${envPrefix}${displayHistoryError(entry.error, "Could not reach environment for quota history.")}`,
      });
      continue;
    }
    if (!entry.data) continue;
    for (const source of entry.data.sources) {
      const { identity, snapshot } = poolSourceIdentity(
        environmentId,
        presentation,
        source.sourceId,
      );
      if (
        claimed.has(identity) ||
        !isSelected(snapshot) ||
        !poolSourceMatchesDriver(snapshot, driver)
      ) {
        continue;
      }
      const sourceError = source.error
        ? displayHistoryError(source.error, "Could not reach quota pool.")
        : null;
      if (sourceError && source.points.length === 0) {
        if (!failedProblems.has(identity)) {
          failedProblems.set(identity, `${envPrefix}${source.label}: ${sourceError}`);
        }
        continue;
      }
      claimed.add(identity);
      failedProblems.delete(identity);
      const scopeKey = `${environmentId}:${source.sourceId}`;
      sources.push({ ...source, scopeKey });
      if (snapshot) weightSources.push({ ...snapshot, scopeKey, environmentId });
      if (sourceError) problems.push(`${envPrefix}${source.label}: ${sourceError}`);
    }
  }
  for (const environmentId of orderedEnvIds) {
    const entry = byEnv.get(environmentId);
    if (!entry?.error || !entry.data) continue;
    const presentation = presentations.get(environmentId);
    for (const source of entry.data.sources) {
      const { identity, snapshot } = poolSourceIdentity(
        environmentId,
        presentation,
        source.sourceId,
      );
      if (
        claimed.has(identity) ||
        staleClaimed.has(identity) ||
        !isSelected(snapshot) ||
        !poolSourceMatchesDriver(snapshot, driver) ||
        (source.error && source.points.length === 0)
      ) {
        continue;
      }
      staleClaimed.add(identity);
      const scopeKey = `${environmentId}:${source.sourceId}`;
      sources.push({ ...source, scopeKey });
      if (snapshot) weightSources.push({ ...snapshot, scopeKey, environmentId });
    }
  }
  for (const envError of envErrors) {
    if (
      envError.identities.length === 0 ||
      envError.identities.some((identity) => !claimed.has(identity))
    ) {
      problems.push(envError.message);
    }
  }
  for (const message of failedProblems.values()) problems.push(message);

  return {
    sources,
    weightSources,
    problem: problems.join(" · "),
    waitingForHistory,
  };
}
const remainingTone = (remainingPct: number, low = remainingPct <= 10): ForecastTone =>
  remainingPct === 0 ? "danger" : low ? "warning" : "default";

const POOL_Y_TICKS = [0, 25, 50, 75, 100].map((value) => ({ value, label: `${value}%` }));

function buildPoolForecastSeries(input: {
  readonly presentations: Presentations;
  readonly liveAccounts: ReadonlyArray<LiveForecastAccount>;
  readonly provider: (typeof FORECAST_PROVIDERS)[number];
  readonly horizon: (typeof HORIZON_OPTIONS)[number];
  readonly family: string | undefined;
  readonly mergedHistory: ReturnType<typeof mergeEnvironmentHistories>;
  readonly nowMs: number;
}) {
  const { presentations, liveAccounts, provider, horizon, family, mergedHistory, nowMs } = input;
  const { windowKind } = horizon;
  const windowDurationMs =
    windowKind === "sevenDay" ? SEVEN_DAY_DURATION_MS : FIVE_HOUR_DURATION_MS;
  const canonicalIdFor = createHistoryAccountCanonicalizer(
    presentations,
    mergedHistory.weightSources,
  );
  const historyPoints = mergeHistoryPoints(mergedHistory.sources, canonicalIdFor, {
    windowKind,
    family,
    startMs: nowMs - horizon.lookbackMs,
    endMs: nowMs + 60_000,
  });
  return {
    windowDurationMs,
    series: buildForecastSeries({
      nowMs,
      lookbackMs: horizon.lookbackMs,
      horizonMs: horizon.horizonMs,
      windowDurationMs,
      liveAccounts,
      historyPoints,
      historyWeights: collectHistoryWeights(mergedHistory.weightSources, windowKind, {
        presentations,
        historyPoints,
        provider: provider.id,
        family,
      }),
      provider: provider.id,
      windowKind,
      family,
    }),
  };
}

const invertPercentPoint = <T extends { readonly remaining: number }>(point: T): T => ({
  ...point,
  remaining: Math.max(0, Math.min(100, 100 - point.remaining)),
});

function buildPoolForecastView(input: {
  readonly provider: (typeof FORECAST_PROVIDERS)[number];
  readonly hasPoolEnvironment: boolean;
  readonly problem: string;
  readonly globalResetPrediction?: QuotaGlobalResetPrediction | null;
  readonly prebuilt: ReturnType<typeof buildPoolForecastSeries>;
  readonly showUsed?: boolean | undefined;
}): QuotaForecastView | null {
  const {
    provider,
    hasPoolEnvironment,
    problem,
    globalResetPrediction = null,
    prebuilt,
    showUsed = false,
  } = input;
  const { series, windowDurationMs } = prebuilt;
  if (series.accountCount === 0) return null;

  const { hasMeasuredDrain } = series;
  const hasHistory = series.historyPoints.length > 0;
  const rawGlobalReset =
    provider.id === "claude" || provider.id === "codex"
      ? buildGlobalResetOverlay(
          series,
          series.drainRatePctPerHour,
          globalResetPrediction,
          windowDurationMs,
        )
      : null;
  const plottedSeries: ForecastTimeline = showUsed
    ? {
        ...series,
        historyPoints: series.historyPoints.map(invertPercentPoint),
        forecastPoints: series.forecastPoints.map(invertPercentPoint),
      }
    : series;
  const globalReset: GlobalResetOverlay | null =
    rawGlobalReset !== null && showUsed
      ? {
          ...rawGlobalReset,
          postResetPoints: rawGlobalReset.postResetPoints.map(invertPercentPoint),
        }
      : rawGlobalReset;
  return {
    label: provider.label,
    warning: null,
    series: plottedSeries,
    yTicks: POOL_Y_TICKS,
    reserve: null,
    globalReset,
    formatRemaining: (pct) =>
      `${showUsed ? 100 - Math.round(100 - pct) : Math.round(pct)}% ${showUsed ? "used" : "left"}`,
    formatGain: (pct) => (showUsed ? `+${Math.round(pct)}% restored` : `+${Math.round(pct)}%`),
    note: problem
      ? { text: problem, tone: "warning" }
      : hasMeasuredDrain
        ? null
        : {
            text: !hasPoolEnvironment
              ? "Add a quota pool source in Settings to record history for drain rate calculations."
              : hasHistory
                ? "Not enough recent history snapshots yet to measure drain rate."
                : "No recorded history snapshots in this window yet. Showing live projection.",
            tone: "muted",
          },
  };
}

function buildBudgetForecastView(
  budget: QuotaForecastBudgetSnapshot,
  nowMs: number,
  prebuilt?: ReturnType<typeof buildBudgetForecastSeries>,
): {
  readonly view: QuotaForecastView;
  readonly accounts: ReadonlyArray<ForecastAccountRow>;
} | null {
  const result = prebuilt ?? buildBudgetForecastSeries(budget, nowMs);
  if (result.accounts.length === 0) return null;
  const { series, totalReserve } = result;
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
    view: {
      label: budget.label,
      warning:
        budget.billingEnabled === false ? "Billing is currently disabled on this project." : null,
      series,
      yTicks: ticks.map((value) => ({ value, label: money(value, tickDecimals) })),
      reserve:
        totalReserve > 0 ? { value: totalReserve, label: `${money(totalReserve)} reserve` } : null,
      globalReset: null,
      formatRemaining: (amount) => `${money(amount)} left`,
      formatGain: (amount) => `+${money(amount)}`,
      note: budget.error ? { text: budget.error, tone: "warning" } : null,
    },
    accounts: result.accounts.map((account) => {
      const { remainingPct, reserve, cap } = account;
      return {
        id: account.id,
        label: account.label,
        active: account.active,
        detail: [
          `${money(account.spent)} / ${money(cap)} cap`,
          ...(reserve > 0 ? [`${money(reserve)} reserve`] : []),
          ...(account.rotateAt === undefined ? [] : [`switches at ${money(account.rotateAt)}`]),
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

function pickGlobalResetPrediction(
  predictions: ReadonlyArray<QuotaGlobalResetPrediction>,
  provider: QuotaForecastProvider,
  enabled: boolean,
): QuotaGlobalResetPrediction | null {
  if (!enabled || (provider !== "claude" && provider !== "codex")) return null;
  return predictions.find((item) => item.provider === provider) ?? null;
}

export interface ProviderLimitsPanelView {
  readonly providerId: QuotaForecastProvider;
  readonly label: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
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

export type ProviderLimitsQuery = ReturnType<typeof selectProviderLimitsQuery>;

export function selectProviderLimitsQuery(input: {
  readonly presentations: Presentations;
  readonly pool: LimitPool | undefined;
  readonly providerId: QuotaForecastProvider;
  readonly preferences: QuotaForecastPreferences;
  readonly expanded: boolean;
  readonly familyOverride?: string | undefined;
  readonly nowMs: number;
}) {
  const { presentations, pool, providerId, preferences, expanded, familyOverride, nowMs } = input;
  const provider =
    FORECAST_PROVIDERS.find((item) => item.id === providerId) ?? FORECAST_PROVIDERS[0]!;
  const families =
    providerId === "agy" ? discoverAntigravityFamilies(pool?.accounts ?? [], []) : [];
  const matchedOverride =
    providerId === "agy" && familyOverride !== undefined
      ? families.find((f) => f.key === familyOverride)?.key
      : undefined;
  const familyMissing =
    providerId === "agy" && familyOverride !== undefined && matchedOverride === undefined;
  const pools = familyMissing
    ? { primary: [], fallbacks: [] }
    : poolEnvironments(presentations, provider.driver);
  const family =
    providerId !== "agy" || familyMissing
      ? undefined
      : (matchedOverride ??
        (expanded
          ? (families.find((f) => f.key === preferences.family)?.key ?? families[0]?.key)
          : (families.find((f) => f.key === "gemini")?.key ?? families[0]?.key)));
  const weeklyAccounts = familyMissing
    ? []
    : extractLiveForecastAccounts(pool, providerId, "sevenDay", family, nowMs);
  const fiveHourAccounts = familyMissing
    ? []
    : extractLiveForecastAccounts(pool, providerId, "fiveHour", family, nowMs);
  const hasWeekly = weeklyAccounts.length > 0;
  const hasFiveHour = fiveHourAccounts.length > 0;
  const savedHorizon = preferences.providerHorizons[providerId] ?? preferences.horizon;
  const preferred = expanded && savedHorizon ? HORIZON_BY_LABEL[savedHorizon] : SEVEN_DAY_HORIZON;
  const horizon =
    preferred.windowKind === "sevenDay" && !hasWeekly && hasFiveHour
      ? FIVE_HOUR_HORIZON
      : preferred.windowKind === "fiveHour" && !hasFiveHour && hasWeekly
        ? SEVEN_DAY_HORIZON
        : preferred;
  const needsSecondaryWeeklyLookback =
    providerId === "agy" &&
    horizon.lookbackMs < SEVEN_DAY_HORIZON.lookbackMs &&
    families.some(
      (other) =>
        (other.key !== family || horizon.windowKind !== "sevenDay") &&
        extractLiveForecastAccounts(pool, providerId, "sevenDay", other.key, nowMs).length > 0,
    );
  const historyLookbackMs = needsSecondaryWeeklyLookback
    ? Math.max(horizon.lookbackMs, SEVEN_DAY_HORIZON.lookbackMs)
    : horizon.lookbackMs;
  return {
    provider,
    pool,
    expanded,
    globalResetsEnabled: preferences.globalResetsEnabled,
    environmentIds: pools.primary,
    fallbackEnvironmentIds: pools.fallbacks,
    coverageEnvironmentIds: [...presentations.keys()].sort(),
    families,
    family,
    familyMissing,
    hasWeekly,
    hasFiveHour,
    horizon,
    liveAccounts: horizon.windowKind === "sevenDay" ? weeklyAccounts : fiveHourAccounts,
    historyInput: {
      lookbackSeconds: Math.round(historyLookbackMs / 1000),
      stepSeconds: needsSecondaryWeeklyLookback
        ? Math.max(horizon.stepSeconds, 300)
        : horizon.stepSeconds,
    },
  };
}

export function buildProviderLimitsPanelView(input: {
  readonly presentations: Presentations;
  readonly query: ProviderLimitsQuery;
  readonly histories: ReadonlyArray<QuotaForecastHistoryEntry>;
  readonly globalResets?: ReadonlyArray<QuotaGlobalResetPrediction>;
  readonly showUsed?: boolean | undefined;
  readonly nowMs: number;
}): ProviderLimitsPanelView {
  const { presentations, query, histories, globalResets = [], showUsed = false, nowMs } = input;
  const {
    provider,
    pool,
    globalResetsEnabled,
    environmentIds,
    families,
    family,
    familyMissing,
    hasWeekly,
    hasFiveHour,
    horizon,
    liveAccounts,
    historyInput,
  } = query;
  if (familyMissing) {
    return {
      providerId: provider.id,
      label: provider.label,
      environmentIds: [],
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
  const mergedHistory = mergeEnvironmentHistories({
    presentations,
    driver: provider.driver,
    environmentIds,
    histories,
  });
  const prebuilt = buildPoolForecastSeries({
    presentations,
    liveAccounts,
    provider,
    horizon,
    family,
    mergedHistory,
    nowMs,
  });
  const globalResetPrediction = pickGlobalResetPrediction(
    globalResets,
    provider.id,
    globalResetsEnabled,
  );
  const view = buildPoolForecastView({
    provider,
    hasPoolEnvironment: environmentIds.length > 0,
    problem: mergedHistory.problem,
    globalResetPrediction,
    prebuilt,
    showUsed,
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
    ? showUsed
      ? "At limit now"
      : "Empty now"
    : !series.hasMeasuredDrain
      ? null
      : dep === null
        ? `Lasts ${horizon.label}`
        : resetBeforeDepletion
          ? `${showUsed ? "Hits limit" : "Empty"} ${when} without reset`
          : `${showUsed ? "Hits limit" : "Empty"} ${when}`;
  const takeawayTone: ForecastTone =
    takeaway === null || dep === null ? "muted" : resetBeforeDepletion ? "warning" : "danger";

  let secondaryAlert: string | null = null;
  if (provider.id === "agy" && families.length > 0) {
    let earliest: {
      readonly key: string;
      readonly label: string;
      readonly windowLabel: string;
      readonly atMs: number;
    } | null = null;
    for (const other of families) {
      for (const checkHorizon of [SEVEN_DAY_HORIZON, FIVE_HOUR_HORIZON]) {
        if (other.key === family && checkHorizon.windowKind === horizon.windowKind) continue;
        const otherLive = extractLiveForecastAccounts(
          pool,
          provider.id,
          checkHorizon.windowKind,
          other.key,
          nowMs,
        );
        if (otherLive.length === 0) continue;
        const otherSeries = buildPoolForecastSeries({
          presentations,
          liveAccounts: otherLive,
          provider,
          horizon: checkHorizon,
          family: other.key,
          mergedHistory,
          nowMs,
        }).series;
        const otherDep = otherSeries.firstDepletionAtMs;
        if (otherDep !== null && (otherDep <= nowMs || otherSeries.hasMeasuredDrain)) {
          if (earliest === null || otherDep < earliest.atMs) {
            earliest = {
              key: other.key,
              label: other.label,
              windowLabel: checkHorizon.windowKind === "fiveHour" ? "5-hour" : "weekly",
              atMs: otherDep,
            };
          }
        }
      }
    }
    if (earliest !== null) {
      const otherWhen = earliest.atMs <= nowMs ? "now" : formatForecastWeekdayTime(earliest.atMs);
      const limitVerb = showUsed ? (otherWhen === "now" ? "at limit" : "hits limit") : "empty";
      secondaryAlert =
        earliest.key === family
          ? `${earliest.windowLabel === "5-hour" ? "5-hour" : "Weekly"} ${limitVerb} ${otherWhen}`
          : `${earliest.label} (${earliest.windowLabel}) ${limitVerb} ${otherWhen}`;
    }
  }

  const poolRefill = nextPoolWindowRefill(pool, provider.id, horizon.windowKind, family, nowMs);
  const nextResetText =
    poolRefill !== null
      ? poolRefill.restoresPercent > 0
        ? `${showUsed ? "Restores" : "Resets"} +${poolRefill.restoresPercent}% in ${formatRelativeDuration(poolRefill.at - nowMs)}`
        : `Resets in ${formatRelativeDuration(poolRefill.at - nowMs)}`
      : series.nextRefill
        ? `Resets in ${formatRelativeDuration(series.nextRefill.atMs - nowMs)}`
        : null;

  return {
    providerId: provider.id,
    label: provider.label,
    environmentIds,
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
    waitingForHistory: mergedHistory.waitingForHistory,
    remainingPct: series.accountCount > 0 ? series.currentRemainingPct : null,
    takeaway,
    takeawayTone,
    nextResetText,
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
  readonly accounts: ReadonlyArray<ForecastAccountRow>;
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
  const built = buildBudgetForecastView(budget, nowMs, result);
  const money = (value: number) => formatBudgetAmount(value, result.currency);
  const { series, nextRefill, totalRemaining, totalReserve, totalUsable } = result;
  const heldReserve = Math.min(
    totalReserve,
    result.accounts.reduce((sum, acct) => sum + Math.min(acct.remaining, acct.reserve), 0),
  );
  const heldReserveLabel = money(heldReserve);
  const configuredReserveLabel = money(totalReserve);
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
      ? `Updated\u00A0${formatForecastDate(lastSampleTs).replaceAll(" ", "\u00A0")}`
      : null;
  const nextResetAmount =
    nextRefill !== null && (nextRefill.amount > 0.05 || !resetsMonthly)
      ? `+${money(nextRefill.amount)}`
      : null;
  const nextResetText =
    nextRefill === null
      ? null
      : nextRefill.atMs > nowMs
        ? `${resetsMonthly ? "Resets" : "Refills"}${nextResetAmount ? ` ${nextResetAmount}` : ""} in ${formatRelativeDuration(nextRefill.atMs - nowMs)}`
        : resetsMonthly
          ? nextResetAmount
            ? `Resetting ${nextResetAmount}...`
            : "Resetting..."
          : `Refill ${nextResetAmount} due now`;
  return {
    key: budgetKey(entry),
    label,
    periodLabel: budget.periodLabel ?? null,
    headlineValue: money(totalReserve > 0 ? totalUsable : totalRemaining),
    headlineUnit: totalReserve > 0 ? "usable" : "left",
    reserveSummary:
      totalReserve > 0
        ? heldReserveLabel === configuredReserveLabel
          ? `${money(totalRemaining)} balance · ${configuredReserveLabel} reserve`
          : `${money(totalRemaining)} balance · ${heldReserveLabel} of ${configuredReserveLabel} reserve`
        : `of ${money(result.totalCap)} cap`,
    takeaway,
    takeawayTone: dep === null ? "muted" : "danger",
    nextResetText,
    staleUpdatedText,
    burnSummary:
      result.burnRatePerDay >= 0.05
        ? `${money(result.burnRatePerDay)}/d · ${result.burnRateWindowLabel}`
        : `Idle · ${result.burnRateWindowLabel}`,
    error: budget.error ?? null,
    accounts: built?.accounts ?? [],
    view: built?.view ?? null,
  };
}
