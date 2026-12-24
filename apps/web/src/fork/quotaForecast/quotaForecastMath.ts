import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  QuotaForecastHistoryPoint,
  QuotaForecastHistorySource,
  QuotaForecastProvider,
  QuotaForecastWindows,
} from "@t3tools/contracts/fork/quotaForecast";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  antigravityWindowGroup,
  collectLimitAccounts,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";

export type ForecastWindowKind = "fiveHour" | "sevenDay";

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
  readonly color: string;
}> = [
  {
    id: "claude",
    driver: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    color: "light-dark(#c45a37,#fa9079)",
  },
  {
    id: "codex",
    driver: ProviderDriverKind.make("codex"),
    label: "Codex",
    color: "light-dark(#3976bf,#8bbafa)",
  },
  {
    id: "agy",
    driver: ProviderDriverKind.make("antigravity"),
    label: "Antigravity",
    color: "#8c7bd1",
  },
];

export interface LiveForecastAccount {
  readonly id: string;
  readonly label: string;
  readonly plan: string | undefined;
  readonly weight: number;
  readonly usedFraction: number;
  readonly resetsAtMs: number | null;
}

export interface ResetStepEvent {
  readonly accountId: string;
  readonly accountLabel: string;
  readonly gainPct: number;
  readonly beforePct: number;
  readonly afterPct: number;
}

export interface ForecastTimelinePoint {
  readonly tsMs: number;
  readonly remainingPct: number;
  readonly accountCount: number;
  readonly phase: "history" | "forecast";
  readonly resetEvents?: ReadonlyArray<ResetStepEvent>;
}

export interface NextRefillInfo {
  readonly atMs: number;
  readonly gainPct: number;
  readonly accountLabels: ReadonlyArray<string>;
}

export interface ForecastSeriesResult {
  readonly historyPoints: ReadonlyArray<ForecastTimelinePoint>;
  readonly forecastPoints: ReadonlyArray<ForecastTimelinePoint>;
  readonly currentRemainingPct: number | null;
  readonly equivalentAccounts: number;
  readonly accountCount: number;
  readonly drainRatePctPerHour: number;
  readonly firstDepletionAtMs: number | null;
  readonly nextRefill: NextRefillInfo | null;
  readonly accounts: ReadonlyArray<LiveForecastAccount>;
  readonly startMs: number;
  readonly nowMs: number;
  readonly endMs: number;
}

