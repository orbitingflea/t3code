import type { QuotaForecastBudgetSnapshot } from "@t3tools/contracts/fork/quotaForecast";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  budgetAxisTicks,
  buildBudgetForecastSeries,
  formatBudgetAmount,
} from "./quotaBudgetMath.ts";

const START_ISO = "2026-12-01T08:00:00Z";
const END_ISO = "2027-01-01T08:00:00Z";
const START_MS = Date.parse(START_ISO);
const END_MS = Date.parse(END_ISO);
const DAY_MS = 24 * 3_600_000;
const toIso = (tsMs: number) => DateTime.formatIso(DateTime.makeUnsafe(tsMs));

function makeBudget(
  overrides: Partial<QuotaForecastBudgetSnapshot> = {},
): QuotaForecastBudgetSnapshot {
  return {
    id: "gcp",
    label: "GCP",
    currency: "USD",
    periodLabel: "2026-12 (PT)",
    periodStartAt: START_ISO,
    periodEndAt: END_ISO,
    checkedAt: toIso(START_MS + 22 * DAY_MS),
    billingEnabled: true,
    accounts: [
      {
        id: "acct-1",
        label: "Primary Billing",
        active: false,
        spent: 36,
        cap: 80,
        credit: 100,
        rotateAt: 70,
      },
      {
        id: "acct-2",
        label: "Secondary Billing",
        active: true,
        spent: 32,
        cap: 80,
        credit: 100,
        rotateAt: 70,
      },
    ],
    points: [
      { ts: START_MS / 1000, spent: 0 },
      { ts: (START_MS + 15 * DAY_MS) / 1000, spent: 47 },
      { ts: (START_MS + 22 * DAY_MS) / 1000, spent: 68 },
    ],
    ...overrides,
  };
}

