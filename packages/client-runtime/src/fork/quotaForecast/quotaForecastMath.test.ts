import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastHistoryPoint } from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { interpolateTimelineAt, layoutForecastChart } from "./quotaForecastChart.ts";
import {
  buildForecastSeries,
  buildGlobalResetOverlay,
  collectHistoryWeights,
  createHistoryAccountCanonicalizer,
  extractLiveForecastAccounts,
  FIVE_HOUR_DURATION_MS,
  formatRelativeDuration,
  mergeHistoryPoints,
  SEVEN_DAY_DURATION_MS,
} from "./quotaForecastMath.ts";

const HOUR_MS = 3_600_000;
const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const toIso = (tsMs: number) => DateTime.formatIso(DateTime.makeUnsafe(tsMs));

function makeCodexPresentations(usageLimits: ServerProviderUsageLimits): LimitPresentations {
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "subscription",
      email: "codex@example.com",
    },
    checkedAt: usageLimits.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
  return new Map([
    [
      EnvironmentId.make("env-1"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: { providers: [provider], usageLimitSources: [] },
      },
    ],
  ]);
}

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

  it("keeps reported usage for expired windows in live and history until fresh data arrives", () => {
    const expiredReset = toIso(NOW_MS - 30 * 60_000);
    const presentations = makeCodexPresentations({
      checkedAt: toIso(NOW_MS - 2 * HOUR_MS),
      windows: [
        {
          id: "primary",
          label: "Session",
          kind: "session",
          usedPercent: 100,
          resetsAt: expiredReset,
        },
      ],
    });

    const pool = collectLimitPools(collectLimitAccounts(presentations), NOW_MS).find(
      (item) => item.driver === "codex",
    );
    const live = extractLiveForecastAccounts(pool, "codex", "fiveHour", undefined, NOW_MS);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ usedFraction: 1, resetsAtMs: null });

    const series = buildForecastSeries({
      provider: "codex",
      windowKind: "fiveHour",
      family: undefined,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      nowMs: NOW_MS,
      lookbackMs: FIVE_HOUR_DURATION_MS,
      horizonMs: FIVE_HOUR_DURATION_MS,
      historyPoints: [
        {
          ts: (NOW_MS - 10 * 60_000) / 1000,
          accounts: [
            {
              id: "hub:a1",
              provider: "codex",
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 1, resetsAt: expiredReset } },
              families: {},
            },
          ],
        },
      ],
      historyWeights: new Map(),
      liveAccounts: live,
    });
    expect(series.historyPoints[0]?.remaining).toBe(0);
    expect(series.forecastPoints[0]?.remaining).toBe(0);
  });

  it("weights historical readings with plan capacities for accounts in the selected window", () => {
    const weeklyWindow = {
      id: "secondary",
      label: "Weekly",
      kind: "weekly" as const,
      usedPercent: 25,
      resetsAt: toIso(NOW_MS + 24 * HOUR_MS),
    };
    const sessionWindow = {
      id: "primary",
      label: "Session",
      kind: "session" as const,
      usedPercent: 10,
      resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
    };
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub"),
        label: "Hub",
        kind: "pool",
        checkedAt: toIso(NOW_MS),
        accounts: [
          {
            id: "plus",
            driver: ProviderDriverKind.make("codex"),
            plan: "ChatGPT Plus Subscription",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [sessionWindow, weeklyWindow] },
          },
          {
            id: "pro200",
            driver: ProviderDriverKind.make("codex"),
            plan: "ChatGPT Pro 200 Subscription",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [sessionWindow, weeklyWindow] },
          },
          {
            id: "session-only-unknown",
            driver: ProviderDriverKind.make("codex"),
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [sessionWindow] },
          },
        ],
      },
    ];

    const weeklyWeights = collectHistoryWeights(sources, "sevenDay");
    expect(weeklyWeights.get("hub:plus")).toBe(1);
    expect(weeklyWeights.get("hub:pro200")).toBe(20);
    expect(weeklyWeights.has("hub:session-only-unknown")).toBe(false);

    const sessionWeights = collectHistoryWeights(sources, "fiveHour");
    expect(sessionWeights.get("hub:plus")).toBe(1);
    expect(sessionWeights.get("hub:pro200")).toBe(1);
  });

  it("preserves the original session reset after a partial refill following weekly exhaustion", () => {
    const weeklyResetMs = NOW_MS + 2 * HOUR_MS;
    const sessionResetMs = NOW_MS + 4 * HOUR_MS;
    const presentations = makeCodexPresentations({
      checkedAt: toIso(NOW_MS),
      windows: [
        {
          id: "primary",
          label: "Session",
          kind: "session",
          usedPercent: 40,
          resetsAt: toIso(sessionResetMs),
        },
        {
          id: "secondary",
          label: "Weekly",
          kind: "weekly",
          usedPercent: 100,
          resetsAt: toIso(weeklyResetMs),
        },
      ],
    });

    const pool = collectLimitPools(collectLimitAccounts(presentations), NOW_MS).find(
      (item) => item.driver === "codex",
    );
    const live = extractLiveForecastAccounts(pool, "codex", "fiveHour", undefined, NOW_MS);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      usedFraction: 1,
      resetsAtMs: weeklyResetMs,
      nextResetRemaining: 0.6,
      followingResetAtMs: sessionResetMs,
    });

    const series = buildForecastSeries({
      provider: "codex",
      windowKind: "fiveHour",
      family: undefined,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      nowMs: NOW_MS,
      lookbackMs: FIVE_HOUR_DURATION_MS,
      horizonMs: 6 * HOUR_MS,
      historyPoints: [],
      historyWeights: new Map(),
      liveAccounts: live,
    });

    const resetPoints = series.forecastPoints.filter((pt) => (pt.resetEvents?.length ?? 0) > 0);
    expect(resetPoints.map((pt) => [pt.tsMs, pt.remaining])).toEqual([
      [weeklyResetMs, 60],
      [sessionResetMs, 100],
    ]);
  });

  it("matches coincident tooltip refills by timestamp rather than chart pixel width", () => {
    const dayMs = 24 * HOUR_MS;
    const startMs = NOW_MS - 2 * dayMs;
    const endMs = NOW_MS + 14 * dayMs;
    const globalResetMs = NOW_MS + 3 * dayMs;
    const nearbyRefillMs = globalResetMs + 20 * 60_000;
    const series = {
      historyPoints: [{ tsMs: startMs, remaining: 80, phase: "history" as const }],
      forecastPoints: [
        { tsMs: NOW_MS, remaining: 50, phase: "forecast" as const },
        { tsMs: nearbyRefillMs, remaining: 40, phase: "forecast" as const },
        {
          tsMs: nearbyRefillMs,
          remaining: 75,
          phase: "forecast" as const,
          resetEvents: [{ accountId: "a1", accountLabel: "Acct 1", gain: 35 }],
        },
        { tsMs: endMs, remaining: 60, phase: "forecast" as const },
      ],
      firstDepletionAtMs: null,
      startMs,
      nowMs: NOW_MS,
      endMs,
    };
    const globalReset = {
      provider: "codex" as const,
      kind: "scheduled" as const,
      predictedAtMs: globalResetMs,
      resetType: "regular" as const,
      trackerName: "codex-resets.com",
      trackerUrl: "https://codex-resets.com/",
      postResetPoints: [
        { tsMs: globalResetMs, remaining: 42, phase: "forecast" as const },
        { tsMs: globalResetMs, remaining: 100, phase: "forecast" as const },
      ],
    };

    const narrow = layoutForecastChart(
      series,
      { left: 20, right: 300, top: 10, bottom: 140 },
      100,
      globalReset,
    );
    const readout = narrow.sampleAt(narrow.globalResetMarker!.x);
    expect(readout?.globalReset?.predictedAtMs).toBe(globalResetMs);
    expect(readout?.resetEvents).toEqual([]);
  });

  it("preserves expired reset timestamps, clears omitted windows, and breaks drain across outages", () => {
    const expiredReset = toIso(NOW_MS - 90 * 60_000);
    const nextReset = toIso(NOW_MS + 4 * HOUR_MS);
    const acctPoint = (
      id: string,
      provider: "codex" | "claude",
      windows: QuotaForecastHistoryPoint["accounts"][number]["windows"],
      health: "healthy" | "needs_login" = "healthy",
    ) => ({ id, provider, health, disabled: false, windows, families: {} });

    const postReset = buildForecastSeries({
      provider: "codex",
      windowKind: "fiveHour",
      family: undefined,
      windowDurationMs: FIVE_HOUR_DURATION_MS,
      nowMs: NOW_MS,
      lookbackMs: FIVE_HOUR_DURATION_MS,
      horizonMs: FIVE_HOUR_DURATION_MS,
      historyPoints: [
        {
          ts: (NOW_MS - HOUR_MS) / 1000,
          accounts: [
            acctPoint("a1", "codex", { fiveHour: { usedFraction: 1, resetsAt: expiredReset } }),
          ],
        },
        {
          ts: NOW_MS / 1000,
          accounts: [
            acctPoint("a1", "codex", { fiveHour: { usedFraction: 0.2, resetsAt: nextReset } }),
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
          usedFraction: 0.2,
          resetsAtMs: NOW_MS + 4 * HOUR_MS,
        },
      ],
    });
    expect(postReset.drainRatePctPerHour).toBeCloseTo(20, 1);

    const interrupted = buildForecastSeries({
      provider: "claude",
      windowKind: "sevenDay",
      family: undefined,
      windowDurationMs: SEVEN_DAY_DURATION_MS,
      nowMs: NOW_MS,
      lookbackMs: 6 * HOUR_MS,
      horizonMs: SEVEN_DAY_DURATION_MS,
      historyPoints: [
        {
          ts: (NOW_MS - 4 * HOUR_MS) / 1000,
          accounts: [
            acctPoint("a1", "claude", { sevenDay: { usedFraction: 0.2 } }),
            acctPoint("a2", "claude", { sevenDay: { usedFraction: 0.8 } }),
          ],
        },
        {
          ts: (NOW_MS - 2 * HOUR_MS) / 1000,
          accounts: [acctPoint("a1", "claude", {}, "needs_login"), acctPoint("a2", "claude", {})],
        },
        {
          ts: (NOW_MS - HOUR_MS) / 1000,
          accounts: [acctPoint("a1", "claude", { sevenDay: { usedFraction: 0.4 } })],
        },
        {
          ts: NOW_MS / 1000,
          accounts: [acctPoint("a1", "claude", { sevenDay: { usedFraction: 0.6 } })],
        },
      ],
      historyWeights: new Map(),
      liveAccounts: [
        {
          id: "a1",
          label: "Claude A",
          plan: undefined,
          weight: 1,
          usedFraction: 0.6,
          resetsAtMs: NOW_MS + 24 * HOUR_MS,
        },
      ],
    });
    expect(interrupted.drainRatePctPerHour).toBeCloseTo(20, 1);
    expect(
      interrupted.historyPoints.find((pt) => pt.tsMs === NOW_MS - HOUR_MS)?.remaining,
    ).toBeCloseTo(60, 1);
  });

  it("canonicalizes duplicate pool accounts and aligns history weights across unavailable and native accounts", () => {
    const weeklyWindow = {
      id: "secondary",
      label: "Weekly",
      kind: "weekly" as const,
      usedPercent: 25,
      resetsAt: toIso(NOW_MS + 24 * HOUR_MS),
    };
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub-a"),
        label: "Hub A",
        kind: "pool",
        checkedAt: toIso(NOW_MS),
        accounts: [
          {
            id: "pro-ok",
            driver: ProviderDriverKind.make("codex"),
            email: "Shared@Example.com",
            workspaceId: "ws-1",
            plan: "ChatGPT Pro 200 Subscription",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
          {
            id: "pro-down",
            driver: ProviderDriverKind.make("codex"),
            plan: "ChatGPT Pro 200 Subscription",
            usageLimits: {
              checkedAt: toIso(NOW_MS),
              windows: [],
              unavailable: { reason: "probeFailed", message: "timeout" },
            },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("hub-b"),
        label: "Hub B",
        kind: "pool",
        checkedAt: toIso(NOW_MS),
        accounts: [
          {
            id: "dup-acct",
            driver: ProviderDriverKind.make("codex"),
            email: "shared@example.com",
            workspaceId: "ws-1",
            plan: "ChatGPT Pro 200 Subscription",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
        ],
      },
    ];

    const canonicalIdFor = createHistoryAccountCanonicalizer(undefined, sources);
    const hubASource = {
      sourceId: UsageLimitSourceId.make("hub-a"),
      label: "Hub A",
      truncated: false,
      points: [
        {
          ts: (NOW_MS - 2 * HOUR_MS) / 1000,
          accounts: [
            {
              id: "pro-ok",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { sevenDay: { usedFraction: 0.25 } },
              families: {},
            },
          ],
        },
        {
          ts: NOW_MS / 1000,
          accounts: [
            {
              id: "pro-ok",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { sevenDay: { usedFraction: 0.25 } },
              families: {},
            },
          ],
        },
      ],
    };
    const hubBSource = {
      sourceId: UsageLimitSourceId.make("hub-b"),
      label: "Hub B",
      truncated: false,
      points: [
        {
          ts: (NOW_MS - HOUR_MS) / 1000,
          accounts: [
            {
              id: "dup-acct",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { sevenDay: { usedFraction: 0.1 } },
              families: {},
            },
          ],
        },
        {
          ts: NOW_MS / 1000,
          accounts: [
            {
              id: "dup-acct",
              provider: "codex" as const,
              health: "error",
              disabled: false,
              windows: {},
              families: {},
            },
          ],
        },
      ],
    };
    const merged = mergeHistoryPoints([hubASource, hubBSource], canonicalIdFor, {
      windowKind: "sevenDay",
    });
    const mergedReversed = mergeHistoryPoints([hubBSource, hubASource], canonicalIdFor, {
      windowKind: "sevenDay",
    });
    expect(merged.map((pt) => pt.ts)).toEqual([(NOW_MS - 2 * HOUR_MS) / 1000, NOW_MS / 1000]);
    expect(mergedReversed.map((pt) => pt.ts)).toEqual(merged.map((pt) => pt.ts));
    expect(merged[1]?.accounts).toHaveLength(1);
    expect(merged[1]?.accounts[0]?.id).toBe("codex:shared@example.com:ws-1");
    expect(merged[1]?.accounts[0]?.health).toBe("healthy");

    const unavailableWeights = collectHistoryWeights(sources, "sevenDay");
    expect(unavailableWeights.get("codex:shared@example.com:ws-1")).toBe(20);
    expect(unavailableWeights.get("hub-a:pro-down")).toBe(20);

    const nativePresentations = makeCodexPresentations({
      checkedAt: toIso(NOW_MS),
      windows: [weeklyWindow],
    });
    const alignedWeights = collectHistoryWeights(sources, "sevenDay", {
      presentations: nativePresentations,
    });
    expect(alignedWeights.get("codex:shared@example.com:ws-1")).toBe(1);
    expect(alignedWeights.get("hub-a:pro-down")).toBe(1);
  });

  it("separates providers with matching ids, filters source selection to the forecast range, and keeps usable same-timestamp readings", () => {
    const weeklyWindow = {
      id: "secondary",
      label: "Weekly",
      kind: "weekly" as const,
      usedPercent: 20,
      resetsAt: toIso(NOW_MS + 24 * HOUR_MS),
    };
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("pool-a"),
        label: "Pool A",
        kind: "pool",
        checkedAt: toIso(NOW_MS),
        accounts: [
          {
            id: "shared-id",
            driver: ProviderDriverKind.make("claudeAgent"),
            email: "claude@example.com",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
          {
            id: "shared-id",
            driver: ProviderDriverKind.make("codex"),
            email: "codex@example.com",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
          {
            id: "alias-1",
            driver: ProviderDriverKind.make("codex"),
            email: "codex@example.com",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
        ],
      },
      {
        id: UsageLimitSourceId.make("pool-b"),
        label: "Pool B",
        kind: "pool",
        checkedAt: toIso(NOW_MS),
        accounts: [
          {
            id: "codex-b",
            driver: ProviderDriverKind.make("codex"),
            email: "codex@example.com",
            usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
          },
        ],
      },
    ];

    const canonicalIdFor = createHistoryAccountCanonicalizer(undefined, sources);
    const poolAHistory = {
      sourceId: UsageLimitSourceId.make("pool-a"),
      label: "Pool A",
      truncated: false,
      points: [
        {
          ts: (NOW_MS - HOUR_MS) / 1000,
          accounts: [
            {
              id: "shared-id",
              provider: "claude" as const,
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.3 } },
              families: {},
            },
            {
              id: "shared-id",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.4 } },
              families: {},
            },
            {
              id: "alias-1",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: {},
              families: {},
            },
          ],
        },
      ],
    };
    const poolBHistory = {
      sourceId: UsageLimitSourceId.make("pool-b"),
      label: "Pool B",
      truncated: false,
      points: [
        {
          ts: (NOW_MS - 30 * HOUR_MS) / 1000,
          accounts: [
            {
              id: "codex-b",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.1 } },
              families: {},
            },
          ],
        },
        {
          ts: (NOW_MS - 29 * HOUR_MS) / 1000,
          accounts: [
            {
              id: "codex-b",
              provider: "codex" as const,
              health: "healthy",
              disabled: false,
              windows: { fiveHour: { usedFraction: 0.2 } },
              families: {},
            },
          ],
        },
      ],
    };

    const merged = mergeHistoryPoints([poolBHistory, poolAHistory], canonicalIdFor, {
      windowKind: "fiveHour",
      startMs: NOW_MS - FIVE_HOUR_DURATION_MS,
      endMs: NOW_MS + 60_000,
    });
    expect(merged).toHaveLength(1);
    const byProvider = new Map(merged[0]!.accounts.map((acct) => [acct.provider, acct]));
    expect(byProvider.get("claude")?.id).toBe("claudeAgent:claude@example.com");
    expect(byProvider.get("codex")?.id).toBe("codex:codex@example.com");
    expect(byProvider.get("codex")?.windows.fiveHour?.usedFraction).toBe(0.4);
  });

  it("matches live pool identity, tie-breaking, empty-window exclusion, and explicit weights across hub mirrors", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const weeklyWindow = {
      id: "secondary",
      label: "Weekly",
      kind: "weekly" as const,
      usedPercent: 30,
      resetsAt: toIso(NOW_MS + 24 * HOUR_MS),
    };
    const sessionWindow = {
      id: "primary",
      label: "Session",
      kind: "session" as const,
      usedPercent: 20,
      resetsAt: toIso(NOW_MS + 2 * HOUR_MS),
    };
    const remoteEndpoint = "https://shared-hub.example";
    const sourceA: UsageLimitSourceSnapshots[number] = {
      id: UsageLimitSourceId.make("hub-a"),
      label: "Hub A",
      kind: "pool",
      endpoint: remoteEndpoint,
      checkedAt: toIso(NOW_MS),
      accounts: [
        {
          id: "anon-1",
          driver: ProviderDriverKind.make("codex"),
          workspaceId: "ws-1",
          plan: "ChatGPT Pro 200 Subscription",
          quotaWeights: { sevenDay: 3 },
          usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
        },
        {
          id: "empty-report",
          driver: ProviderDriverKind.make("codex"),
          email: "tied@example.com",
          plan: "ChatGPT Pro 200 Subscription",
          usageLimits: { checkedAt: toIso(NOW_MS), windows: [weeklyWindow] },
        },
      ],
    };
    const sourceB: UsageLimitSourceSnapshots[number] = {
      id: UsageLimitSourceId.make("hub-b"),
      label: "Hub B",
      kind: "pool",
      endpoint: remoteEndpoint,
      checkedAt: toIso(NOW_MS),
      accounts: [
        {
          id: "anon-1",
          driver: ProviderDriverKind.make("codex"),
          workspaceId: "ws-1",
          plan: "ChatGPT Plus Subscription",
          quotaWeights: { sevenDay: 9 },
          usageLimits: { checkedAt: toIso(NOW_MS), windows: [sessionWindow] },
        },
        {
          id: "empty-report",
          driver: ProviderDriverKind.make("codex"),
          email: "tied@example.com",
          plan: "ChatGPT Plus Subscription",
          usageLimits: { checkedAt: toIso(NOW_MS + 60_000), windows: [] },
        },
      ],
    };
    const presentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Env A" } },
          serverConfig: { providers: [], usageLimitSources: [sourceA] },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Env B" } },
          serverConfig: { providers: [], usageLimitSources: [sourceB] },
        },
      ],
    ]);

    const liveAccounts = collectLimitAccounts(presentations);
    const livePool = collectLimitPools(liveAccounts, NOW_MS).find(
      (item) => item.driver === "codex",
    );
    const liveWeekly = livePool?.windows.find((w) => w.kind === "weekly");
    const liveAnonWeight = liveWeekly?.members.find((m) =>
      m.account.key.endsWith("anon-1:ws-1"),
    )?.weight;

    const selectedWeightSources = [
      { ...sourceA, scopeKey: `${envA}:${sourceA.id}`, environmentId: envA },
    ];
    const canonicalIdFor = createHistoryAccountCanonicalizer(presentations, selectedWeightSources);
    const anonKey = canonicalIdFor(
      `${envA}:${sourceA.id}:anon-1`,
      "codex",
      `${envA}:${sourceA.id}`,
      "anon-1",
    );
    expect(anonKey).toBe(`${remoteEndpoint}:codex:anon-1:ws-1`);

    const weights = collectHistoryWeights(selectedWeightSources, "sevenDay", {
      presentations,
      provider: "codex",
    });
    expect(weights.get(anonKey)).toBe(liveAnonWeight);
    expect(weights.get(anonKey)).toBe(9);

    const planOnlyPresentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Env A" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...sourceA,
                accounts: sourceA.accounts.map(({ quotaWeights: _ignored, ...rest }) => rest),
              },
            ],
          },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Env B" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...sourceB,
                accounts: sourceB.accounts.map(({ quotaWeights: _ignored, ...rest }) => rest),
              },
            ],
          },
        },
      ],
    ]);
    const planWeights = collectHistoryWeights([], "sevenDay", {
      presentations: planOnlyPresentations,
      provider: "codex",
    });
    expect(planWeights.get(`${remoteEndpoint}:codex:anon-1:ws-1`)).toBe(20);
    expect(planWeights.get("codex:tied@example.com")).toBe(20);
  });
});
