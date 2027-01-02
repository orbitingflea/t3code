import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  QuotaForecastHistoryPoint,
  QuotaForecastHistorySource,
  QuotaForecastProvider,
  QuotaGlobalResetKind,
  QuotaGlobalResetPrediction,
  QuotaGlobalResetProvider,
} from "@t3tools/contracts/fork/quotaForecast";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageLimits,
  UsageLimitQuotaWeights,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import {
  antigravityWindowGroup,
  hubIdentity,
  hubRowKey,
  type LimitAccount,
  limitAccountKeyResolver,
  limitSourceFilter,
  type LimitPool,
  type LimitPoolWindow,
  type LimitPresentations,
  limitsNotice,
  nativeRowKey,
  nextPoolRefill,
  providersWithLimits,
  resolvePoolWindowWeights,
} from "@t3tools/shared/usageLimits";
import { interpolateTimelineAt } from "./quotaForecastChart.ts";

type ForecastWindowKind = "fiveHour" | "sevenDay";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const FIVE_HOUR_DURATION_MS = 5 * HOUR_MS;
export const SEVEN_DAY_DURATION_MS = 7 * DAY_MS;

export const FIVE_HOUR_HORIZON = {
  windowKind: "fiveHour",
  label: "5h",
  lookbackMs: FIVE_HOUR_DURATION_MS,
  horizonMs: FIVE_HOUR_DURATION_MS,
  stepSeconds: 60,
} as const;
export const SEVEN_DAY_HORIZON = {
  windowKind: "sevenDay",
  label: "7d",
  lookbackMs: 2 * DAY_MS,
  horizonMs: SEVEN_DAY_DURATION_MS,
  stepSeconds: 1_800,
} as const;

export const HORIZON_BY_LABEL = {
  "5h": FIVE_HOUR_HORIZON,
  "24h": {
    windowKind: "fiveHour",
    label: "24h",
    lookbackMs: 12 * HOUR_MS,
    horizonMs: DAY_MS,
    stepSeconds: 300,
  },
  "3d": {
    windowKind: "sevenDay",
    label: "3d",
    lookbackMs: DAY_MS,
    horizonMs: 3 * DAY_MS,
    stepSeconds: 900,
  },
  "7d": SEVEN_DAY_HORIZON,
  "14d": { ...SEVEN_DAY_HORIZON, label: "14d", horizonMs: 14 * DAY_MS },
} as const;

export const HORIZON_OPTIONS = Object.values(HORIZON_BY_LABEL);

export const FORECAST_PROVIDERS: ReadonlyArray<{
  readonly id: QuotaForecastProvider;
  readonly driver: ServerProvider["driver"];
  readonly label: string;
}> = [
  { id: "claude", driver: ProviderDriverKind.make("claudeAgent"), label: "Claude" },
  { id: "codex", driver: ProviderDriverKind.make("codex"), label: "Codex" },
  { id: "agy", driver: ProviderDriverKind.make("antigravity"), label: "Antigravity" },
];

export interface LiveForecastAccount {
  readonly id: string;
  readonly label: string;
  readonly plan: string | undefined;
  readonly weight: number;
  readonly usedFraction: number;
  readonly resetsAtMs: number | null;
  readonly nextResetRemaining?: number;
  readonly followingResetAtMs?: number;
}

export interface ResetStepEvent {
  readonly accountId: string;
  readonly accountLabel: string;
  readonly gain: number;
}

export interface ForecastTimelinePoint {
  readonly tsMs: number;
  readonly remaining: number;
  readonly phase: "history" | "forecast";
  readonly resetEvents?: ReadonlyArray<ResetStepEvent>;
}

export interface ForecastTimeline {
  readonly historyPoints: ReadonlyArray<ForecastTimelinePoint>;
  readonly forecastPoints: ReadonlyArray<ForecastTimelinePoint>;
  readonly firstDepletionAtMs: number | null;
  readonly startMs: number;
  readonly nowMs: number;
  readonly endMs: number;
}

interface NextRefillInfo {
  readonly atMs: number;
  readonly gainPct: number;
  readonly accountLabels: ReadonlyArray<string>;
}

interface ForecastSeriesResult extends ForecastTimeline {
  readonly currentRemainingPct: number | null;
  readonly equivalentAccounts: number;
  readonly accountCount: number;
  readonly drainRatePctPerHour: number;
  readonly hasMeasuredDrain: boolean;
  readonly nextRefill: NextRefillInfo | null;
  readonly accounts: ReadonlyArray<LiveForecastAccount>;
}

export interface GlobalResetOverlay {
  readonly provider: QuotaGlobalResetProvider;
  readonly kind: QuotaGlobalResetKind;
  readonly predictedAtMs: number;
  readonly resetType?: string;
  readonly summary?: string;
  readonly sourceUrl?: string;
  readonly trackerName: string;
  readonly trackerUrl: string;
  readonly postResetPoints: ReadonlyArray<ForecastTimelinePoint>;
}

export interface AntigravityFamilyOption {
  readonly key: string;
  readonly label: string;
}

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);

const positiveWeight = (weight: number | undefined) =>
  typeof weight === "number" && Number.isFinite(weight) && weight > 0 ? weight : 1;

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatAntigravityFamilyLabel(key: string): string {
  switch (key.toLowerCase()) {
    case "gemini":
      return "Gemini";
    case "3p":
      return "Claude & GPT";
    case "agy":
      return "Antigravity";
    default:
      return key.charAt(0).toUpperCase() + key.slice(1);
  }
}