export interface AntigravityFamilyOption {
  readonly key: string;
  readonly label: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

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

function liveWindowForAccount(
  account: LimitAccount,
  provider: QuotaForecastProvider,
  windowKind: ForecastWindowKind,
  family: string | undefined,
): ServerProviderUsageWindow | undefined {
  const targetKind = windowKind === "fiveHour" ? "session" : "weekly";
  if (provider === "claude") {
    const id = windowKind === "fiveHour" ? "five_hour" : "seven_day";
    return (
      account.limits.windows.find((w) => w.id === id) ??
      account.limits.windows.find((w) => w.kind === targetKind && !w.id.startsWith("seven_day_"))
    );
  }
  if (provider === "codex") {
    const id = windowKind === "fiveHour" ? "primary" : "secondary";
    return (
      account.limits.windows.find((w) => w.id === id) ??
      account.limits.windows.find((w) => w.kind === targetKind)
    );
  }
  const normalizedFamily = family?.toLowerCase();
  return account.limits.windows.find((w) => {
    if (w.kind !== targetKind) return false;
    if (!normalizedFamily) return true;
    return antigravityWindowGroup(w).key.toLowerCase() === normalizedFamily;
  });
}

function accountDisplayName(account: LimitAccount): string {
  return account.displayName?.trim() || account.email?.trim() || account.key;
}

export function extractLiveForecastAccounts(
  presentations: LimitPresentations,
  provider: QuotaForecastProvider,
  windowKind: ForecastWindowKind,
  family: string | undefined,
  nowMs: number,
): ReadonlyArray<LiveForecastAccount> {
  const entry = FORECAST_PROVIDERS.find((item) => item.id === provider);
  if (!entry) return [];
  const all = collectLimitAccounts(presentations).filter(
    (account) => account.driver === entry.driver && !account.limits.unavailable,
  );
  const rows: LiveForecastAccount[] = [];
  for (const account of all) {
    const win = liveWindowForAccount(account, provider, windowKind, family);
    if (!win) continue;
    const resetsAtMs = parseIsoMs(win.resetsAt);
    const expired = resetsAtMs !== null && resetsAtMs <= nowMs;
    const usedFraction = expired ? 0 : clamp01(win.usedPercent / 100);
    rows.push({
      id: account.key,
      label: accountDisplayName(account),
      plan: account.plan,
      weight: account.quotaWeights?.[windowKind] ?? 1,
      usedFraction,
      resetsAtMs: expired ? null : resetsAtMs,
    });
  }
  rows.sort((left, right) => {
    const leftReset = left.resetsAtMs ?? Number.POSITIVE_INFINITY;
    const rightReset = right.resetsAtMs ?? Number.POSITIVE_INFINITY;
    return (
      leftReset - rightReset ||
      right.usedFraction - left.usedFraction ||
      left.label.localeCompare(right.label)
    );
  });
  return rows;
}

export function discoverAntigravityFamilies(
  presentations: LimitPresentations,
  historySources: ReadonlyArray<QuotaForecastHistorySource>,
): ReadonlyArray<AntigravityFamilyOption> {
  const keys = new Set<string>();
  for (const account of collectLimitAccounts(presentations)) {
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
    .toSorted((a, b) => familySortRank(a) - familySortRank(b) || a.localeCompare(b))
    .map((key) => ({ key, label: formatAntigravityFamilyLabel(key) }));
}

export function mergeHistoryPoints(
  sources: ReadonlyArray<QuotaForecastHistorySource>,
): ReadonlyArray<QuotaForecastHistoryPoint> {
  const byTs = new Map<number, Map<string, QuotaForecastHistoryPoint["accounts"][number]>>();
  for (const source of sources) {
    for (const point of source.points) {
      const bucketTs = Math.round(point.ts);
      let accountsMap = byTs.get(bucketTs);
      if (!accountsMap) {
        accountsMap = new Map();
        byTs.set(bucketTs, accountsMap);
      }
      for (const acct of point.accounts) {
        const key = `${source.sourceId}:${acct.id}`;
        accountsMap.set(key, { ...acct, id: key });
      }
    }
  }
  return [...byTs.entries()]
    .toSorted((a, b) => a[0] - b[0])
    .map(([ts, accountsMap]) => ({
      ts,
      accounts: [...accountsMap.values()],
    }));
}

/** Weights by the account id that `mergeHistoryPoints` assigns. */
export function collectHistoryWeights(
  sources: UsageLimitSourceSnapshots,
  windowKind: ForecastWindowKind,
): ReadonlyMap<string, number> {
  return new Map(
    sources.flatMap((source) =>
      source.accounts.map((account) => [
        `${source.id}:${account.id}`,
        account.quotaWeights?.[windowKind] ?? 1,
      ]),
    ),
  );
}

function historyWindowForAccount(
  account: QuotaForecastHistoryPoint["accounts"][number],
  windowKind: ForecastWindowKind,
  family: string | undefined,
): { readonly usedFraction: number; readonly resetsAtMs: number | null } | undefined {
  let scoped: QuotaForecastWindows | undefined;
  if (account.provider === "agy") {
    if (family && account.families[family]) {
      scoped = account.families[family];
    } else if (!family) {
      const firstKey = Object.keys(account.families).toSorted(
        (a, b) => familySortRank(a) - familySortRank(b) || a.localeCompare(b),
      )[0];
      scoped = firstKey ? account.families[firstKey] : account.windows;
    } else {
      scoped = undefined;
    }
  } else {
    scoped = account.windows;
  }
  const win = windowKind === "fiveHour" ? scoped?.fiveHour : scoped?.sevenDay;
  if (!win) return undefined;
  return {
    usedFraction: clamp01(win.usedFraction),
    resetsAtMs: parseIsoMs(win.resetsAt),
  };
}

interface HistoryAccountReading {
  readonly weight: number;
  readonly usedFraction: number;
  readonly resetsAtMs: number | null;
}

interface HistorySample {
  readonly tsMs: number;
  readonly accounts: ReadonlyMap<string, HistoryAccountReading>;
}

/**
 * Computes gross pool drain rate in %/hr from consecutive historical snapshots.
 * Counting positive usage deltas per account ignores upward quota jumps when an account resets.
 */
function computeDrainRatePctPerHour(samples: ReadonlyArray<HistorySample>): number {
  if (samples.length < 2) return 0;
  let totalConsumed = 0;
  let totalWeightHours = 0;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!;
    const curr = samples[i]!;
    const dtHours = (curr.tsMs - prev.tsMs) / HOUR_MS;
    if (dtHours <= 0 || dtHours > 6) continue;

    let overlapWeight = 0;
    for (const [id, currWin] of curr.accounts) {
      const prevWin = prev.accounts.get(id);
      if (!prevWin) continue;
      overlapWeight += currWin.weight;

      const resetAdvanced =
        currWin.resetsAtMs !== null &&
        prevWin.resetsAtMs !== null &&
        currWin.resetsAtMs - prevWin.resetsAtMs > 60_000;

      if (resetAdvanced) {
        if (currWin.usedFraction > 0) {
          totalConsumed += currWin.weight * currWin.usedFraction;
        }
      } else if (currWin.usedFraction > prevWin.usedFraction) {
        totalConsumed += currWin.weight * (currWin.usedFraction - prevWin.usedFraction);
      }
    }

    totalWeightHours += overlapWeight * dtHours;
  }

  if (totalWeightHours <= 0) return 0;
  return (totalConsumed / totalWeightHours) * 100;
}

interface SimAccount {
  readonly id: string;
  readonly label: string;
  readonly weight: number;
  remaining: number;
  nextResetAtMs: number | null;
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
    if (active.length === 0) break;
    const share = leftover / sumWeights(active);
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

function sumWeights(accounts: ReadonlyArray<{ readonly weight: number }>): number {
  return accounts.reduce((sum, acct) => sum + acct.weight, 0);
}

function sumRemaining(
  accounts: ReadonlyArray<{ readonly weight: number; readonly remaining: number }>,
): number {
  return accounts.reduce((sum, acct) => sum + acct.weight * acct.remaining, 0);
}

function poolRemainingPct(
  accounts: ReadonlyArray<{ readonly weight: number; readonly remaining: number }>,
): number {
  return Math.max(0, Math.min(100, (sumRemaining(accounts) / sumWeights(accounts)) * 100));
}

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
  for (const point of historyPoints) {
    const tsMs = point.ts * 1000;
    if (tsMs < startMs || tsMs > nowMs + 60_000) continue;
    const map = new Map<string, HistoryAccountReading>();
    for (const acct of point.accounts) {
      if (acct.provider !== provider || acct.disabled) continue;
      if (acct.health === "error" || acct.health === "needs_login") continue;
      const win = historyWindowForAccount(acct, windowKind, family);
      if (!win) continue;
      const expired = win.resetsAtMs !== null && win.resetsAtMs <= tsMs;
      map.set(acct.id, {
        weight: historyWeights.get(acct.id) ?? 1,
        usedFraction: expired ? 0 : win.usedFraction,
        resetsAtMs: expired ? null : win.resetsAtMs,
      });
    }
    if (map.size > 0) {
      samples.push({ tsMs: Math.min(tsMs, nowMs), accounts: map });
    }
  }

