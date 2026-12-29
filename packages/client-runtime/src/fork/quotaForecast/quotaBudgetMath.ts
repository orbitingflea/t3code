import type {
  QuotaForecastBudgetAccount,
  QuotaForecastBudgetPoint,
  QuotaForecastBudgetRefill,
  QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";

import { interpolateTimelineAt } from "./quotaForecastChart.ts";
import type {
  ForecastTimeline,
  ForecastTimelinePoint,
  ResetStepEvent,
} from "./quotaForecastMath.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BURN_LOOKBACK_DAYS = 7;
const NEGLIGIBLE_AMOUNT = 1e-6;

interface BudgetForecastAccountRow extends QuotaForecastBudgetAccount {
  readonly remaining: number;
  readonly remainingPct: number;
  readonly reserve: number;
  readonly usable: number;
  readonly atOrPastRotate: boolean;
}

interface BudgetForecastSeriesResult {
  readonly series: ForecastTimeline;
  readonly currency: string;
  readonly totalCap: number;
  readonly totalSpent: number;
  readonly totalRemaining: number;
  readonly totalUsable: number;
  readonly totalReserve: number;
  readonly burnRatePerDay: number;
  readonly burnRateWindowLabel: string;
  readonly nextRefill: { readonly atMs: number; readonly amount: number } | null;
  readonly accounts: ReadonlyArray<BudgetForecastAccountRow>;
}

const sumOf = <T>(items: ReadonlyArray<T>, amount: (item: T) => number): number =>
  items.reduce((sum, item) => sum + amount(item), 0);

const usableAmount = (account: { readonly remaining: number; readonly reserve: number }) =>
  Math.max(0, account.remaining - account.reserve);

const nonNegativeFinite = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function toAccountRows(
  accounts: ReadonlyArray<QuotaForecastBudgetAccount>,
): ReadonlyArray<BudgetForecastAccountRow> {
  return accounts
    .map((acct) => {
      const cap = nonNegativeFinite(acct.cap);
      const spent = nonNegativeFinite(acct.spent);
      const remaining = Math.round(Math.max(0, cap - spent) * 1e6) / 1e6;
      const remainingPct = cap > 0 ? clampPct((remaining * 100) / cap) : 0;
      const reserve = nonNegativeFinite(acct.reserve);
      return {
        ...acct,
        spent,
        cap,
        remaining,
        remainingPct,
        reserve,
        usable: usableAmount({ remaining, reserve }),
        atOrPastRotate: acct.rotateAt !== undefined && spent >= acct.rotateAt,
      };
    })
    .sort((left, right) => {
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
    .sort((a, b) => a[0] - b[0])
    .map(([tsMs, spent]) => ({ tsMs, spent: Math.max(0, spent) }));
}

function computeBurnRate(
  rawPoints: ReadonlyArray<{ readonly tsMs: number; readonly spent: number }>,
  startMs: number,
  sampledMs: number,
  totalSpent: number,
): { readonly burnRatePerDay: number; readonly burnRateWindowLabel: string } {
  const elapsedFromStartMs = sampledMs - startMs;
  if (elapsedFromStartMs < HOUR_MS) {
    return { burnRatePerDay: 0, burnRateWindowLabel: "Month-to-date average" };
  }

  const lookbackSpanMs = BURN_LOOKBACK_DAYS * DAY_MS;
  if (elapsedFromStartMs < lookbackSpanMs) {
    return {
      burnRatePerDay: totalSpent / (elapsedFromStartMs / DAY_MS),
      burnRateWindowLabel: "Month-to-date average",
    };
  }

  const lookbackStartMs = sampledMs - lookbackSpanMs;
  const earliestPoint = rawPoints[0];
  if (
    rawPoints.length >= 2 &&
    earliestPoint !== undefined &&
    earliestPoint.tsMs <= lookbackStartMs
  ) {
    const spentAtLookback =
      interpolateTimelineAt(rawPoints, lookbackStartMs, (pt) => pt.spent)?.value ?? 0;
    return {
      burnRatePerDay: Math.max(0, totalSpent - spentAtLookback) / BURN_LOOKBACK_DAYS,
      burnRateWindowLabel: "Last 7d average",
    };
  }

  if (
    rawPoints.length >= 2 &&
    earliestPoint !== undefined &&
    sampledMs - earliestPoint.tsMs >= DAY_MS
  ) {
    const spanDays = (sampledMs - earliestPoint.tsMs) / DAY_MS;
    const roundedDays = Math.max(1, Math.round(spanDays));
    return {
      burnRatePerDay: Math.max(0, totalSpent - earliestPoint.spent) / spanDays,
      burnRateWindowLabel: `Last ${roundedDays}d average`,
    };
  }

  return {
    burnRatePerDay: totalSpent / (elapsedFromStartMs / DAY_MS),
    burnRateWindowLabel: "Month-to-date average",
  };
}

export function formatBudgetAmount(amount: number, currency: string, decimals?: number): string {
  if (!Number.isFinite(amount)) amount = 0;
  const abs = Math.abs(amount);
  let rounded =
    abs >= 100 || Math.abs(amount - Math.round(amount)) < 0.05
      ? Math.round(amount).toString()
      : amount.toFixed(1);
  if (decimals !== undefined) rounded = amount === 0 ? "0" : amount.toFixed(decimals);
  if (currency.toUpperCase() === "USD") return `$${rounded}`;
  return `${rounded} ${currency}`;
}

type ScheduledRefill = QuotaForecastBudgetRefill & { readonly atMs: number };

/** Spends each account down to its reserve in turn. Without `refills`, all refill to cap at `resetAtMs`. */
function projectBalances(input: {
  readonly accounts: ReadonlyArray<BudgetForecastAccountRow>;
  readonly refills: ReadonlyArray<ScheduledRefill> | undefined;
  readonly burnRatePerDay: number;
  readonly fromMs: number;
  readonly nowMs: number;
  readonly resetAtMs: number;
  readonly endMs: number;
}) {
  const { refills, burnRatePerDay, fromMs, nowMs, resetAtMs, endMs } = input;
  const balances = input.accounts.map(({ id, label, cap, reserve, remaining }) => ({
    id,
    label,
    cap,
    reserve,
    remaining,
  }));
  const forecastPoints: ForecastTimelinePoint[] = [];
  const addPoint = (tsMs: number, resetEvents?: ForecastTimelinePoint["resetEvents"]) =>
    forecastPoints.push({
      tsMs,
      remaining: sumOf(balances, (balance) => balance.remaining),
      phase: "forecast",
      ...(resetEvents && { resetEvents }),
    });

  let atMs = fromMs;
  let firstDepletionAtMs =
    sumOf(balances, usableAmount) <= NEGLIGIBLE_AMOUNT ? fromMs : (null as number | null);
  addPoint(atMs);

  const spendUntil = (stopMs: number) => {
    const usable = sumOf(balances, usableAmount);
    const rate = nonNegativeFinite(burnRatePerDay);
    const emptyAtMs =
      usable <= NEGLIGIBLE_AMOUNT
        ? atMs
        : rate > 0
          ? atMs + (usable / rate) * DAY_MS
          : Number.POSITIVE_INFINITY;
    let toSpend = Math.min(usable, (rate * Math.max(0, stopMs - atMs)) / DAY_MS);
    for (const balance of balances) {
      const spent = Math.min(usableAmount(balance), toSpend);
      balance.remaining -= spent;
      toSpend -= spent;
    }
    if (emptyAtMs < stopMs) {
      firstDepletionAtMs ??= emptyAtMs;
      if (emptyAtMs > atMs) addPoint(emptyAtMs);
    }
    if (stopMs > atMs) addPoint(stopMs);
    atMs = stopMs;
  };

  const refill = (gains: ReadonlyArray<{ id: string; label: string; amount: number }>) => {
    const events = new Map<string, ResetStepEvent>();
    for (const { id, label, amount } of gains) {
      if (!Number.isFinite(amount) || amount <= NEGLIGIBLE_AMOUNT) continue;
      const balance = balances.find((item) => item.id === id);
      if (balance) balance.remaining += amount;
      else balances.push({ id, label, cap: 0, reserve: 0, remaining: amount });
      events.set(id, {
        accountId: id,
        accountLabel: label,
        gain: (events.get(id)?.gain ?? 0) + amount,
      });
    }
    if (events.size > 0) addPoint(atMs, [...events.values()]);
    if (atMs <= nowMs && sumOf(balances, usableAmount) > NEGLIGIBLE_AMOUNT) {
      firstDepletionAtMs = null;
    }
  };

  let resetGain = 0;
  if (refills === undefined && resetAtMs >= atMs) {
    spendUntil(resetAtMs);
    const gains = balances.map(({ id, label, cap, remaining }) => ({
      id,
      label,
      amount: cap - remaining,
    }));
    resetGain = sumOf(gains, ({ amount }) => amount);
    refill(gains);
  }
  if (refills !== undefined) {
    for (let i = 0; i < refills.length && refills[i]!.atMs <= endMs;) {
      const stopMs = refills[i]!.atMs;
      const start = i;
      while (i < refills.length && refills[i]!.atMs === stopMs) i += 1;
      spendUntil(stopMs);
      refill(
        refills
          .slice(start, i)
          .map(({ accountId: id, accountLabel: label, amount }) => ({ id, label, amount })),
      );
    }
  }
  if (endMs > atMs) spendUntil(endMs);
  if (sumOf(balances, usableAmount) <= NEGLIGIBLE_AMOUNT) firstDepletionAtMs ??= atMs;
  return { forecastPoints, firstDepletionAtMs, resetGain };
}

export function budgetAxisTicks(max: number): ReadonlyArray<number> {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const magnitude = 10 ** Math.floor(Math.log10(max / 5));
  const step = [1, 2, 5, 10].map((unit) => unit * magnitude).find((size) => size * 5 >= max);
  if (!step || !Number.isFinite(step)) return [0, 1];
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step);
}

export function buildBudgetForecastSeries(
  budget: QuotaForecastBudgetSnapshot,
  nowMs: number,
): BudgetForecastSeriesResult {
  const parsedStart = Date.parse(budget.periodStartAt);
  const parsedEnd = Date.parse(budget.periodEndAt);
  const startMs = Number.isFinite(parsedStart) ? parsedStart : nowMs - 15 * DAY_MS;
  const periodEndMs =
    Number.isFinite(parsedEnd) && parsedEnd > startMs ? parsedEnd : startMs + 30 * DAY_MS;
  const parsedForecastEnd =
    budget.forecastEndAt === undefined ? Number.NaN : Date.parse(budget.forecastEndAt);
  const endMs = Number.isFinite(parsedForecastEnd)
    ? Math.max(periodEndMs, parsedForecastEnd)
    : periodEndMs;
  const effectiveNowMs = Math.max(startMs, Math.min(endMs, nowMs));
  const parsedChecked = Date.parse(budget.checkedAt);
  const checkedMs = Number.isFinite(parsedChecked) ? parsedChecked : effectiveNowMs;
  const measurementMs = Math.max(startMs, Math.min(effectiveNowMs, checkedMs));

  const accounts = toAccountRows(budget.accounts);
  const totalCap = sumOf(accounts, (acct) => acct.cap);
  const totalSpent = sumOf(accounts, (acct) => acct.spent);
  const totalRemaining = sumOf(accounts, (acct) => acct.remaining);
  const totalUsable = sumOf(accounts, (acct) => acct.usable);

  const rawPoints = normalizePoints(budget.points, startMs, measurementMs);
  // Billing exports lag, so the account totals are as of the last sample, not of the check.
  const sampledMs = rawPoints.at(-1)?.tsMs ?? measurementMs;
  const spentPoints =
    rawPoints.length > 0
      ? rawPoints
      : [
          { tsMs: startMs, spent: 0 },
          ...(sampledMs > startMs ? [{ tsMs: sampledMs, spent: totalCap - totalRemaining }] : []),
        ];

  const historyPoints = spentPoints.map((pt, index): ForecastTimelinePoint => ({
    tsMs: pt.tsMs,
    remaining: index === spentPoints.length - 1 ? totalRemaining : Math.max(0, totalCap - pt.spent),
    phase: "history",
  }));

  const { burnRatePerDay, burnRateWindowLabel } = computeBurnRate(
    rawPoints,
    startMs,
    sampledMs,
    totalSpent,
  );

  const refills = budget.refills
    ?.map((refill) => ({ ...refill, atMs: Date.parse(refill.at) }))
    .filter(
      (refill) =>
        Number.isFinite(refill.amount) &&
        refill.amount > 0 &&
        refill.atMs > Math.max(measurementMs, checkedMs),
    )
    .sort((left, right) => left.atMs - right.atMs);
  const { forecastPoints, firstDepletionAtMs, resetGain } = projectBalances({
    accounts,
    refills,
    burnRatePerDay,
    fromMs: sampledMs,
    nowMs: effectiveNowMs,
    resetAtMs: periodEndMs,
    endMs,
  });

  const nextRefillAtMs = refills?.[0]?.atMs;
  return {
    series: {
      historyPoints,
      forecastPoints,
      firstDepletionAtMs,
      startMs,
      nowMs: effectiveNowMs,
      endMs,
    },
    currency: budget.currency,
    totalCap,
    totalSpent,
    totalRemaining,
    totalUsable,
    totalReserve: sumOf(accounts, (acct) => acct.reserve),
    burnRatePerDay,
    burnRateWindowLabel,
    nextRefill:
      refills === undefined
        ? { atMs: periodEndMs, amount: resetGain }
        : nextRefillAtMs === undefined
          ? null
          : {
              atMs: nextRefillAtMs,
              amount: sumOf(
                refills.filter((refill) => refill.atMs === nextRefillAtMs),
                (refill) => refill.amount,
              ),
            },
    accounts,
  };
}