function familySortRank(key: string): number {
  const lower = key.toLowerCase();
  if (lower === "gemini" || lower.startsWith("gemini-")) return 0;
  if (lower === "3p" || lower.startsWith("3p-")) return 1;
  if (lower === "agy") return 2;
  return 3;
}

function poolWindowsForForecast(
  pool: LimitPool,
  provider: QuotaForecastProvider,
  windowKind: ForecastWindowKind,
  family: string | undefined,
): ReadonlyArray<LimitPoolWindow> {
  const targetKind = windowKind === "fiveHour" ? "session" : "weekly";
  if (provider === "claude") {
    const id = windowKind === "fiveHour" ? "five_hour" : "seven_day";
    const match =
      pool.windows.find((w) => w.kind === targetKind && w.id === id) ??
      pool.windows.find((w) => w.kind === targetKind && !w.id.startsWith("seven_day_"));
    return match ? [match] : [];
  }
  if (provider === "codex") {
    const match = pool.windows.find((w) => w.kind === targetKind && w.id !== "individual");
    return match ? [match] : [];
  }
  const normalizedFamily = family?.toLowerCase();
  const matching = pool.windows.filter((w) => {
    if (w.kind !== targetKind) return false;
    if (!normalizedFamily) return true;
    const sample = w.members[0]?.window;
    return sample ? antigravityWindowGroup(sample).key.toLowerCase() === normalizedFamily : false;
  });
  return normalizedFamily ? matching : matching.slice(0, 1);
}

export function nextPoolWindowRefill(
  pool: LimitPool | undefined,
  provider: QuotaForecastProvider,
  windowKind: ForecastWindowKind,
  family: string | undefined,
  nowMs: number,
): { readonly at: number; readonly restoresPercent: number } | null {
  if (!pool) return null;
  const windows = poolWindowsForForecast(pool, provider, windowKind, family);
  if (windows.length === 0) return null;
  if (windows.length === 1) {
    const refill = nextPoolRefill(windows[0]!, nowMs, { allowRoundedZero: true });
    return refill ? { at: refill.at, restoresPercent: refill.restoresPercent } : null;
  }
  const seen = new Set<string>();
  const members: LimitPoolWindow["members"][number][] = [];
  const resets: LimitPoolWindow["resets"][number][] = [];
  for (const win of windows) {
    const keptKeys = new Set<string>();
    for (const member of win.members) {
      if (seen.has(member.account.key)) continue;
      seen.add(member.account.key);
      keptKeys.add(member.account.key);
      members.push(member);
    }
    for (const reset of win.resets) {
      if (keptKeys.has(reset.member.account.key)) resets.push(reset);
    }
  }
  resets.sort((left, right) => left.at - right.at);
  const refill = nextPoolRefill({ members, resets }, nowMs, { allowRoundedZero: true });
  return refill ? { at: refill.at, restoresPercent: refill.restoresPercent } : null;
}

export function extractLiveForecastAccounts(
  pool: LimitPool | undefined,
  provider: QuotaForecastProvider,
  windowKind: ForecastWindowKind,
  family: string | undefined,
  nowMs: number,
): ReadonlyArray<LiveForecastAccount> {
  if (!pool) return [];
  const seen = new Set<string>();
  const rows: LiveForecastAccount[] = [];
  for (const poolWin of poolWindowsForForecast(pool, provider, windowKind, family)) {
    for (const member of poolWin.members) {
      const { account, window: win } = member;
      if (account.limits.unavailable || seen.has(account.key)) continue;
      seen.add(account.key);
      const resetsAtMs = parseIsoMs(win.resetsAt);
      const expired = resetsAtMs !== null && resetsAtMs <= nowMs;
      const nextResetRemaining =
        !expired && win.usedPercent >= 100 && member.refillPercent > 0 && member.refillPercent < 100
          ? clamp01(member.refillPercent / 100)
          : undefined;
      const rawResetMs =
        nextResetRemaining !== undefined
          ? parseIsoMs(
              account.limits.windows.find(
                (reported) => reported.kind === win.kind && reported.id === win.id,
              )?.resetsAt,
            )
          : null;
      const followingResetAtMs =
        rawResetMs !== null && resetsAtMs !== null && rawResetMs > resetsAtMs
          ? rawResetMs
          : undefined;
      rows.push({
        id: account.key,
        label: account.displayName?.trim() || account.email?.trim() || account.key,
        plan: account.plan,
        weight: positiveWeight(member.weight),
        usedFraction: clamp01(win.usedPercent / 100),
        resetsAtMs: expired ? null : resetsAtMs,
        ...(nextResetRemaining !== undefined ? { nextResetRemaining } : {}),
        ...(followingResetAtMs !== undefined ? { followingResetAtMs } : {}),
      });
    }
  }
  return rows.sort((left, right) => {
    const leftReset = left.resetsAtMs ?? Number.POSITIVE_INFINITY;
    const rightReset = right.resetsAtMs ?? Number.POSITIVE_INFINITY;
    return (
      leftReset - rightReset ||
      right.usedFraction - left.usedFraction ||
      left.label.localeCompare(right.label)
    );
  });
}

