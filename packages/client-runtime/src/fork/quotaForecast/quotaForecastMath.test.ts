import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastHistoryPoint } from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { interpolateTimelineAt } from "./quotaForecastChart.ts";
import {
  buildForecastSeries,
  buildGlobalResetOverlay,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  formatRelativeDuration,
  SEVEN_DAY_DURATION_MS,
} from "./quotaForecastMath.ts";

const HOUR_MS = 3_600_000;
const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const toIso = (tsMs: number) => DateTime.formatIso(DateTime.makeUnsafe(tsMs));

describe("quotaForecastMath", () => {
  it("computes true gross drain rate across mid-history resets and projects sawtooth refills", () => {
    // 2 Claude accounts over 2 hours:
    // acct-1 drops from 0.2 -> 0.6 (+0.4 used in 2h).
    // acct-2 resets halfway through (reset_at advances), then uses 0.2 in the second hour.
    // Total consumed across 2 accounts over 2h = 0.6 over 4 account-hours = 15% / hr pool drain.
    const history: QuotaForecastHistoryPoint[] = [
      {
        ts: (NOW_MS - 2 * HOUR_MS) / 1000,
        accounts: [
          {
            id: "a1",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.2,
                resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
              },
            },
            families: {},
          },
          {
            id: "a2",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.9,
                resetsAt: toIso(NOW_MS - 1.5 * HOUR_MS),
              },
            },
            families: {},
          },
        ],
      },
      {
        ts: (NOW_MS - HOUR_MS) / 1000,
        accounts: [
          {
            id: "a1",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.4,
                resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
              },
            },
            families: {},
          },
          {
            id: "a2",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.0,
                resetsAt: toIso(NOW_MS + 3.5 * HOUR_MS),
              },
            },
            families: {},
          },
        ],
      },
      {
        ts: NOW_MS / 1000,
        accounts: [
          {
            id: "a1",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.6,
                resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
              },
            },
            families: {},
          },
          {
            id: "a2",
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              fiveHour: {
                usedFraction: 0.2,
                resetsAt: toIso(NOW_MS + 3.5 * HOUR_MS),
              },
            },
            families: {},
          },
        ],
      },
    ];

    const result = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: 6 * HOUR_MS,
      horizonMs: 6 * HOUR_MS,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      provider: "claude",
      windowKind: "fiveHour",
      family: undefined,
      historyPoints: history,
      historyWeights: new Map(),
      liveAccounts: [
        {
          id: "a1",
          label: "Claude One",
          plan: "Max 20x",
          weight: 1,
          usedFraction: 0.6,
          resetsAtMs: NOW_MS + 2 * HOUR_MS,
        },
        {
          id: "a2",
          label: "Claude Two",
          plan: "Max 20x",
          weight: 1,
          usedFraction: 0.2,
          resetsAtMs: NOW_MS + 3.5 * HOUR_MS,
        },
      ],
    });

    expect(result.currentRemainingPct).toBeCloseTo(60, 1);
    expect(result.drainRatePctPerHour).toBeCloseTo(15, 1);
    expect(result.nextRefill).not.toBeNull();
    expect(result.nextRefill?.atMs).toBe(NOW_MS + 2 * HOUR_MS);
    expect(result.nextRefill?.accountLabels).toEqual(["Claude One"]);
    expect(result.nextRefill?.gainPct).toBeGreaterThan(30);

    // Sawtooth jump should appear as two points at NOW_MS + 2h (before and after refill)
    const jumpPoints = result.forecastPoints.filter((pt) => pt.tsMs === NOW_MS + 2 * HOUR_MS);
    expect(jumpPoints.length).toBe(2);
    expect(jumpPoints[1]!.remaining).toBeGreaterThan(jumpPoints[0]!.remaining);
    expect(jumpPoints[1]!.resetEvents?.[0]?.accountLabel).toBe("Claude One");
  });

  it("predicts exact first depletion time when drain outpaces refills", () => {
    const history: QuotaForecastHistoryPoint[] = [
      {
        ts: (NOW_MS - HOUR_MS) / 1000,
        accounts: [
          {
            id: "c1",
            provider: "codex",
            health: "healthy",
            disabled: false,
            windows: {
              sevenDay: {
                usedFraction: 0.5,
                resetsAt: toIso(NOW_MS + 5 * 24 * HOUR_MS),
              },
            },
            families: {},
          },
        ],
      },
      {
        ts: NOW_MS / 1000,
        accounts: [
          {
            id: "c1",
            provider: "codex",
            health: "healthy",
            disabled: false,
            windows: {
              sevenDay: {
                usedFraction: 0.75,
                resetsAt: toIso(NOW_MS + 5 * 24 * HOUR_MS),
              },
            },
            families: {},
          },
        ],
      },
    ];

    const result = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: 24 * HOUR_MS,
      horizonMs: 7 * 24 * HOUR_MS,
      windowDurationMs: SEVEN_DAY_DURATION_MS,
      provider: "codex",
      windowKind: "sevenDay",
      family: undefined,
      historyPoints: history,
      historyWeights: new Map(),
      liveAccounts: [
        {
          id: "c1",
          label: "Codex Main",
          plan: "ChatGPT Pro 200 Subscription",
          weight: 1,
          usedFraction: 0.75,
          resetsAtMs: NOW_MS + 5 * 24 * HOUR_MS,
        },
      ],
    });

    // 25% remaining draining at 25%/hr -> empty in 1 hour
    expect(result.drainRatePctPerHour).toBeCloseTo(25, 1);
    expect(result.firstDepletionAtMs).toBeCloseTo(NOW_MS + HOUR_MS, -2);
  });

  it("handles idle pools and Antigravity family separation without history", () => {
    const history: QuotaForecastHistoryPoint[] = [
      {
        ts: (NOW_MS - HOUR_MS) / 1000,
        accounts: [
          {
            id: "g1",
            provider: "agy",
            health: "healthy",
            disabled: false,
            windows: {},
            families: {
              gemini: {
                fiveHour: {
                  usedFraction: 0.4,
                  resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
                },
              },
              "3p": {
                fiveHour: {
                  usedFraction: 0.8,
                  resetsAt: toIso(NOW_MS + 3 * HOUR_MS),
                },
              },
            },
          },
        ],
      },
    ];

    const gemini = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: 6 * HOUR_MS,
      horizonMs: 6 * HOUR_MS,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      provider: "agy",
      windowKind: "fiveHour",
      family: "gemini",
      historyPoints: history,
      historyWeights: new Map(),
      liveAccounts: [
        {
          id: "g1",
          label: "AGY One",
          plan: "AI Ultra",
          weight: 1,
          usedFraction: 0.4,
          resetsAtMs: NOW_MS + 2 * HOUR_MS,
        },
      ],
    });

    expect(gemini.drainRatePctPerHour).toBe(0);
    expect(gemini.firstDepletionAtMs).toBeNull();
    expect(gemini.historyPoints[0]?.remaining).toBeCloseTo(60, 1);
    expect(gemini.nextRefill?.atMs).toBe(NOW_MS + 2 * HOUR_MS);
    expect(gemini.forecastPoints[gemini.forecastPoints.length - 1]?.remaining).toBeCloseTo(100, 1);
  });

  it("projects one weight-3 account like three identical accounts", () => {
    const drained = (id: string, before: number, after: number, resetHours: number) => ({
      id,
      label: id,
      plan: undefined,
      before,
      after,
      resetsAtMs: NOW_MS + resetHours * HOUR_MS,
    });
    const small = drained("small", 0.8, 0.92, 34);
    const big = (id: string) => drained(id, 0.5, 0.59, 94);
    const forecast = (accounts: ReadonlyArray<ReturnType<typeof drained> & { weight: number }>) =>
      buildForecastSeries({
        nowMs: NOW_MS,
        lookbackMs: 24 * HOUR_MS,
        horizonMs: SEVEN_DAY_DURATION_MS,
        windowDurationMs: SEVEN_DAY_DURATION_MS,
        provider: "claude",
        windowKind: "sevenDay",
        family: undefined,
        historyPoints: [
          { hoursAgo: 5, reading: "before" as const },
          { hoursAgo: 0, reading: "after" as const },
        ].map(({ hoursAgo, reading }) => ({
          ts: (NOW_MS - hoursAgo * HOUR_MS) / 1000,
          accounts: accounts.map((account) => ({
            id: account.id,
            provider: "claude",
            health: "healthy",
            disabled: false,
            windows: {
              sevenDay: {
                usedFraction: account[reading],
                resetsAt: toIso(account.resetsAtMs),
              },
            },
            families: {},
          })),
        })),
        historyWeights: new Map(accounts.map(({ id, weight }) => [id, weight])),
        liveAccounts: accounts.map((account) => ({ ...account, usedFraction: account.after })),
      });

    const weighted = forecast([
      { ...small, weight: 1 },
      { ...big("big"), weight: 3 },
    ]);
    const split = forecast(
      [small, big("big-1"), big("big-2"), big("big-3")].map((account) => ({
        ...account,
        weight: 1,
      })),
    );

    expect(weighted.currentRemainingPct).toBeCloseTo(32.75, 6);
    expect(weighted.drainRatePctPerHour).toBeCloseTo(split.drainRatePctPerHour, 6);
    expect(weighted.firstDepletionAtMs).toBeCloseTo(split.firstDepletionAtMs!, 0);
    expect(weighted.nextRefill?.gainPct).toBeCloseTo(split.nextRefill!.gainPct, 6);
    expect(weighted.historyPoints[0]?.remaining).toBeCloseTo(split.historyPoints[0]!.remaining, 6);
  });

  it("formats compact relative durations and guards non-finite forecast inputs", () => {
    expect(formatRelativeDuration(20_000)).toBe("<1m");
    expect(formatRelativeDuration(45 * 60_000)).toBe("45m");
    expect(formatRelativeDuration(2 * HOUR_MS + 15 * 60_000)).toBe("2h 15m");
    expect(formatRelativeDuration(28 * HOUR_MS)).toBe("1d 4h");
    expect(formatRelativeDuration(Number.NaN)).toBe("<1m");
    const pts = [
      { tsMs: 100, v: 10 },
      { tsMs: 200, v: 30 },
    ];
    expect(interpolateTimelineAt(pts, 150, (p) => p.v)?.value).toBe(20);
    expect(interpolateTimelineAt(pts, Number.NaN, (p) => p.v)).toBeNull();
    const bad = {
      id: "a1",
      label: "Bad",
      plan: undefined,
      weight: 0,
      usedFraction: Number.NaN,
      resetsAtMs: Number.NaN,
    };
    const result = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: 6 * HOUR_MS,
      horizonMs: 6 * HOUR_MS,
      windowDurationMs: 0,
      provider: "claude",
      windowKind: "fiveHour",
      family: undefined,
      historyPoints: [{ ts: Number.NaN, accounts: [] }],
      historyWeights: new Map([["a1", Number.NaN]]),
      liveAccounts: [bad],
    });
    expect(result.currentRemainingPct).toBe(100);
    expect(result.historyPoints).toEqual([]);
    expect(result.forecastPoints.every((pt) => Number.isFinite(pt.remaining))).toBe(true);
  });

  it("simulates subsequent normal refills after a scheduled global reset and skips banked refills", () => {
    const series = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: 2 * HOUR_MS,
      horizonMs: 24 * HOUR_MS,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      provider: "codex",
      windowKind: "fiveHour",
      family: undefined,
      historyPoints: [
        {
          ts: (NOW_MS - 2 * HOUR_MS) / 1000,
          accounts: [
            {
              id: "s:a1",
              provider: "codex",
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.1 } },
              families: {},
            },
          ],
        },
        {
          ts: NOW_MS / 1000,
          accounts: [
            {
              id: "s:a1",
              provider: "codex",
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.9 } },
              families: {},
            },
          ],
        },
      ],
      historyWeights: new Map(),
      liveAccounts: [
        {
          id: "a1",
          label: "Codex A",
          plan: undefined,
          weight: 1,
          usedFraction: 0.9,
          resetsAtMs: NOW_MS + 3 * HOUR_MS,
        },
      ],
    });

    const regular = buildGlobalResetOverlay(
      series,
      series.drainRatePctPerHour,
      {
        provider: "codex",
        kind: "scheduled",
        predictedAt: toIso(NOW_MS + 2 * HOUR_MS),
        resetType: "regular",
        trackerName: "codex-resets.com",
        trackerUrl: "https://codex-resets.com/",
      },
      FIVE_HOUR_DURATION_MS,
    );
    expect(regular?.postResetPoints.some((pt) => (pt.resetEvents?.length ?? 0) > 0)).toBe(true);
    expect(regular?.postResetPoints.at(-1)?.remaining).toBeGreaterThan(0);

    const banked = buildGlobalResetOverlay(
      series,
      series.drainRatePctPerHour,
      {
        provider: "codex",
        kind: "scheduled",
        predictedAt: toIso(NOW_MS + 2 * HOUR_MS),
        resetType: "banked",
        trackerName: "codex-resets.com",
        trackerUrl: "https://codex-resets.com/",
      },
      FIVE_HOUR_DURATION_MS,
    );
    expect(banked?.postResetPoints).toEqual([]);
  });

  it("suppresses five-hour session availability when Claude or Codex weekly quota is exhausted", () => {
    const weeklyResetMs = NOW_MS + 2 * 24 * HOUR_MS;
    const accounts = extractLiveForecastAccounts(
      new Map([
        [
          EnvironmentId.make("env-1"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready" as const,
                  auth: {
                    status: "authenticated" as const,
                    type: "subscription" as const,
                    label: "Max 20x",
                    email: "claude@example.com",
                  },
                  checkedAt: toIso(NOW_MS),
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt: toIso(NOW_MS),
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session" as const,
                        label: "Session",
                        usedPercent: 15,
                        resetsAt: toIso(NOW_MS + 3 * HOUR_MS),
                      },
                      {
                        id: "seven_day",
                        kind: "weekly" as const,
                        label: "Weekly",
                        usedPercent: 100,
                        resetsAt: toIso(weeklyResetMs),
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ]),
      "claude",
      "fiveHour",
      undefined,
      NOW_MS,
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.usedFraction).toBe(1);
    expect(accounts[0]?.resetsAtMs).toBe(weeklyResetMs);
  });

  it("restores only the unused session share when weekly resets before a partly used session", () => {
    const weeklyResetMs = NOW_MS + HOUR_MS;
    const sessionResetMs = NOW_MS + 3 * HOUR_MS;
    const accounts = extractLiveForecastAccounts(
      new Map([
        [
          EnvironmentId.make("env-1"),
          {
            entry: { target: { label: "Local" } },
            serverConfig: {
              providers: [
                {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready" as const,
                  auth: {
                    status: "authenticated" as const,
                    type: "subscription" as const,
                    label: "Max 20x",
                    email: "claude@example.com",
                  },
                  checkedAt: toIso(NOW_MS),
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt: toIso(NOW_MS),
                    windows: [
                      {
                        id: "five_hour",
                        kind: "session" as const,
                        label: "Session",
                        usedPercent: 40,
                        resetsAt: toIso(sessionResetMs),
                      },
                      {
                        id: "seven_day",
                        kind: "weekly" as const,
                        label: "Weekly",
                        usedPercent: 100,
                        resetsAt: toIso(weeklyResetMs),
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ]),
      "claude",
      "fiveHour",
      undefined,
      NOW_MS,
    );
    const series = buildForecastSeries({
      nowMs: NOW_MS,
      lookbackMs: FIVE_HOUR_DURATION_MS,
      horizonMs: FIVE_HOUR_DURATION_MS,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      provider: "claude",
      windowKind: "fiveHour",
      family: undefined,
      historyPoints: [
        {
          ts: (NOW_MS - HOUR_MS) / 1000,
          accounts: [
            {
              id: "c1",
              provider: "claude",
              health: "healthy",
              disabled: false,
              windows: {
                fiveHour: { usedFraction: 0.4, resetsAt: toIso(sessionResetMs) },
                sevenDay: { usedFraction: 1, resetsAt: toIso(weeklyResetMs) },
              },
              families: {},
            },
          ],
        },
      ],
      historyWeights: new Map(),
      liveAccounts: accounts,
    });
    expect(series.historyPoints[0]?.remaining).toBe(0);
    const afterWeekly = series.forecastPoints.filter((pt) => pt.tsMs === weeklyResetMs);
    expect(afterWeekly.at(-1)?.remaining).toBeCloseTo(60, 1);
    const afterSession = series.forecastPoints.filter((pt) => pt.tsMs === sessionResetMs);
    expect(afterSession.at(-1)?.remaining).toBeCloseTo(100, 1);
  });
});
