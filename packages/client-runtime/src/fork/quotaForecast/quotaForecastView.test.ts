import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  QuotaForecastBudgetSnapshot,
  QuotaForecastProvider,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ServerProvider } from "@t3tools/contracts/server";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { layoutForecastChart } from "./quotaForecastChart.ts";
import type { QuotaForecastHistoryEntry } from "./quotaForecastQueries.ts";
import {
  buildBudgetLimitsPanelView,
  buildProviderLimitsPanelView,
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  FORECAST_PROVIDERS,
  partitionProviderLimitWindows,
  type QuotaForecastPreferences,
  selectProviderLimitsQuery,
} from "./quotaForecastView.ts";

const CHECKED_AT = "2026-12-20T11:59:00.000Z";
const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

const FIVE_HOUR_WINDOW = {
  id: "five_hour",
  kind: "session" as const,
  label: "Session",
  usedPercent: 20,
  windowDurationMins: 300,
  resetsAt: "2026-12-20T15:00:00.000Z",
};

const WEEKLY_WINDOW = {
  id: "seven_day",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 30,
  windowDurationMins: 10_080,
  resetsAt: "2026-12-23T12:00:00.000Z",
};

function makeProvider(
  driver: "claudeAgent" | "codex" | "antigravity",
  windows: ServerProviderUsageLimits["windows"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "subscription",
      label: "Pro",
      email: `${driver}@example.com`,
    },
    checkedAt: CHECKED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: CHECKED_AT, windows },
  };
}

