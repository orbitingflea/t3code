import type {
  QuotaForecastBudgetAccount,
  QuotaForecastBudgetPoint,
  QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";

import type {
  ForecastSeriesResult,
  ForecastTimelinePoint,
  ResetStepEvent,
} from "./quotaForecastMath";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BURN_LOOKBACK_DAYS = 7;

export interface BudgetForecastAccountRow {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly spent: number;
  readonly cap: number;
  readonly remaining: number;
  readonly remainingPct: number;
  readonly credit: number | undefined;
  readonly rotateAt: number | undefined;
  readonly atOrPastRotate: boolean;
}

export interface BudgetForecastSeriesResult {
  readonly series: ForecastSeriesResult;
  readonly currency: string;
  readonly totalCap: number;
  readonly totalSpent: number;
  readonly remainingUsd: number;
  readonly resetGainUsd: number;
  readonly currentRemainingPct: number;
  readonly burnRateUsdPerDay: number;
  readonly burnRateWindowLabel: string;
  readonly resetAtMs: number;
  readonly accounts: ReadonlyArray<BudgetForecastAccountRow>;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function interpolateSpentAt(
  points: ReadonlyArray<{ readonly tsMs: number; readonly spent: number }>,
  targetMs: number,
): number {
  if (points.length === 0) return 0;
  const first = points[0]!;
  if (targetMs <= first.tsMs) return first.spent;
  const last = points[points.length - 1]!;
  if (targetMs >= last.tsMs) return last.spent;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    if (curr.tsMs < targetMs) continue;
    const span = curr.tsMs - prev.tsMs;
    const ratio = span > 0 ? (targetMs - prev.tsMs) / span : 1;
    return prev.spent + (curr.spent - prev.spent) * ratio;
  }
  return last.spent;
}

function toAccountRows(
  accounts: ReadonlyArray<QuotaForecastBudgetAccount>,
): ReadonlyArray<BudgetForecastAccountRow> {
  return accounts
    .map((acct) => {
      const remaining = Math.max(0, acct.cap - acct.spent);
      const remainingPct = acct.cap > 0 ? clampPct((remaining * 100) / acct.cap) : 0;
      return {
        id: acct.id,
        label: acct.label,
        active: acct.active,
        spent: acct.spent,
        cap: acct.cap,
        remaining,
        remainingPct,
        credit: acct.credit,
        rotateAt: acct.rotateAt,
        atOrPastRotate: acct.rotateAt !== undefined && acct.spent >= acct.rotateAt,
      };
    })
    .toSorted((left, right) => {
      if (left.active !== right.active) return left.active ? -1 : 1;
      return right.spent - left.spent || left.label.localeCompare(right.label);
    });
}

function normalizePoints(
  points: ReadonlyArray<QuotaForecastBudgetPoint>,
  startMs: number,
  measurementMs: number,
): ReadonlyArray<{ readonly tsMs: number; readonly spent: number }> {
  const byTs = new Map<number, number>();
  for (const pt of points) {
    if (!Number.isFinite(pt.ts) || !Number.isFinite(pt.spent)) continue;
    const tsMs = Math.min(measurementMs, Math.max(startMs, Math.round(pt.ts * 1000)));
    const prev = byTs.get(tsMs);
    byTs.set(tsMs, prev === undefined ? pt.spent : Math.max(prev, pt.spent));
  }
  return [...byTs.entries()]
    .toSorted((a, b) => a[0] - b[0])
    .map(([tsMs, spent]) => ({ tsMs, spent: Math.max(0, spent) }));
}

function computeBurnRate(
  rawPoints: ReadonlyArray<{ readonly tsMs: number; readonly spent: number }>,
  bridgedPoints: ReadonlyArray<{ readonly tsMs: number; readonly spent: number }>,
  startMs: number,
  measurementMs: number,
  totalSpent: number,
): { readonly burnRateUsdPerDay: number; readonly burnRateWindowLabel: string } {
  const elapsedFromStartMs = measurementMs - startMs;
  if (elapsedFromStartMs < HOUR_MS) {
    return { burnRateUsdPerDay: 0, burnRateWindowLabel: "Month-to-date average" };
  }

  const lookbackSpanMs = BURN_LOOKBACK_DAYS * DAY_MS;
  if (elapsedFromStartMs < lookbackSpanMs) {
    return {
      burnRateUsdPerDay: totalSpent / (elapsedFromStartMs / DAY_MS),
      burnRateWindowLabel: "Month-to-date average",
    };
  }

  const lookbackStartMs = measurementMs - lookbackSpanMs;
  const earliestPoint = rawPoints[0];
  if (
    rawPoints.length >= 2 &&
    earliestPoint !== undefined &&
    earliestPoint.tsMs <= lookbackStartMs
  ) {
    const spentAtLookback = interpolateSpentAt(bridgedPoints, lookbackStartMs);
    return {
      burnRateUsdPerDay: Math.max(0, totalSpent - spentAtLookback) / BURN_LOOKBACK_DAYS,
      burnRateWindowLabel: "Last 7d average",
    };
  }

  if (
    rawPoints.length >= 2 &&
    earliestPoint !== undefined &&
    measurementMs - earliestPoint.tsMs >= DAY_MS
  ) {
    const spanDays = (measurementMs - earliestPoint.tsMs) / DAY_MS;
    const roundedDays = Math.max(1, Math.round(spanDays));
    return {
      burnRateUsdPerDay: Math.max(0, totalSpent - earliestPoint.spent) / spanDays,
      burnRateWindowLabel: `Last ${roundedDays}d average`,
    };
  }

  return {
    burnRateUsdPerDay: totalSpent / (elapsedFromStartMs / DAY_MS),
    burnRateWindowLabel: "Month-to-date average",
  };
}

export function formatBudgetAmount(amount: number, currency: string): string {
  const abs = Math.abs(amount);
  const rounded =
    abs >= 100 || Math.abs(amount - Math.round(amount)) < 0.05
      ? Math.round(amount).toString()
      : amount.toFixed(1);
  if (currency.toUpperCase() === "USD") return `$${rounded}`;
  return `${rounded} ${currency}`;
}

export function buildBudgetForecastSeries(
  budget: QuotaForecastBudgetSnapshot,
  nowMs: number,
): BudgetForecastSeriesResult {
  const parsedStart = Date.parse(budget.periodStartAt);
  const parsedEnd = Date.parse(budget.periodEndAt);
  const startMs = Number.isFinite(parsedStart) ? parsedStart : nowMs - 15 * DAY_MS;
  const endMs =
    Number.isFinite(parsedEnd) && parsedEnd > startMs ? parsedEnd : startMs + 30 * DAY_MS;
  const effectiveNowMs = Math.max(startMs, Math.min(endMs, nowMs));
  const parsedChecked = Date.parse(budget.checkedAt);
  const measurementMs = Number.isFinite(parsedChecked)
    ? Math.max(startMs, Math.min(effectiveNowMs, parsedChecked))
    : effectiveNowMs;

  const accounts = toAccountRows(budget.accounts);
  const totalCap = accounts.reduce((sum, acct) => sum + acct.cap, 0);
  const totalSpent = accounts.reduce((sum, acct) => sum + acct.spent, 0);
  const remainingUsd = accounts.reduce((sum, acct) => sum + acct.remaining, 0);
  const effectiveSpent = Math.max(0, totalCap - remainingUsd);
  const currentRemainingPct = totalCap > 0 ? clampPct((remainingUsd * 100) / totalCap) : 0;

  const rawPoints = normalizePoints(budget.points, startMs, measurementMs);
  const bridgedSpentPoints =
    rawPoints.length === 0
      ? [
          { tsMs: startMs, spent: 0 },
          ...(measurementMs > startMs ? [{ tsMs: measurementMs, spent: effectiveSpent }] : []),
        ]
      : rawPoints[rawPoints.length - 1]!.tsMs < measurementMs
        ? [...rawPoints, { tsMs: measurementMs, spent: effectiveSpent }]
        : rawPoints;

  const historyPoints: ForecastTimelinePoint[] =
    totalCap > 0
      ? bridgedSpentPoints.map((pt, index) => {
          const isFinalPoint = index === bridgedSpentPoints.length - 1 && pt.tsMs === measurementMs;
          const ptRemaining = isFinalPoint ? remainingUsd : Math.max(0, totalCap - pt.spent);
          return {
            tsMs: pt.tsMs,
            remainingPct: clampPct((ptRemaining * 100) / totalCap),
            accountCount: accounts.length,
            phase: "history",
          };
        })
      : [];

  const { burnRateUsdPerDay, burnRateWindowLabel } = computeBurnRate(
    rawPoints,
    bridgedSpentPoints,
    startMs,
    measurementMs,
    totalSpent,
  );

  const forecastPoints: ForecastTimelinePoint[] = [];
  let firstDepletionAtMs: number | null = null;
  let projectedEndRemainingUsd = remainingUsd;

  if (totalCap > 0) {
    forecastPoints.push({
      tsMs: measurementMs,
      remainingPct: currentRemainingPct,
      accountCount: accounts.length,
      phase: "forecast",
    });

    let pctBeforeReset = currentRemainingPct;
    if (remainingUsd <= 1e-6) {
      firstDepletionAtMs = measurementMs;
      projectedEndRemainingUsd = 0;
      pctBeforeReset = 0;
      if (endMs > measurementMs) {
        forecastPoints.push({
          tsMs: endMs,
          remainingPct: 0,
          accountCount: accounts.length,
          phase: "forecast",
        });
      }
    } else if (burnRateUsdPerDay > 1e-6 && endMs > measurementMs) {
      const timeToEmptyMs = (remainingUsd / burnRateUsdPerDay) * DAY_MS;
      const emptyAtMs = measurementMs + timeToEmptyMs;
      if (emptyAtMs < endMs) {
        firstDepletionAtMs = emptyAtMs;
        projectedEndRemainingUsd = 0;
        pctBeforeReset = 0;
        forecastPoints.push(
          {
            tsMs: emptyAtMs,
            remainingPct: 0,
            accountCount: accounts.length,
            phase: "forecast",
          },
          {
            tsMs: endMs,
            remainingPct: 0,
            accountCount: accounts.length,
            phase: "forecast",
          },
        );
      } else {
        projectedEndRemainingUsd = Math.max(
          0,
          remainingUsd - burnRateUsdPerDay * ((endMs - measurementMs) / DAY_MS),
        );
        pctBeforeReset = clampPct((projectedEndRemainingUsd * 100) / totalCap);
        forecastPoints.push({
          tsMs: endMs,
          remainingPct: pctBeforeReset,
          accountCount: accounts.length,
          phase: "forecast",
        });
      }
    } else if (endMs > measurementMs) {
      forecastPoints.push({
        tsMs: endMs,
        remainingPct: currentRemainingPct,
        accountCount: accounts.length,
        phase: "forecast",
      });
    }

    const totalGainPct = 100 - pctBeforeReset;
    if (endMs > measurementMs && totalGainPct > 0.05) {
      const projectedExtraSpend = Math.max(0, remainingUsd - projectedEndRemainingUsd);
      let unallocatedSpend = projectedExtraSpend;
      const resetEvents: ResetStepEvent[] = [];
      let runningBefore = pctBeforeReset;
      for (const acct of accounts) {
        const currentUsed = Math.min(acct.cap, acct.spent);
        const additionalUsed = Math.min(acct.remaining, unallocatedSpend);
        unallocatedSpend -= additionalUsed;
        const gainPct = ((currentUsed + additionalUsed) * 100) / totalCap;
        if (gainPct <= 0.05) continue;
        const after = Math.min(100, runningBefore + gainPct);
        resetEvents.push({
          accountId: acct.id,
          accountLabel: acct.label,
          gainPct,
          beforePct: runningBefore,
          afterPct: after,
        });
        runningBefore = after;
      }
      forecastPoints.push({
        tsMs: endMs,
        remainingPct: 100,
        accountCount: accounts.length,
        phase: "forecast",
        ...(resetEvents.length > 0 ? { resetEvents } : {}),
      });
    }
  }

  const resetGainUsd = Math.max(0, totalCap - projectedEndRemainingUsd);
  const drainRatePctPerHour = totalCap > 0 ? (burnRateUsdPerDay / totalCap / 24) * 100 : 0;
  const equivalentAccounts =
    totalCap > 0 && accounts.length > 0 ? (remainingUsd / totalCap) * accounts.length : 0;

  return {
    series: {
      historyPoints,
      forecastPoints,
      currentRemainingPct: totalCap > 0 ? currentRemainingPct : null,
      equivalentAccounts,
      accountCount: accounts.length,
      drainRatePctPerHour,
      firstDepletionAtMs,
      nextRefill:
        totalCap > 0 && endMs > measurementMs
          ? {
              atMs: endMs,
              gainPct: 100 - (forecastPoints.at(-2)?.remainingPct ?? currentRemainingPct),
              accountLabels: accounts.map((acct) => acct.label),
            }
          : null,
      accounts: [],
      startMs,
      nowMs: measurementMs,
      endMs,
    },
    currency: budget.currency,
    totalCap,
    totalSpent,
    remainingUsd,
    resetGainUsd,
    currentRemainingPct,
    burnRateUsdPerDay,
    burnRateWindowLabel,
    resetAtMs: endMs,
    accounts,
  };
}