export function discoverAntigravityFamilies(
  accounts: ReadonlyArray<LimitAccount>,
  historySources: ReadonlyArray<QuotaForecastHistorySource>,
): ReadonlyArray<AntigravityFamilyOption> {
  const keys = new Set<string>();
  for (const account of accounts) {
    if (account.driver !== "antigravity" || account.limits.unavailable) continue;
    for (const win of account.limits.windows) {
      if (win.kind !== "session" && win.kind !== "weekly") continue;
      const key = antigravityWindowGroup(win).key.toLowerCase();
      if (key) keys.add(key);
    }
  }
  for (const source of historySources) {
    for (const point of source.points) {
      for (const account of point.accounts) {
        if (account.provider !== "agy" || account.disabled) continue;
        for (const key of Object.keys(account.families)) {
          const normalized = key.trim().toLowerCase();
          if (normalized) keys.add(normalized);
        }
      }
    }
  }
  return [...keys]
    .sort((a, b) => familySortRank(a) - familySortRank(b) || a.localeCompare(b))
    .map((key) => ({ key, label: formatAntigravityFamilyLabel(key) }));
}

type ScopedUsageLimitSource = UsageLimitSourceSnapshot & {
  readonly scopeKey?: string;
  readonly environmentId?: EnvironmentId;
};

type HistoryAccountCanonicalizer = (
  scopedAccountId: string,
  provider?: QuotaForecastProvider,
  sourcePrefix?: string,
  accountId?: string,
) => string;

const driverForForecastProvider = (
  provider: QuotaForecastProvider | undefined,
): ServerProvider["driver"] | undefined =>
  provider ? FORECAST_PROVIDERS.find((item) => item.id === provider)?.driver : undefined;