function makePresentation(
  label: string,
  providers: ReadonlyArray<ServerProvider> = [],
  connection: Partial<EnvironmentPresentationWithProviders["connection"]> = {},
  usageLimitSources: UsageLimitSourceSnapshots = [],
): EnvironmentPresentationWithProviders {
  return {
    entry: { target: { _tag: "PrimaryConnectionTarget", label } },
    connection: { phase: "connected", ...connection },
    serverConfig: {
      providers,
      usageLimitSources,
      settings: { usageLimitSources: {} },
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;
}

function buildPanel(input: {
  readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;
  readonly providerId: QuotaForecastProvider;
  readonly preferences?: QuotaForecastPreferences;
  readonly expanded?: boolean;
  readonly familyOverride?: string;
  readonly histories?: ReadonlyArray<QuotaForecastHistoryEntry>;
  readonly nowMs?: number;
}) {
  const {
    presentations,
    providerId,
    preferences = DEFAULT_QUOTA_FORECAST_PREFERENCES,
    expanded = false,
    familyOverride,
    histories = [],
    nowMs = NOW_MS,
  } = input;
  const driver = FORECAST_PROVIDERS.find((item) => item.id === providerId)!.driver;
  const pool = collectLimitPools(collectLimitAccounts(presentations), nowMs).find(
    (item) => item.driver === driver,
  );
  const query = selectProviderLimitsQuery({
    presentations,
    pool,
    providerId,
    preferences,
    expanded,
    familyOverride,
    nowMs,
  });
  return buildProviderLimitsPanelView({
    presentations,
    query,
    histories,
    nowMs,
  });
}

function makeBudget(id: string, accountLabel: string): QuotaForecastBudgetSnapshot {
  return {
    id,
    label: id.toUpperCase(),
    currency: "USD",
    periodLabel: "2026-12 (PT)",
    periodStartAt: "2026-12-01T08:00:00Z",
    periodEndAt: "2027-01-01T08:00:00Z",
    checkedAt: CHECKED_AT,
    billingEnabled: true,
    accounts: [{ id: `${id}-acct`, label: accountLabel, active: true, spent: 25, cap: 100 }],
    points: [],
  };
}

describe("quotaForecastView", () => {
  it("keeps small budget axis tick labels distinct", () => {
    const envId = EnvironmentId.make("env-1");
    const presentations = new Map([[envId, makePresentation("Local")]]);
    const tinyBudget: QuotaForecastBudgetSnapshot = {
      ...makeBudget("tiny", "Tiny Billing"),
      accounts: [{ id: "tiny-acct", label: "Tiny Billing", active: true, spent: 0.04, cap: 0.1 }],
    };
    const tinyPanel = buildBudgetLimitsPanelView(
      presentations,
      { environmentId: envId, budget: tinyBudget },
      new Set(),
      NOW_MS,
    );
    expect(tinyPanel.view?.yTicks.map((tick) => tick.label)).toEqual([
      "$0",
      "$0.02",
      "$0.04",
      "$0.06",
      "$0.08",
      "$0.10",
    ]);

    const zeroBudget = {
      ...makeBudget("zero", "Zero"),
      accounts: [{ id: "z", label: "Zero", active: true, spent: 0, cap: 0 }],
    };
    const zeroView = buildBudgetLimitsPanelView(
      presentations,
      { environmentId: envId, budget: zeroBudget },
      new Set(),
      NOW_MS,
    ).view!;
    expect(zeroView.yTicks.map((tick) => tick.label)).toEqual(["$0", "$1"]);
    const chart = layoutForecastChart(
      zeroView.series,
      { left: 40, right: 240, top: 20, bottom: 200 },
      1,
    );
    expect(Number.isFinite(chart.toY(0))).toBe(true);
    expect(chart.sampleAt(100)?.remaining).toBe(0);
  });

  it("builds merged provider panel views with session fallback, reset-conditional takeaway, and active family partitioning", () => {
    const envId = EnvironmentId.make("env-1");
    const sessionOnly = new Map([
      [envId, makePresentation("Local", [makeProvider("claudeAgent", [FIVE_HOUR_WINDOW])])],
    ]);
    const fallbackPanel = buildPanel({
      presentations: sessionOnly,
      providerId: "claude",
    });
    expect(fallbackPanel.horizon.label).toBe("5h");
    expect(fallbackPanel.canSwitchWindow).toBe(false);
    expect(fallbackPanel.takeaway).toBeNull();

    const codexMonthlyOnly = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("codex", [
            {
              id: "primary",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 25,
              resetsAt: "2027-01-01T00:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    expect(
      buildPanel({
        presentations: codexMonthlyOnly,
        providerId: "codex",
      }).view,
    ).toBeNull();

    const weightedCodex = new Map([
      [
        envId,
        makePresentation("Local", [
          {
            ...makeProvider("codex", [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 100 }]),
            instanceId: ProviderInstanceId.make("codex-plus"),
            auth: {
              status: "authenticated",
              type: "subscription",
              label: "ChatGPT Plus Subscription",
              email: "plus@example.com",
            },
          },
          {
            ...makeProvider("codex", [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 0 }]),
            instanceId: ProviderInstanceId.make("codex-pro"),
            auth: {
              status: "authenticated",
              type: "subscription",
              label: "ChatGPT Pro 200 Subscription",
              email: "pro@example.com",
            },
          },
        ]),
      ],
    ]);
    const weightedPanel = buildPanel({
      presentations: weightedCodex,
      providerId: "codex",
    });
    expect(Math.round(weightedPanel.remainingPct ?? 0)).toBe(95);

    const blockedSession = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("codex", [
            {
              ...FIVE_HOUR_WINDOW,
              id: "primary",
              usedPercent: 40,
              resetsAt: "2026-12-20T16:00:00.000Z",
            },
            {
              ...WEEKLY_WINDOW,
              id: "secondary",
              usedPercent: 100,
              resetsAt: "2026-12-20T14:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    const blockedPanel = buildPanel({
      presentations: blockedSession,
      providerId: "codex",
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, providerHorizons: { codex: "5h" } },
      expanded: true,
    });
    expect(blockedPanel.remainingPct).toBe(0);
    expect(blockedPanel.takeaway).toBe("Empty now");
    expect(
      blockedPanel.view?.series.forecastPoints.find((pt) => (pt.resetEvents?.length ?? 0) > 0)
        ?.remaining,
    ).toBeCloseTo(60, 1);

    const agyLive3pOnly = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("antigravity", [
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT · Weekly",
              usedPercent: 80,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    const live3pPanel = buildPanel({
      presentations: agyLive3pOnly,
      providerId: "agy",
      histories: [
        {
          environmentId: envId,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: UsageLimitSourceId.make("pool-1"),
                label: "Pool",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3600,
                    accounts: [
                      {
                        id: "a1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { gemini: { sevenDay: { usedFraction: 0.1 } } },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(live3pPanel.family).toBe("3p");
    expect(live3pPanel.view).not.toBeNull();

    const agyPresentations = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("antigravity", [
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini · Weekly",
              usedPercent: 20,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT · Weekly",
              usedPercent: 80,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    const pool = collectLimitPools(collectLimitAccounts(agyPresentations), NOW_MS)[0]!;
    const partitioned = partitionProviderLimitWindows(pool, "3p");
    expect(partitioned.primary.map((w) => w.id)).toEqual(["3p-weekly"]);
    expect(partitioned.secondary.map((w) => w.id)).toEqual(["gemini-weekly"]);
  });

  it("builds budget limit panel views with usable headline, reset copy, stale notice, and error fallback", () => {
    const envId = EnvironmentId.make("env-1");
    const presentations = new Map([[envId, makePresentation("Local")]]);
    const budget: QuotaForecastBudgetSnapshot = {
      ...makeBudget("gcp", "GCP Billing"),
      accounts: [{ id: "a1", label: "GCP Main", active: true, spent: 24, cap: 130, reserve: 30 }],
      points: [{ ts: (NOW_MS - 36 * 3_600_000) / 1000, spent: 24 }],
    };
    const panel = buildBudgetLimitsPanelView(
      presentations,
      { environmentId: envId, budget },
      new Set(),
      NOW_MS,
    );
    expect(panel.headlineValue).toBe("$76");
    expect(panel.headlineUnit).toBe("usable");
    expect(panel.reserveSummary).toBe("$106 balance · $30 reserve");
    expect(panel.takeaway).toMatch(/^Lasts until .+ reset$/);
    expect(panel.staleUpdatedText).toMatch(/^Updated /);

    const errored = buildBudgetLimitsPanelView(
      presentations,
      {
        environmentId: envId,
        budget: { ...makeBudget("gcp", "GCP"), accounts: [], error: "BigQuery timeout" },
      },
      new Set(),
      NOW_MS,
    );
    expect(errored.view).toBeNull();
    expect(errored.error).toBe("BigQuery timeout");
  });

  it("keeps explicit Antigravity family overrides exact across Gemini, Carbon, Argon, and 3p", () => {
    const envId = EnvironmentId.make("env-1");
    const agyPresentations = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("antigravity", [
            {
              id: "gemini-argon-weekly",
              kind: "weekly",
              label: "Gemini Argon · Weekly",
              usedPercent: 20,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    const exactArgon = buildPanel({
      presentations: agyPresentations,
      providerId: "agy",
      familyOverride: "gemini-argon",
    });
    expect(exactArgon.family).toBe("gemini-argon");
    expect(exactArgon.remainingPct).toBe(80);

    const missingGemini = buildPanel({
      presentations: agyPresentations,
      providerId: "agy",
      familyOverride: "gemini",
    });
    expect(missingGemini.view).toBeNull();
    expect(missingGemini.remainingPct).toBeNull();
    expect(missingGemini.environmentIds).toEqual([]);
  });

  it("combines history from distinct environment pools and deduplicates shared remote hubs", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envC = EnvironmentId.make("env-c");
    const sourceId = UsageLimitSourceId.make("default");
    const presentations = new Map([
      [
        envA,
        makePresentation("Server A", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Pool A",
            endpoint: "http://127.0.0.1:8080",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-a",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
      [
        envB,
        makePresentation("Server B", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Pool B",
            endpoint: "http://127.0.0.1:8080",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-b",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
    ]);

    const panel = buildPanel({
      presentations,
      providerId: "codex",
      histories: [
        {
          environmentId: envA,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Pool A",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "acct-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.4 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "acct-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.5 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        {
          environmentId: envB,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Pool B",
                truncated: false,
                points: [
                  {
                    // Staggered by 1 minute relative to Pool A.
                    ts: NOW_MS / 1000 - 3_660,
                    accounts: [
                      {
                        id: "acct-b",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.2 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000 - 60,
                    accounts: [
                      {
                        id: "acct-b",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.5 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(panel.environmentIds).toEqual([envA, envB]);
    // 10%/h on acct-a and 30%/h on acct-b average to 20%/h across staggered pools.
    expect(panel.drainSummary).toBe("Using 20.0% per hour · 2 accounts");
    // Combined history carries forward Pool A (60% left) at t-60s alongside Pool B (50% left) -> 55% left.
    expect(panel.view?.series.historyPoints.at(-1)?.remaining).toBeCloseTo(50, 1);
    expect(panel.view?.series.historyPoints.at(-2)?.remaining).toBeCloseTo(55, 1);

    const sharedRemote = new Map([
      [
        envA,
        makePresentation("Server A", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Shared Hub",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
      [
        envC,
        makePresentation("Server C", [], {}, [
          {
            id: UsageLimitSourceId.make("mirror"),
            kind: "pool",
            label: "Shared Hub Mirror",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const sharedPanel = buildPanel({ presentations: sharedRemote, providerId: "codex" });
    expect(sharedPanel.environmentIds).toEqual([envA]);

    // A failed empty source on one environment does not block healthy history from another for the same shared hub.
    const fallbackPresentations = new Map([
      [
        envA,
        makePresentation("Server A", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Shared Hub",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
      [
        envC,
        makePresentation("Server C", [], {}, [
          {
            id: UsageLimitSourceId.make("mirror"),
            kind: "pool",
            label: "Shared Hub Mirror",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [],
          },
          {
            id: UsageLimitSourceId.make("local-c"),
            kind: "pool",
            label: "Local C",
            checkedAt: CHECKED_AT,
            accounts: [],
          },
        ]),
      ],
    ]);
    const fallbackPanel = buildPanel({
      presentations: fallbackPresentations,
      providerId: "codex",
      histories: [
        {
          environmentId: envA,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Shared Hub",
                truncated: false,
                error: "upstream timeout",
                points: [],
              },
            ],
          },
        },
        {
          environmentId: envC,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: UsageLimitSourceId.make("mirror"),
                label: "Shared Hub Mirror",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "acct-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.4 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "acct-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.5 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(fallbackPanel.drainSummary).toBe("Using 10.0% per hour · 1 account");
    expect(fallbackPanel.view?.note).toBeNull();
  });

  it("reports exhausted secondary Antigravity session windows even when weekly quota remains", () => {
    const envId = EnvironmentId.make("env-1");
    const agyPresentations = new Map([
      [
        envId,
        makePresentation("Local", [
          makeProvider("antigravity", [
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini · Weekly",
              usedPercent: 20,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT · Weekly",
              usedPercent: 25,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
            {
              id: "3p-session",
              kind: "session",
              label: "Claude & GPT · Session",
              usedPercent: 100,
              resetsAt: "2026-12-20T15:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);

    const panel = buildPanel({ presentations: agyPresentations, providerId: "agy" });
    expect(panel.secondaryAlert).toBe("Claude & GPT empty now");
  });

  it("caps displayed budget reserve to remaining balance and shows refill amounts including due refills", () => {
    const envId = EnvironmentId.make("env-1");
    const presentations = new Map([[envId, makePresentation("Local")]]);

    const belowReserve = buildBudgetLimitsPanelView(
      presentations,
      {
        environmentId: envId,
        budget: {
          ...makeBudget("gcp", "GCP"),
          accounts: [{ id: "a1", label: "Main", active: true, spent: 95, cap: 100, reserve: 30 }],
          points: [{ ts: NOW_MS / 1000, spent: 95 }],
        },
      },
      new Set(),
      NOW_MS,
    );
    expect(belowReserve.headlineValue).toBe("$0");
    expect(belowReserve.reserveSummary).toBe("$5 balance · $5 of $30 reserve");
    expect(belowReserve.nextResetText).toMatch(/^Resets \+\$95 in /);

    const dueMonthly = buildBudgetLimitsPanelView(
      presentations,
      {
        environmentId: envId,
        budget: {
          ...makeBudget("gcp", "GCP"),
          periodEndAt: "2026-12-20T11:00:00Z",
          checkedAt: "2026-12-20T11:00:00Z",
          accounts: [{ id: "a1", label: "Main", active: true, spent: 25, cap: 100 }],
          points: [{ ts: Date.parse("2026-12-20T11:00:00Z") / 1000, spent: 25 }],
        },
      },
      new Set(),
      NOW_MS,
    );
    expect(dueMonthly.nextResetText).toBe("Resetting +$25...");

    const dueRefill = buildBudgetLimitsPanelView(
      presentations,
      {
        environmentId: envId,
        budget: {
          ...makeBudget("gcp", "GCP"),
          checkedAt: "2026-12-20T10:00:00Z",
          refills: [
            { at: "2026-12-20T11:00:00Z", amount: 50, accountId: "a1", accountLabel: "Main" },
          ],
          accounts: [{ id: "a1", label: "Main", active: true, spent: 25, cap: 100 }],
          points: [{ ts: Date.parse("2026-12-20T10:00:00Z") / 1000, spent: 25 }],
        },
      },
      new Set(),
      NOW_MS,
    );
    expect(dueRefill.nextResetText).toBe("Refill +$50 due now");
  });

  it("falls back to legacy preferences.horizon, widens secondary weekly AGY lookback, deduplicates same-email pools, and exposes shared-hub fallbacks", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const sourceA = UsageLimitSourceId.make("pool-a");
    const sourceB = UsageLimitSourceId.make("pool-b");

    const claudePresentations = new Map([
      [
        envA,
        makePresentation("Local", [makeProvider("claudeAgent", [FIVE_HOUR_WINDOW, WEEKLY_WINDOW])]),
      ],
    ]);
    const legacyExpanded = buildPanel({
      presentations: claudePresentations,
      providerId: "claude",
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, horizon: "14d", providerHorizons: {} },
      expanded: true,
    });
    expect(legacyExpanded.horizon.label).toBe("14d");

    const agyMixedPresentations = new Map([
      [
        envA,
        makePresentation("Local", [
          makeProvider("antigravity", [
            {
              id: "gemini-session",
              kind: "session",
              label: "Gemini · Session",
              usedPercent: 20,
              resetsAt: "2026-12-20T15:00:00.000Z",
            },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT · Weekly",
              usedPercent: 60,
              resetsAt: "2026-12-23T12:00:00.000Z",
            },
          ]),
        ]),
      ],
    ]);
    const agyMixedPanel = buildPanel({
      presentations: agyMixedPresentations,
      providerId: "agy",
    });
    expect(agyMixedPanel.horizon.label).toBe("5h");
    expect(agyMixedPanel.historyInput.lookbackSeconds).toBe(172_800);
    expect(agyMixedPanel.historyInput.stepSeconds).toBe(300);

    const dupPoolPresentations = new Map([
      [
        envA,
        makePresentation("Server A", [], {}, [
          {
            id: sourceA,
            kind: "pool",
            label: "Pool A",
            endpoint: "http://127.0.0.1:8080",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "alice-a",
                driver: ProviderDriverKind.make("codex"),
                email: "alice@example.com",
                workspaceId: "ws-1",
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 40 }],
                },
              },
              {
                id: "bob-a",
                driver: ProviderDriverKind.make("codex"),
                email: "bob@example.com",
                workspaceId: "ws-2",
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 60 }],
                },
              },
            ],
          },
        ]),
      ],
      [
        envB,
        makePresentation("Server B", [], {}, [
          {
            id: sourceB,
            kind: "pool",
            label: "Pool B",
            endpoint: "http://127.0.0.1:8081",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "alice-b",
                driver: ProviderDriverKind.make("codex"),
                email: "alice@example.com",
                workspaceId: "ws-1",
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 40 }],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const dupPanel = buildPanel({
      presentations: dupPoolPresentations,
      providerId: "codex",
      histories: [
        {
          environmentId: envA,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: sourceA,
                label: "Pool A",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "alice-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.3 } },
                        families: {},
                      },
                      {
                        id: "bob-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.3 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "alice-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.4 } },
                        families: {},
                      },
                      {
                        id: "bob-a",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.6 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        {
          environmentId: envB,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: sourceB,
                label: "Pool B",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "alice-b",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.3 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "alice-b",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.4 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(dupPanel.drainSummary).toBe("Using 20.0% per hour · 2 accounts");

    const sharedOnlyPresentations = new Map([
      [
        envA,
        makePresentation("Server A", [], {}, [
          {
            id: sourceA,
            kind: "pool",
            label: "Shared Hub",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
      [
        envB,
        makePresentation("Server B", [], {}, [
          {
            id: sourceB,
            kind: "pool",
            label: "Shared Hub",
            endpoint: "https://hub.example.com",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "acct-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const pool = collectLimitPools(collectLimitAccounts(sharedOnlyPresentations), NOW_MS)[0];
    const query = selectProviderLimitsQuery({
      presentations: sharedOnlyPresentations,
      pool,
      providerId: "codex",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      nowMs: NOW_MS,
    });
    expect(query.environmentIds).toEqual([envA]);
    expect(query.fallbackEnvironmentIds).toEqual([envB]);
    const recovered = buildProviderLimitsPanelView({
      presentations: sharedOnlyPresentations,
      query,
      histories: [
        { environmentId: envA, data: null, error: "RPC timeout" },
        {
          environmentId: envB,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: sourceB,
                label: "Shared Hub",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "acct-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.4 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "acct-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.5 } },
                        families: {},
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
      nowMs: NOW_MS,
    });
    expect(recovered.drainSummary).toBe("Using 10.0% per hour · 1 account");
    expect(recovered.view?.note).toBeNull();
  });
});