describe("buildBudgetForecastSeries", () => {
  it("computes remaining budget, 7d burn rate, projected reset gain, and month-end reset", () => {
    const nowMs = START_MS + 22 * DAY_MS;
    const result = buildBudgetForecastSeries(makeBudget(), nowMs);

    expect(result.totalCap).toBe(160);
    expect(result.totalSpent).toBe(68);
    expect(result.totalRemaining).toBe(92);
    expect(result.nextRefill?.amount).toBeCloseTo(95, 1);
    expect(result.burnRatePerDay).toBeCloseTo(3.0, 2);
    expect(result.burnRateWindowLabel).toBe("Last 7d average");
    expect(result.series.firstDepletionAtMs).toBeNull();
    expect(result.series.startMs).toBe(START_MS);
    expect(result.series.endMs).toBe(END_MS);
    expect(result.accounts[0]?.id).toBe("acct-2");
    expect(result.accounts[0]?.active).toBe(true);

    const lastForecastPoint = result.series.forecastPoints.at(-1);
    expect(lastForecastPoint?.tsMs).toBe(END_MS);
    expect(lastForecastPoint?.remaining).toBe(160);
    expect(lastForecastPoint?.resetEvents?.length).toBe(2);
  });

  it("projects depletion before month end when burn rate exceeds remaining budget", () => {
    const nowMs = START_MS + 10 * DAY_MS;
    const budget = makeBudget({
      checkedAt: toIso(nowMs),
      accounts: [
        { id: "acct-1", label: "Primary", active: false, spent: 70, cap: 80, rotateAt: 70 },
        { id: "acct-2", label: "Secondary", active: true, spent: 50, cap: 80, rotateAt: 70 },
      ],
      points: [
        { ts: START_MS / 1000, spent: 0 },
        { ts: (START_MS + 3 * DAY_MS) / 1000, spent: 50 },
        { ts: nowMs / 1000, spent: 120 },
      ],
    });
    const result = buildBudgetForecastSeries(budget, nowMs);

    expect(result.totalRemaining).toBe(40);
    expect(result.nextRefill?.amount).toBe(160);
    expect(result.burnRatePerDay).toBeCloseTo(10.0, 2);
    expect(result.series.firstDepletionAtMs).toBeCloseTo(nowMs + 4 * DAY_MS, -3);
    expect(result.accounts.find((a) => a.id === "acct-1")?.atOrPastRotate).toBe(true);
  });

  it("uses month-to-date average during the first week or when 7d history is missing", () => {
    const firstWeekNowMs = START_MS + 3 * DAY_MS;
    const firstWeek = buildBudgetForecastSeries(
      makeBudget({
        checkedAt: toIso(firstWeekNowMs),
        accounts: [{ id: "acct-1", label: "Primary", active: true, spent: 15, cap: 80 }],
        points: [
          { ts: START_MS / 1000, spent: 0 },
          { ts: firstWeekNowMs / 1000, spent: 15 },
        ],
      }),
      firstWeekNowMs,
    );

    expect(firstWeek.burnRateWindowLabel).toBe("Month-to-date average");
    expect(firstWeek.burnRatePerDay).toBeCloseTo(5.0, 2);
    expect(formatBudgetAmount(firstWeek.totalRemaining, "USD")).toBe("$65");
    expect(formatBudgetAmount(65.4, "USD")).toBe("$65.4");
    expect(formatBudgetAmount(160, "USD")).toBe("$160");

    const singlePointNowMs = START_MS + 20 * DAY_MS;
    const singlePoint = buildBudgetForecastSeries(
      makeBudget({
        checkedAt: toIso(singlePointNowMs),
        accounts: [{ id: "acct-1", label: "Primary", active: true, spent: 40, cap: 80 }],
        points: [{ ts: singlePointNowMs / 1000, spent: 40 }],
      }),
      singlePointNowMs,
    );
    expect(singlePoint.burnRateWindowLabel).toBe("Month-to-date average");
    expect(singlePoint.burnRatePerDay).toBeCloseTo(2.0, 2);
  });

  it("ends history at the last sample and forecasts from there when billing data lags", () => {
    const nowMs = START_MS + 22 * DAY_MS;
    const sampledMs = nowMs - 8 * 3_600_000;
    const { series, ...result } = buildBudgetForecastSeries(
      makeBudget({
        points: [
          { ts: START_MS / 1000, spent: 0 },
          { ts: (sampledMs - 7 * DAY_MS) / 1000, spent: 47 },
          { ts: sampledMs / 1000, spent: 68 },
        ],
      }),
      nowMs,
    );

    expect(series.nowMs).toBe(nowMs);
    expect(series.historyPoints.at(-1)).toMatchObject({ tsMs: sampledMs, remaining: 92 });
    expect(series.forecastPoints[0]).toMatchObject({ tsMs: sampledMs, remaining: 92 });
    expect(result.burnRatePerDay).toBeCloseTo(3, 6);
  });

  it("keeps over-cap accounts isolated, attributes reset only to used accounts, and honors stale checkedAt", () => {
    const checkedMs = START_MS + 15 * DAY_MS;
    const staleNowMs = START_MS + 20 * DAY_MS;
    const result = buildBudgetForecastSeries(
      makeBudget({
        checkedAt: toIso(checkedMs),
        accounts: [
          { id: "acct-1", label: "Exhausted", active: false, spent: 100, cap: 80 },
          { id: "acct-2", label: "Unused", active: true, spent: 0, cap: 80 },
        ],
        points: [
          { ts: START_MS / 1000, spent: 0 },
          { ts: (checkedMs - 7 * DAY_MS) / 1000, spent: 100 },
          { ts: checkedMs / 1000, spent: 100 },
        ],
      }),
      staleNowMs,
    );

    expect(result.totalRemaining).toBe(80);
    expect(result.nextRefill?.amount).toBe(80);
    expect(result.burnRatePerDay).toBe(0);
    expect(result.series.nowMs).toBe(staleNowMs);
    expect(result.series.historyPoints.at(-1)?.tsMs).toBe(checkedMs);
    expect(result.series.forecastPoints[0]?.tsMs).toBe(checkedMs);
    const resetEvents = result.series.forecastPoints.at(-1)?.resetEvents ?? [];
    expect(resetEvents).toHaveLength(1);
    expect(resetEvents[0]?.accountId).toBe("acct-1");
    expect(resetEvents[0]?.gain).toBeCloseTo(80, 2);
  });

  it("projects only the scheduled refills and never spends an account's reserve", () => {
    const nowMs = START_MS + 24 * DAY_MS;
    const refillMs = START_MS + 34 * DAY_MS;
    const endMs = START_MS + 40 * DAY_MS;
    const budget = makeBudget({
      checkedAt: toIso(nowMs),
      forecastEndAt: toIso(endMs),
      accounts: [
        { id: "acct-1", label: "Primary", active: true, spent: 60, cap: 100, reserve: 10 },
        { id: "acct-2", label: "Secondary", active: false, spent: 80, cap: 100, reserve: 10 },
      ],
      points: [
        { ts: START_MS / 1000, spent: 0 },
        { ts: (nowMs - 7 * DAY_MS) / 1000, spent: 105 },
        { ts: nowMs / 1000, spent: 140 },
      ],
      refills: [
        { at: toIso(nowMs - DAY_MS), amount: 50, accountId: "acct-2", accountLabel: "Secondary" },
        { at: toIso(refillMs), amount: 100, accountId: "acct-1", accountLabel: "Primary" },
      ],
    });
    const result = buildBudgetForecastSeries(budget, nowMs);

    expect(result).toMatchObject({ totalRemaining: 60, totalUsable: 40, totalReserve: 20 });
    expect(result.nextRefill).toEqual({ atMs: refillMs, amount: 100 });
    expect(result.series.endMs).toBe(endMs);
    expect(result.series.firstDepletionAtMs).toBe(nowMs + 8 * DAY_MS);
    expect(
      result.series.forecastPoints.map((point) => [
        (point.tsMs - nowMs) / DAY_MS,
        point.remaining,
        point.resetEvents?.[0]?.gain,
      ]),
    ).toEqual([
      [0, 60, undefined],
      [8, 20, undefined],
      [10, 20, undefined],
      [10, 120, 100],
      [16, 90, undefined],
    ]);

    // A cached snapshot keeps its refill, as its chart does, after the refill time passes,
    // and clears pre-refill depletion once the due refill restores usable funds.
    const cached = buildBudgetForecastSeries(budget, refillMs + DAY_MS);
    expect(cached.nextRefill).toEqual(result.nextRefill);
    expect(cached.series.forecastPoints[0]?.tsMs).toBe(nowMs);
    expect(cached.series.nowMs).toBe(refillMs + DAY_MS);
    expect(cached.series.firstDepletionAtMs).toBeNull();

    const noRefills = buildBudgetForecastSeries({ ...budget, refills: [] }, nowMs);
    expect(noRefills.nextRefill).toBeNull();
    expect(noRefills.series.forecastPoints.at(-1)).toMatchObject({ tsMs: endMs, remaining: 20 });

    const exactEndMs = nowMs + 8 * DAY_MS;
    const exactEnd = buildBudgetForecastSeries(
      { ...budget, forecastEndAt: toIso(exactEndMs), refills: [] },
      nowMs,
    );
    expect(exactEnd.series.firstDepletionAtMs).toBe(exactEndMs);

    const laggingClock = buildBudgetForecastSeries(budget, nowMs - 2 * DAY_MS);
    expect(laggingClock.nextRefill).toEqual(result.nextRefill);
  });

  it("handles zero-cap axis ticks and non-finite forecast inputs without NaN", () => {
    for (const value of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(budgetAxisTicks(value)).toEqual([0, 1]);
    }
    expect(formatBudgetAmount(Number.NaN, "USD")).toBe("$0");
    const nowMs = START_MS + 10 * DAY_MS;
    const result = buildBudgetForecastSeries(
      makeBudget({
        forecastEndAt: "bad",
        accounts: [
          { id: "z", label: "Z", active: true, spent: Number.NaN, cap: 0, reserve: Number.NaN },
        ],
        refills: [
          { at: toIso(nowMs + DAY_MS), amount: Number.NaN, accountId: "z", accountLabel: "Z" },
        ],
      }),
      nowMs,
    );
    expect(result).toMatchObject({
      totalCap: 0,
      totalRemaining: 0,
      burnRatePerDay: 0,
      nextRefill: null,
      series: { endMs: END_MS, nowMs },
    });
  });
});