  const historyTimeline: ForecastTimelinePoint[] = samples.map((sample) => ({
    tsMs: sample.tsMs,
    remainingPct: poolRemainingPct(
      [...sample.accounts.values()].map(({ weight, usedFraction }) => ({
        weight,
        remaining: 1 - usedFraction,
      })),
    ),
    accountCount: sample.accounts.size,
    phase: "history",
  }));

  const drainRatePctPerHour = computeDrainRatePctPerHour(samples);

  if (liveAccounts.length === 0) {
    return {
      historyPoints: historyTimeline,
      forecastPoints: [],
      currentRemainingPct: null,
      equivalentAccounts: 0,
      accountCount: 0,
      drainRatePctPerHour,
      firstDepletionAtMs: null,
      nextRefill: null,
      accounts: [],
      startMs,
      nowMs,
      endMs,
    };
  }

  const sim: SimAccount[] = liveAccounts.map((acct) => ({
    id: acct.id,
    label: acct.label,
    weight: acct.weight,
    remaining: clamp01(1 - acct.usedFraction),
    nextResetAtMs:
      acct.resetsAtMs !== null && acct.resetsAtMs > nowMs && acct.usedFraction > 0
        ? acct.resetsAtMs
        : null,
  }));

  const currentRemainingPct = poolRemainingPct(sim);
  const equivalentAccounts = (currentRemainingPct / 100) * sim.length;
  const totalWeight = sumWeights(sim);