const sourceAccountKey = (
  resolveKey: ReturnType<typeof limitAccountKeyResolver>,
  source: ScopedUsageLimitSource,
  account: UsageLimitSourceAccount,
): string => {
  if (source.environmentId !== undefined) {
    return hubRowKey(resolveKey, source.environmentId, source, account);
  }
  const resolved = resolveKey(account);
  if (resolved) return resolved;
  const identity = hubIdentity(undefined, source);
  const prefix = identity === source.id ? (source.scopeKey ?? source.id) : identity;
  return `${prefix}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
};

export function createHistoryAccountCanonicalizer(
  presentations: LimitPresentations | undefined,
  sources: ReadonlyArray<ScopedUsageLimitSource>,
): HistoryAccountCanonicalizer {
  const resolveKey = limitAccountKeyResolver(presentations ?? new Map(), sources);
  const byScopedDriverKey = new Map<string, string>();
  const byScopedKey = new Map<string, string | null>();
  const byHubDriverKey = new Map<string, string>();
  const hubIdentityByPrefix = new Map<string, string>();

  const registerSource = (source: ScopedUsageLimitSource) => {
    const prefix = source.scopeKey ?? source.id;
    const identity = hubIdentity(source.environmentId, source);
    const effectiveIdentity =
      source.environmentId === undefined && identity === source.id ? prefix : identity;
    if (effectiveIdentity !== prefix) {
      hubIdentityByPrefix.set(prefix, effectiveIdentity);
    }
    for (const account of source.accounts) {
      const canonical = sourceAccountKey(resolveKey, source, account);
      const scopedKey = `${prefix}:${account.id}`;
      byScopedDriverKey.set(`${scopedKey}\0${account.driver}`, canonical);
      byHubDriverKey.set(`${effectiveIdentity}\0${account.driver}\0${account.id}`, canonical);
      const existing = byScopedKey.get(scopedKey);
      if (existing === undefined) {
        byScopedKey.set(scopedKey, canonical);
      } else if (existing !== canonical) {
        byScopedKey.set(scopedKey, null);
      }
    }
  };

  const isSelected = limitSourceFilter(presentations ?? new Map());
  for (const [environmentId, presentation] of presentations ?? []) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (!isSelected(source)) continue;
      registerSource({ ...source, environmentId, scopeKey: `${environmentId}:${source.id}` });
    }
  }
  for (const source of sources) {
    registerSource(source);
  }

  return (scopedAccountId, provider, sourcePrefix, accountId) => {
    if (provider !== undefined) {
      const driver = driverForForecastProvider(provider);
      if (driver) {
        const direct = byScopedDriverKey.get(`${scopedAccountId}\0${driver}`);
        if (direct !== undefined) return direct;
        if (sourcePrefix !== undefined && accountId !== undefined) {
          const hub = hubIdentityByPrefix.get(sourcePrefix);
          if (hub !== undefined) {
            return byHubDriverKey.get(`${hub}\0${driver}\0${accountId}`) ?? `${hub}:${accountId}`;
          }
        }
      }
      return scopedAccountId;
    }
    return byScopedKey.get(scopedAccountId) ?? scopedAccountId;
  };
}

const isHealthyHistoryAccount = (account: QuotaForecastHistoryPoint["accounts"][number]) =>
  !account.disabled && account.health !== "error" && account.health !== "needs_login";

const historyAccountRank = (
  account: QuotaForecastHistoryPoint["accounts"][number],
  selection?: { readonly windowKind: ForecastWindowKind; readonly family?: string | undefined },
): number => {
  if (!isHealthyHistoryAccount(account)) return 0;
  if (
    !selection ||
    historyWindowForAccount(account, selection.windowKind, selection.family) !== undefined
  ) {
    return 2;
  }
  return 1;
};

const historyPointInRange = (
  bucketTsSeconds: number,
  selection?: {
    readonly startMs?: number | undefined;
    readonly endMs?: number | undefined;
  },
): boolean => {
  const tsMs = bucketTsSeconds * 1000;
  if (!Number.isFinite(tsMs)) return false;
  if (selection?.startMs !== undefined && tsMs < selection.startMs) return false;
  if (selection?.endMs !== undefined && tsMs > selection.endMs) return false;
  return true;
};

export function mergeHistoryPoints(
  sources: ReadonlyArray<QuotaForecastHistorySource & { readonly scopeKey?: string }>,
  canonicalIdFor?: HistoryAccountCanonicalizer,
  selection?: {
    readonly windowKind: ForecastWindowKind;
    readonly family?: string | undefined;
    readonly startMs?: number | undefined;
    readonly endMs?: number | undefined;
  },
): ReadonlyArray<QuotaForecastHistoryPoint> {
  const statsByKey = new Map<
    string,
    Map<number, { usableCount: number; latestTs: number; anyHealthy: boolean }>
  >();
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex]!;
    const prefix = source.scopeKey ?? source.sourceId;
    for (const point of source.points) {
      if (!Number.isFinite(point.ts)) continue;
      const bucketTs = Math.round(point.ts);
      if (!historyPointInRange(bucketTs, selection)) continue;
      for (const acct of point.accounts) {
        const scopedKey = `${prefix}:${acct.id}`;
        const key = canonicalIdFor
          ? canonicalIdFor(scopedKey, acct.provider, prefix, acct.id)
          : scopedKey;
        const providerKey = `${acct.provider}\0${key}`;
        const perSource = statsByKey.get(providerKey) ?? new Map();
        statsByKey.set(providerKey, perSource);
        const stat = perSource.get(sourceIndex) ?? {
          usableCount: 0,
          latestTs: Number.NEGATIVE_INFINITY,
          anyHealthy: false,
        };
        if (isHealthyHistoryAccount(acct)) {
          stat.anyHealthy = true;
          if (
            !selection ||
            historyWindowForAccount(acct, selection.windowKind, selection.family) !== undefined
          ) {
            stat.usableCount += 1;
            if (bucketTs > stat.latestTs) stat.latestTs = bucketTs;
          }
        }
        perSource.set(sourceIndex, stat);
      }
    }
  }
  const ownerByKey = new Map<string, number>();
  for (const [providerKey, perSource] of statsByKey) {
    let bestIndex = -1;
    let best = { usableCount: -1, latestTs: Number.NEGATIVE_INFINITY, anyHealthy: false };
    for (const [sourceIndex, stat] of perSource) {
      if (
        bestIndex === -1 ||
        stat.usableCount > best.usableCount ||
        (stat.usableCount === best.usableCount &&
          (stat.latestTs > best.latestTs ||
            (stat.latestTs === best.latestTs && stat.anyHealthy && !best.anyHealthy)))
      ) {
        bestIndex = sourceIndex;
        best = stat;
      }
    }
    if (bestIndex !== -1) ownerByKey.set(providerKey, bestIndex);
  }
  const byTs = new Map<number, Map<string, QuotaForecastHistoryPoint["accounts"][number]>>();
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex]!;
    const prefix = source.scopeKey ?? source.sourceId;
    for (const point of source.points) {
      if (!Number.isFinite(point.ts)) continue;
      const bucketTs = Math.round(point.ts);
      if (!historyPointInRange(bucketTs, selection)) continue;
      const accountsMap = byTs.get(bucketTs) ?? new Map();
      for (const acct of point.accounts) {
        const scopedKey = `${prefix}:${acct.id}`;
        const key = canonicalIdFor
          ? canonicalIdFor(scopedKey, acct.provider, prefix, acct.id)
          : scopedKey;
        const providerKey = `${acct.provider}\0${key}`;
        if (ownerByKey.get(providerKey) !== sourceIndex) continue;
        const existing = accountsMap.get(providerKey);
        if (
          !existing ||
          historyAccountRank(acct, selection) > historyAccountRank(existing, selection)
        ) {
          accountsMap.set(providerKey, { ...acct, id: key });
        }
      }
      if (accountsMap.size > 0) byTs.set(bucketTs, accountsMap);
    }
  }
  return [...byTs.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, accountsMap]) => ({ ts, accounts: [...accountsMap.values()] }));
}

function usageLimitsHasWindow(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits | undefined,
  windowKind: ForecastWindowKind,
  family: string | undefined,
): boolean {
  if (!limits || limitsNotice(limits) !== null) return false;
  const kind = windowKind === "fiveHour" ? "session" : "weekly";
  const normalizedFamily = family?.toLowerCase();
  return limits.windows.some((w) => {
    if (w.kind !== kind) return false;
    if (driver === "codex") return w.id !== "individual";
    if (driver === "claudeAgent") return !w.id.startsWith("seven_day_");
    if (driver === "antigravity" && normalizedFamily) {
      return antigravityWindowGroup(w).key.toLowerCase() === normalizedFamily;
    }
    return true;
  });
}

interface WeightCandidate {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  plan: string | undefined;
  planAtMs: number;
  planFromHealthy: boolean;
  quotaWeights: UsageLimitQuotaWeights | undefined;
  weightAtMs: number;
  hasHealthyReport: boolean;
  healthyAtMs: number;
  hasLiveWindow: boolean;
  hasUnavailableReport: boolean;
}

export function collectHistoryWeights(
  sources: ReadonlyArray<ScopedUsageLimitSource>,
  windowKind: ForecastWindowKind,
  options?: {
    readonly presentations?: LimitPresentations;
    readonly historyPoints?: ReadonlyArray<QuotaForecastHistoryPoint>;
    readonly provider?: QuotaForecastProvider;
    readonly family?: string | undefined;
  },
): ReadonlyMap<string, number> {
  const kind = windowKind === "fiveHour" ? "session" : "weekly";
  const resolveKey = limitAccountKeyResolver(options?.presentations ?? new Map(), sources);
  const byDriver = new Map<ServerProvider["driver"], Map<string, WeightCandidate>>();

  const record = (entry: {
    readonly key: string;
    readonly driver: ServerProvider["driver"];
    readonly plan?: string | undefined;
    readonly quotaWeights?: UsageLimitQuotaWeights | undefined;
    readonly limits?: ServerProviderUsageLimits | undefined;
  }) => {
    const driverMap = byDriver.get(entry.driver) ?? new Map<string, WeightCandidate>();
    byDriver.set(entry.driver, driverMap);
    const candidate = driverMap.get(entry.key) ?? {
      key: entry.key,
      driver: entry.driver,
      plan: undefined,
      planAtMs: Number.NEGATIVE_INFINITY,
      planFromHealthy: false,
      quotaWeights: undefined,
      weightAtMs: Number.NEGATIVE_INFINITY,
      hasHealthyReport: false,
      healthyAtMs: Number.NEGATIVE_INFINITY,
      hasLiveWindow: false,
      hasUnavailableReport: false,
    };
    driverMap.set(entry.key, candidate);
    const atMs = parseIsoMs(entry.limits?.checkedAt) ?? Number.NEGATIVE_INFINITY;
    const isHealthy = Boolean(entry.limits && limitsNotice(entry.limits) === null);
    if (
      entry.plan &&
      (isHealthy
        ? !candidate.planFromHealthy || atMs > candidate.planAtMs
        : !candidate.planFromHealthy && (candidate.plan === undefined || atMs > candidate.planAtMs))
    ) {
      candidate.plan = entry.plan;
      candidate.planAtMs = atMs;
      candidate.planFromHealthy = isHealthy;
    }
    const explicit = entry.quotaWeights?.[windowKind];
    if (
      typeof explicit === "number" &&
      Number.isFinite(explicit) &&
      explicit > 0 &&
      atMs >= candidate.weightAtMs
    ) {
      candidate.quotaWeights = { ...candidate.quotaWeights, [windowKind]: explicit };
      candidate.weightAtMs = atMs;
    }
    if (isHealthy && (!candidate.hasHealthyReport || atMs > candidate.healthyAtMs)) {
      candidate.hasHealthyReport = true;
      candidate.healthyAtMs = atMs;
      candidate.hasLiveWindow = usageLimitsHasWindow(
        entry.driver,
        entry.limits,
        windowKind,
        options?.family,
      );
    }
    if (entry.limits?.unavailable) candidate.hasUnavailableReport = true;
  };

  const recordedSourceScopes = new Set<string>();
  const recordSource = (source: ScopedUsageLimitSource) => {
    const scope =
      source.scopeKey ??
      (source.environmentId !== undefined ? `${source.environmentId}:${source.id}` : source.id);
    if (recordedSourceScopes.has(scope)) return;
    recordedSourceScopes.add(scope);
    for (const account of source.accounts) {
      record({
        key: sourceAccountKey(resolveKey, source, account),
        driver: account.driver,
        plan: account.plan,
        quotaWeights: account.quotaWeights,
        limits: account.usageLimits,
      });
    }
  };

  for (const [environmentId, presentation] of options?.presentations ?? []) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      record({
        key: nativeRowKey(resolveKey, environmentId, provider),
        driver: provider.driver,
        plan: provider.auth.label,
        limits: provider.usageLimits,
      });
    }
  }
  const isSelected = limitSourceFilter(options?.presentations ?? new Map());
  for (const [environmentId, presentation] of options?.presentations ?? []) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (!isSelected(source)) continue;
      recordSource({ ...source, environmentId, scopeKey: `${environmentId}:${source.id}` });
    }
  }
  for (const source of sources) {
    recordSource(source);
  }

  const historyActiveKeysByDriver = new Map<ServerProvider["driver"], Set<string>>();
  for (const point of options?.historyPoints ?? []) {
    for (const account of point.accounts) {
      if (options?.provider && account.provider !== options.provider) continue;
      if (!isHealthyHistoryAccount(account)) continue;
      if (!historyWindowForAccount(account, windowKind, options?.family)) continue;
      const driver = driverForForecastProvider(account.provider);
      if (!driver) continue;
      const keys = historyActiveKeysByDriver.get(driver) ?? new Set<string>();
      keys.add(account.id);
      historyActiveKeysByDriver.set(driver, keys);
    }
  }

  const targetDriver = driverForForecastProvider(options?.provider);
  const weights = new Map<string, number>();
  for (const [driver, driverMap] of byDriver) {
    if (targetDriver !== undefined && driver !== targetDriver) continue;
    const historyKeys = historyActiveKeysByDriver.get(driver);
    const active: WeightCandidate[] = [];
    for (const candidate of driverMap.values()) {
      const participates = options?.historyPoints
        ? candidate.hasLiveWindow || (historyKeys?.has(candidate.key) ?? false)
        : candidate.hasLiveWindow || candidate.hasUnavailableReport;
      if (participates) {
        active.push(candidate);
      } else {
        const explicit = candidate.quotaWeights?.[windowKind];
        if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
          weights.set(candidate.key, explicit);
        }
      }
    }
    for (const key of historyKeys ?? []) {
      if (!driverMap.has(key)) {
        active.push({
          key,
          driver,
          plan: undefined,
          planAtMs: Number.NEGATIVE_INFINITY,
          planFromHealthy: false,
          quotaWeights: undefined,
          weightAtMs: Number.NEGATIVE_INFINITY,
          hasHealthyReport: false,
          healthyAtMs: Number.NEGATIVE_INFINITY,
          hasLiveWindow: false,
          hasUnavailableReport: false,
        });
      }
    }
    const resolved = resolvePoolWindowWeights(active, kind);
    for (let i = 0; i < active.length; i += 1) {
      weights.set(active[i]!.key, positiveWeight(resolved[i]));
    }
  }
  return weights;
}

function historyWindowForAccount(
  account: QuotaForecastHistoryPoint["accounts"][number],
  windowKind: ForecastWindowKind,
  family: string | undefined,
): { readonly usedFraction: number; readonly resetsAtMs: number | null } | undefined {
  let scoped = account.windows;
  if (account.provider === "agy") {
    const key =
      family ??
      Object.keys(account.families).sort(
        (a, b) => familySortRank(a) - familySortRank(b) || a.localeCompare(b),
      )[0];
    scoped = key ? (account.families[key] ?? (family ? {} : account.windows)) : account.windows;
  }
  const win = scoped[windowKind];
  if (!win) return undefined;
  return { usedFraction: clamp01(win.usedFraction), resetsAtMs: parseIsoMs(win.resetsAt) };
}

interface HistoryAccountReading {
  readonly weight: number;
  readonly usedFraction: number;
  readonly resetsAtMs: number | null;
}

interface HistorySample {
  readonly tsMs: number;
  readonly accounts: ReadonlyMap<string, HistoryAccountReading | null>;
}

function computeDrainRatePctPerHour(samples: ReadonlyArray<HistorySample>): {
  readonly rate: number;
  readonly measured: boolean;
} {
  if (samples.length < 2) return { rate: 0, measured: false };
  let totalConsumed = 0;
  let totalWeightHours = 0;
  const prevByAccount = new Map<
    string,
    { readonly tsMs: number; readonly reading: HistoryAccountReading }
  >();

  for (const sample of samples) {
    for (const [id, currWin] of sample.accounts) {
      if (currWin === null) {
        prevByAccount.delete(id);
        continue;
      }
      const prev = prevByAccount.get(id);
      prevByAccount.set(id, { tsMs: sample.tsMs, reading: currWin });
      if (!prev) continue;
      const dtHours = (sample.tsMs - prev.tsMs) / HOUR_MS;
      if (dtHours <= 0 || dtHours > 6) continue;

      const prevWin = prev.reading;
      const resetAdvanced =
        (currWin.resetsAtMs !== null &&
          prevWin.resetsAtMs !== null &&
          currWin.resetsAtMs - prevWin.resetsAtMs > 60_000) ||
        (currWin.resetsAtMs === null &&
          prevWin.resetsAtMs !== null &&
          prevWin.resetsAtMs <= sample.tsMs &&
          currWin.usedFraction < prevWin.usedFraction);

      if (resetAdvanced) {
        if (currWin.usedFraction > 0) {
          totalConsumed += currWin.weight * currWin.usedFraction;
        }
      } else if (currWin.usedFraction > prevWin.usedFraction) {
        totalConsumed += currWin.weight * (currWin.usedFraction - prevWin.usedFraction);
      }
      totalWeightHours += currWin.weight * dtHours;
    }
  }

  if (totalWeightHours <= 0) return { rate: 0, measured: false };
  return { rate: (totalConsumed / totalWeightHours) * 100, measured: true };
}

interface SimAccount {
  readonly id: string;
  readonly label: string;
  readonly weight: number;
  remaining: number;
  nextResetAtMs: number | null;
  nextResetRemaining?: number | undefined;
  followingResetAtMs?: number | undefined;
}

function drainSimAccounts(
  accounts: SimAccount[],
  totalToDrain: number,
  tStartMs: number,
  windowDurationMs: number,
): void {
  let leftover = totalToDrain;
  for (let pass = 0; pass < accounts.length + 1 && leftover > 1e-9; pass += 1) {
    const active = accounts.filter((a) => a.remaining > 1e-9);
    const activeWeight = sumWeights(active);
    if (activeWeight <= 0) break;
    const share = leftover / activeWeight;
    let drainedThisPass = 0;
    for (const acct of active) {
      const take = Math.min(acct.remaining, share);
      if (take > 0) {
        if (acct.nextResetAtMs === null) {
          acct.nextResetAtMs = tStartMs + windowDurationMs;
        }
        acct.remaining -= take;
        if (acct.remaining < 1e-9) acct.remaining = 0;
        drainedThisPass += acct.weight * take;
      }
    }
    leftover -= drainedThisPass;
    if (drainedThisPass <= 1e-9) break;
  }
}

const sumWeights = (accounts: ReadonlyArray<{ readonly weight: number }>) =>
  accounts.reduce((sum, acct) => sum + acct.weight, 0);

const sumRemaining = (
  accounts: ReadonlyArray<{ readonly weight: number; readonly remaining: number }>,
) => accounts.reduce((sum, acct) => sum + acct.weight * acct.remaining, 0);

const poolRemainingPct = (
  accounts: ReadonlyArray<{ readonly weight: number; readonly remaining: number }>,
) => {
  const totalWeight = sumWeights(accounts);
  return totalWeight > 0 ? clamp01(sumRemaining(accounts) / totalWeight) * 100 : 0;
};

export function buildForecastSeries(input: {
  readonly nowMs: number;
  readonly lookbackMs: number;
  readonly horizonMs: number;
  readonly windowDurationMs: number;
  readonly liveAccounts: ReadonlyArray<LiveForecastAccount>;
  readonly historyPoints: ReadonlyArray<QuotaForecastHistoryPoint>;
  readonly historyWeights: ReadonlyMap<string, number>;
  readonly provider: QuotaForecastProvider;
  readonly windowKind: ForecastWindowKind;
  readonly family: string | undefined;
}): ForecastSeriesResult {
  const {
    nowMs,
    lookbackMs,
    horizonMs,
    windowDurationMs,
    liveAccounts,
    historyPoints,
    historyWeights,
    provider,
    windowKind,
    family,
  } = input;

  const startMs = nowMs - lookbackMs;
  const endMs = nowMs + horizonMs;

  const samples: HistorySample[] = [];
  const historyTimeline: ForecastTimelinePoint[] = [];
  const latest = new Map<
    string,
    { readonly tsMs: number; readonly reading: HistoryAccountReading }
  >();
  for (const point of historyPoints) {
    const tsMs = point.ts * 1000;
    if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs > nowMs + 60_000) continue;
    const sampleTsMs = Math.min(tsMs, nowMs);
    const map = new Map<string, HistoryAccountReading | null>();
    for (const acct of point.accounts) {
      if (acct.provider !== provider) continue;
      if (!isHealthyHistoryAccount(acct)) {
        latest.delete(acct.id);
        map.set(acct.id, null);
        continue;
      }
      const win = historyWindowForAccount(acct, windowKind, family);
      if (!win) {
        latest.delete(acct.id);
        map.set(acct.id, null);
        continue;
      }
      const reading: HistoryAccountReading = {
        weight: positiveWeight(historyWeights.get(acct.id)),
        usedFraction: win.usedFraction,
        resetsAtMs: win.resetsAtMs,
      };
      map.set(acct.id, reading);
      latest.set(acct.id, { tsMs: sampleTsMs, reading });
    }
    if (map.size > 0) {
      samples.push({ tsMs: sampleTsMs, accounts: map });
      for (const [id, entry] of latest) {
        if (sampleTsMs - entry.tsMs > 6 * HOUR_MS) latest.delete(id);
      }
      if (latest.size > 0) {
        historyTimeline.push({
          tsMs: sampleTsMs,
          remaining: poolRemainingPct(
            [...latest.values()].map(({ reading: { weight, usedFraction } }) => ({
              weight,
              remaining: 1 - usedFraction,
            })),
          ),
          phase: "history",
        });
      }
    }
  }

  const { rate: drainRatePctPerHour, measured: hasMeasuredDrain } =
    computeDrainRatePctPerHour(samples);

  if (liveAccounts.length === 0) {
    return {
      historyPoints: historyTimeline,
      forecastPoints: [],
      currentRemainingPct: null,
      equivalentAccounts: 0,
      accountCount: 0,
      drainRatePctPerHour,
      hasMeasuredDrain,
      firstDepletionAtMs: null,
      nextRefill: null,
      accounts: [],
      startMs,
      nowMs,
      endMs,
    };
  }

  const sim: SimAccount[] = liveAccounts.map((acct) => {
    const used = clamp01(acct.usedFraction);
    const hasReset =
      acct.resetsAtMs !== null &&
      Number.isFinite(acct.resetsAtMs) &&
      acct.resetsAtMs > nowMs &&
      used > 0;
    return {
      id: acct.id,
      label: acct.label,
      weight: positiveWeight(acct.weight),
      remaining: 1 - used,
      nextResetAtMs: hasReset ? acct.resetsAtMs : null,
      ...(hasReset && acct.nextResetRemaining !== undefined
        ? {
            nextResetRemaining: acct.nextResetRemaining,
            ...(acct.followingResetAtMs !== undefined
              ? { followingResetAtMs: acct.followingResetAtMs }
              : {}),
          }
        : {}),
    };
  });

  const currentRemainingPct = poolRemainingPct(sim);
  const equivalentAccounts = (currentRemainingPct / 100) * sim.length;
  const totalWeight = sumWeights(sim);

  const bridgedHistory: ForecastTimelinePoint[] =
    historyTimeline.length > 0 && historyTimeline[historyTimeline.length - 1]!.tsMs < nowMs
      ? [...historyTimeline, { tsMs: nowMs, remaining: currentRemainingPct, phase: "history" }]
      : historyTimeline;

  const safeWindowMs =
    Number.isFinite(windowDurationMs) && windowDurationMs > 0
      ? windowDurationMs
      : FIVE_HOUR_DURATION_MS;
  const {
    points: forecastPoints,
    firstDepletionAtMs,
    nextRefill,
  } = simulateForecast({
    sim,
    totalWeight,
    drainRatePctPerHour,
    safeWindowMs,
    startT: nowMs,
    endMs,
  });

  return {
    historyPoints: bridgedHistory,
    forecastPoints,
    currentRemainingPct,
    equivalentAccounts,
    accountCount: sim.length,
    drainRatePctPerHour,
    hasMeasuredDrain,
    firstDepletionAtMs,
    nextRefill,
    accounts: liveAccounts,
    startMs,
    nowMs,
    endMs,
  };
}

function simulateForecast(input: {
  readonly sim: SimAccount[];
  readonly totalWeight: number;
  readonly drainRatePctPerHour: number;
  readonly safeWindowMs: number;
  readonly startT: number;
  readonly endMs: number;
}): {
  readonly points: ForecastTimelinePoint[];
  readonly firstDepletionAtMs: number | null;
  readonly nextRefill: NextRefillInfo | null;
} {
  const { sim, totalWeight, drainRatePctPerHour, safeWindowMs, startT, endMs } = input;
  const initialRemainingPct = poolRemainingPct(sim);
  const points: ForecastTimelinePoint[] = [
    { tsMs: startT, remaining: initialRemainingPct, phase: "forecast" },
  ];
  const poolDrainPerMs = (drainRatePctPerHour / 100) * (totalWeight / HOUR_MS);
  let t = startT;
  let firstDepletionAtMs: number | null = initialRemainingPct <= 0.05 ? startT : null;
  let nextRefill: NextRefillInfo | null = null;
  const spanMs = Math.max(0, endMs - startT);
  const maxResets = sim.length * (Math.max(1, Math.ceil(spanMs / safeWindowMs)) + 1);
  const maxIterations = 2 * (maxResets + 1);

  for (let step = 0; step < maxIterations && t < endMs; step += 1) {
    if (poolDrainPerMs > 0) {
      for (const acct of sim) {
        if (acct.remaining > 1e-9 && acct.nextResetAtMs === null) {
          acct.nextResetAtMs = t + safeWindowMs;
        }
      }
    }

    let soonestReset = Number.POSITIVE_INFINITY;
    for (const acct of sim) {
      if (acct.nextResetAtMs !== null && acct.nextResetAtMs > t && acct.nextResetAtMs <= endMs) {
        if (acct.nextResetAtMs < soonestReset) soonestReset = acct.nextResetAtMs;
      }
    }

    const totalRem = sumRemaining(sim);
    const timeToEmptyMs =
      poolDrainPerMs > 0 && totalRem > 1e-9 ? totalRem / poolDrainPerMs : Number.POSITIVE_INFINITY;
    const nextStop = Math.min(endMs, soonestReset, t + timeToEmptyMs);
    const dt = nextStop - t;
    if (dt > 0 && poolDrainPerMs > 0 && totalRem > 1e-9) {
      drainSimAccounts(sim, poolDrainPerMs * dt, t, safeWindowMs);
    }
    t = nextStop;

    const pctBeforeReset = poolRemainingPct(sim);
    if (firstDepletionAtMs === null && pctBeforeReset <= 0.05) {
      firstDepletionAtMs = t;
    }
    points.push({ tsMs: t, remaining: pctBeforeReset, phase: "forecast" });

    const resetting = sim.filter(
      (acct) => acct.nextResetAtMs !== null && Math.abs(acct.nextResetAtMs - t) <= 1_000,
    );
    if (resetting.length > 0) {
      const events: ResetStepEvent[] = [];
      for (const acct of resetting) {
        const targetRemaining = acct.nextResetRemaining ?? 1;
        const gain =
          totalWeight > 0
            ? ((acct.weight * Math.max(0, targetRemaining - acct.remaining)) / totalWeight) * 100
            : 0;
        acct.remaining = targetRemaining;
        acct.nextResetAtMs = acct.followingResetAtMs ?? null;
        acct.followingResetAtMs = undefined;
        acct.nextResetRemaining = undefined;
        if (gain > 0.05) events.push({ accountId: acct.id, accountLabel: acct.label, gain });
      }
      if (events.length > 0) {
        const pctAfterReset = poolRemainingPct(sim);
        nextRefill ??= {
          atMs: t,
          gainPct: pctAfterReset - pctBeforeReset,
          accountLabels: events.map((e) => e.accountLabel),
        };
        points.push({
          tsMs: t,
          remaining: pctAfterReset,
          phase: "forecast",
          resetEvents: events,
        });
      }
    }
  }

  return { points, firstDepletionAtMs, nextRefill };
}

export function buildGlobalResetOverlay(
  series: ForecastSeriesResult,
  drainRatePctPerHour: number,
  prediction: QuotaGlobalResetPrediction | null | undefined,
  windowDurationMs: number = SEVEN_DAY_DURATION_MS,
): GlobalResetOverlay | null {
  if (!prediction) return null;
  const predictedAtMs = Date.parse(prediction.predictedAt);
  if (!Number.isFinite(predictedAtMs) || predictedAtMs <= series.nowMs) return null;

  const postResetPoints: ForecastTimelinePoint[] = [];
  if (
    predictedAtMs <= series.endMs &&
    prediction.kind === "scheduled" &&
    prediction.resetType !== "banked"
  ) {
    const baseRemaining =
      interpolateTimelineAt(series.forecastPoints, predictedAtMs, (pt) => pt.remaining)?.value ??
      null;
    if (baseRemaining !== null && series.accounts.length > 0) {
      const resetSim: SimAccount[] = series.accounts.map((acct) => ({
        id: acct.id,
        label: acct.label,
        weight: positiveWeight(acct.weight),
        remaining: 1,
        nextResetAtMs: null,
      }));
      const safeWindowMs =
        Number.isFinite(windowDurationMs) && windowDurationMs > 0
          ? windowDurationMs
          : SEVEN_DAY_DURATION_MS;
      const simulated = simulateForecast({
        sim: resetSim,
        totalWeight: sumWeights(resetSim),
        drainRatePctPerHour:
          Number.isFinite(drainRatePctPerHour) && drainRatePctPerHour > 0 ? drainRatePctPerHour : 0,
        safeWindowMs,
        startT: predictedAtMs,
        endMs: series.endMs,
      });
      postResetPoints.push(
        { tsMs: predictedAtMs, remaining: baseRemaining, phase: "forecast" },
        ...simulated.points,
      );
    }
  }

  return {
    provider: prediction.provider,
    kind: prediction.kind,
    predictedAtMs,
    ...(prediction.resetType ? { resetType: prediction.resetType } : {}),
    ...(prediction.summary ? { summary: prediction.summary } : {}),
    ...(prediction.sourceUrl ? { sourceUrl: prediction.sourceUrl } : {}),
    trackerName: prediction.trackerName,
    trackerUrl: prediction.trackerUrl,
    postResetPoints,
  };
}

export function formatRelativeDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "<1m";
  const totalMinutes = Math.round(Math.max(0, ms) / 60_000);
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}
