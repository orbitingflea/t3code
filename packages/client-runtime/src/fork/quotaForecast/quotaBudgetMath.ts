import type {
  QuotaForecastBudgetAccount,
  QuotaForecastBudgetPoint,
  QuotaForecastBudgetRefill,
  QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";

import type {
  ForecastTimeline,
  ForecastTimelinePoint,
  ResetStepEvent,
} from "./quotaForecastMath.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BURN_LOOKBACK_DAYS = 7;
const NEGLIGIBLE_AMOUNT = 1e-6;

export interface BudgetForecastAccountRow {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly spent: number;
  readonly cap: number;
  readonly remaining: number;
  readonly remainingPct: number;
  readonly reserve: number;
  readonly usable: number;
  readonly credit: number | undefined;
  readonly rotateAt: number | undefined;
  readonly atOrPastRotate: boolean;
}

export interface BudgetForecastSeriesResult {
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
      const reserve = acct.reserve ?? 0;
      return {
        id: acct.id,
        label: acct.label,
        active: acct.active,
        spent: acct.spent,
        cap: acct.cap,
        remaining,
        remainingPct,
        reserve,
        usable: usableAmount({ remaining, reserve }),
        credit: acct.credit,
        rotateAt: acct.rotateAt,
        atOrPastRotate: acct.rotateAt !== undefined && acct.spent >= acct.rotateAt,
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
    const spentAtLookback = interpolateSpentAt(rawPoints, lookbackStartMs);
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
  readonly resetAtMs: number;
  readonly endMs: number;
}) {
  const { refills, burnRatePerDay, fromMs, resetAtMs, endMs } = input;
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
    const emptyAtMs =
      usable <= NEGLIGIBLE_AMOUNT ? atMs : atMs + (usable / burnRatePerDay) * DAY_MS;
    let toSpend = Math.min(usable, (burnRatePerDay * (stopMs - atMs)) / DAY_MS);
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
      if (amount <= NEGLIGIBLE_AMOUNT) continue;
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

/** Round amounts from 0 to the first one that covers `max`. */
export function budgetAxisTicks(max: number): ReadonlyArray<number> {
  const magnitude = 10 ** Math.floor(Math.log10(max / 5));
  const step = [1, 2, 5, 10].map((unit) => unit * magnitude).find((size) => size * 5 >= max)!;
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
  const endMs =
    budget.forecastEndAt === undefined
      ? periodEndMs
      : Math.max(periodEndMs, Date.parse(budget.forecastEndAt));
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
    .filter((refill) => refill.atMs > Math.max(measurementMs, checkedMs))
    .sort((left, right) => left.atMs - right.atMs);
  const { forecastPoints, firstDepletionAtMs, resetGain } = projectBalances({
    accounts,
    refills,
    burnRatePerDay,
    fromMs: sampledMs,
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