  // Bridge recorded history cleanly into the current live reading at nowMs.
  const bridgedHistory: ForecastTimelinePoint[] =
    historyTimeline.length > 0 && historyTimeline[historyTimeline.length - 1]!.tsMs < nowMs
      ? [
          ...historyTimeline,
          {
            tsMs: nowMs,
            remainingPct: currentRemainingPct,
            accountCount: sim.length,
            phase: "history",
          },
        ]
      : historyTimeline;

  const forecastPoints: ForecastTimelinePoint[] = [
    {
      tsMs: nowMs,
      remainingPct: currentRemainingPct,
      accountCount: sim.length,
      phase: "forecast",
    },
  ];

  const poolDrainPerMs = (drainRatePctPerHour / 100) * (totalWeight / HOUR_MS);
  let t = nowMs;
  let firstDepletionAtMs: number | null = currentRemainingPct <= 0.05 ? nowMs : null;
  let nextRefill: NextRefillInfo | null = null;
  const maxResets = sim.length * Math.ceil(horizonMs / windowDurationMs);
  // Each interval between resets can include one depletion, including the final interval.
  const maxIterations = 2 * (maxResets + 1);

  for (let step = 0; step < maxIterations && t < endMs; step += 1) {
    // If idle accounts start draining right now, assign them a cycle reset windowDurationMs ahead.
    if (poolDrainPerMs > 0) {
      for (const acct of sim) {
        if (acct.remaining > 1e-9 && acct.nextResetAtMs === null) {
          acct.nextResetAtMs = t + windowDurationMs;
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
    const emptyAt = t + timeToEmptyMs;

    const nextStop = Math.min(endMs, soonestReset, emptyAt);
    const dt = nextStop - t;
    if (dt > 0 && poolDrainPerMs > 0 && totalRem > 1e-9) {
      drainSimAccounts(sim, poolDrainPerMs * dt, t, windowDurationMs);
    }
    t = nextStop;

    const pctBeforeReset = poolRemainingPct(sim);
    if (firstDepletionAtMs === null && pctBeforeReset <= 0.05) {
      firstDepletionAtMs = t;
    }

    const resetting = sim.filter(
      (acct) => acct.nextResetAtMs !== null && Math.abs(acct.nextResetAtMs - t) <= 1_000,
    );

    if (resetting.length > 0) {
      forecastPoints.push({
        tsMs: t,
        remainingPct: pctBeforeReset,
        accountCount: sim.length,
        phase: "forecast",
      });

      const events: ResetStepEvent[] = [];
      let runningBefore = pctBeforeReset;
      for (const acct of resetting) {
        const gainPct = ((acct.weight * (1 - acct.remaining)) / totalWeight) * 100;
        acct.remaining = 1;
        acct.nextResetAtMs = null;
        if (gainPct > 0.05) {
          const after = Math.min(100, runningBefore + gainPct);
          events.push({
            accountId: acct.id,
            accountLabel: acct.label,
            gainPct,
            beforePct: runningBefore,
            afterPct: after,
          });
          runningBefore = after;
        }
      }

      const pctAfterReset = poolRemainingPct(sim);
      if (events.length > 0) {
        if (nextRefill === null) {
          nextRefill = {
            atMs: t,
            gainPct: pctAfterReset - pctBeforeReset,
            accountLabels: events.map((e) => e.accountLabel),
          };
        }
        forecastPoints.push({
          tsMs: t,
          remainingPct: pctAfterReset,
          accountCount: sim.length,
          phase: "forecast",
          resetEvents: events,
        });
      }
    } else {
      forecastPoints.push({
        tsMs: t,
        remainingPct: pctBeforeReset,
        accountCount: sim.length,
        phase: "forecast",
      });
    }
  }

  return {
    historyPoints: bridgedHistory,
    forecastPoints,
    currentRemainingPct,
    equivalentAccounts,
    accountCount: sim.length,
    drainRatePctPerHour,
    firstDepletionAtMs,
    nextRefill,
    accounts: liveAccounts,
    startMs,
    nowMs,
    endMs,
  };
}

export function formatRelativeDuration(ms: number): string {
  const abs = Math.max(0, ms);
  const totalMinutes = Math.round(abs / 60_000);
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
