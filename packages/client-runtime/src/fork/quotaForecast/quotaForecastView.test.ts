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
import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { limitsRefreshInput, limitsRefreshKey, refreshUsageLimits } from "../../state/usage.ts";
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
    expect(panel.staleUpdatedText).toMatch(/^Updated\u00A0[A-Za-z]+\u00A0\d+$/);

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

  it("reads a shared quota pool only from a connected environment that sees all of it", async () => {
    const hub = EnvironmentId.make("env-hub");
    const secondHub = EnvironmentId.make("env-second-hub");
    const failing = EnvironmentId.make("env-failing");
    const offline = EnvironmentId.make("env-offline");
    const otherPool = EnvironmentId.make("env-other-pool");
    const sourceId = UsageLimitSourceId.make("pool");
    const url = "http://127.0.0.1:8080";
    const source = (
      poolId: string,
      reading: Partial<UsageLimitSourceSnapshots[number]>,
    ): UsageLimitSourceSnapshots[number] => ({
      id: sourceId,
      kind: "pool",
      label: "Pool",
      endpoint: url,
      checkedAt: CHECKED_AT,
      poolId,
      accounts: [],
      ...reading,
    });
    const account = {
      id: "acct",
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [{ ...WEEKLY_WINDOW, id: "secondary", usedPercent: 50 }],
      },
    };
    const environments = (
      hubReading: Partial<UsageLimitSourceSnapshots[number]>,
      hubConnection: Partial<EnvironmentPresentationWithProviders["connection"]> = {},
    ) => {
      return new Map([
        [
          failing,
          makePresentation("Failing", [], {}, [source("shared", { error: "failing refused" })]),
        ],
        [hub, makePresentation("Hub", [], hubConnection, [source("shared", hubReading)])],
        [secondHub, makePresentation("Hub 2", [], hubConnection, [source("shared", hubReading)])],
        [offline, makePresentation("Offline", [], { phase: "offline" }, [source("shared", {})])],
        [
          otherPool,
          makePresentation("Other", [], {}, [source("other", { error: "other refused" })]),
        ],
      ]);
    };
    const view = (
      presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
      selectedIds: ReadonlySet<EnvironmentId> | null = null,
    ) => {
      const selected = new Map(
        [...presentations].filter(([id]) => selectedIds === null || selectedIds.has(id)),
      );
      const query = selectProviderLimitsQuery({
        presentations: selected,
        pool: collectLimitPools(collectLimitAccounts(selected), NOW_MS)[0],
        providerId: "codex",
        preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
        expanded: false,
        nowMs: NOW_MS,
      });
      return {
        failures: collectLimitNotices(selected).flatMap(
          (notice) => notice.match(/\w+ refused/) ?? [],
        ),
        asked: [...query.environmentIds, ...query.fallbackEnvironmentIds],
        reread: [...selected.keys()].filter(
          (id) => !limitsRefreshInput(selected, id).skipLimitSources,
        ),
      };
    };

    const full = { accounts: [account], coversWholePool: true };
    expect(view(environments(full))).toEqual({
      failures: ["other refused"],
      asked: [hub, otherPool],
      reread: [hub, otherPool],
    });
    expect(view(new Map([...environments(full)].reverse())).reread).toEqual([otherPool, hub]);
    expect(view(environments(full), new Set([failing]))).toMatchObject({
      failures: ["failing refused"],
      reread: [failing],
    });

    // Leaving the pool out must not hold back the first refresh that does read it.
    const shown = environments(full);
    const alone = new Map([...shown].filter(([id]) => id === failing));
    const skipped: boolean[] = [];
    for (const selected of [shown, shown, alone, alone, shown]) {
      await refreshUsageLimits(
        selected,
        failing,
        async (input) => skipped.push(input.skipLimitSources),
        true,
      );
    }
    expect(skipped).toEqual([true, false]);

    // Losing coverage after a failed full refresh must retry immediately instead of waiting out the cooldown.
    const retryEnv = EnvironmentId.make("env-retry-after-coverage-loss");
    const retryCovered = new Map([
      [retryEnv, makePresentation("Retry", [], {}, [source("shared", { error: "down" })])],
      [hub, makePresentation("Hub", [], {}, [source("shared", full)])],
    ]);
    const retryAlone = new Map([...retryCovered].filter(([id]) => id === retryEnv));
    const retryCalls: boolean[] = [];
    await refreshUsageLimits(
      retryAlone,
      retryEnv,
      async (input) => {
        retryCalls.push(input.skipLimitSources);
        throw new Error("initial failure");
      },
      true,
    ).catch(() => undefined);
    await refreshUsageLimits(
      retryCovered,
      retryEnv,
      async (input) => retryCalls.push(input.skipLimitSources),
      true,
    );
    await refreshUsageLimits(
      retryAlone,
      retryEnv,
      async (input) => retryCalls.push(input.skipLimitSources),
      true,
    );
    expect(retryCalls).toEqual([false, false]);

    // A machine with both a covered pool and another source skips only the covered source.
    const mixedEnv = EnvironmentId.make("env-mixed-sources");
    const coveredSourceId = UsageLimitSourceId.make("pool-shared");
    const localSourceId = UsageLimitSourceId.make("pool-local");
    const mixedPresentations = (hubReading: Partial<UsageLimitSourceSnapshots[number]>) =>
      new Map([
        [
          mixedEnv,
          makePresentation("Mixed", [], {}, [
            source("shared", { id: coveredSourceId, error: "shared refused" }),
            source("local", { id: localSourceId, accounts: [account] }),
          ]),
        ],
        [hub, makePresentation("Hub", [], {}, [source("shared", hubReading)])],
      ]);
    const mixedCovered = mixedPresentations(full);
    const mixedUncovered = mixedPresentations({ accounts: [account], coversWholePool: false });
    expect(limitsRefreshInput(mixedCovered, mixedEnv)).toEqual({
      limitsOnly: true,
      fresh: true,
      skipLimitSources: false,
      skipLimitSourceIds: [coveredSourceId],
    });
    expect(limitsRefreshKey(mixedUncovered)).not.toBe(limitsRefreshKey(mixedCovered));
    const mixedCalls: Array<ReadonlyArray<UsageLimitSourceId> | undefined> = [];
    for (const selected of [mixedCovered, mixedCovered, mixedUncovered, mixedUncovered]) {
      await refreshUsageLimits(
        selected,
        mixedEnv,
        async (input) => mixedCalls.push(input.skipLimitSourceIds),
        true,
      );
    }
    expect(mixedCalls).toEqual([[coveredSourceId], undefined]);

    // Hiding every provider of the complete source leaves its pool covered.
    const notices = collectLimitNotices(environments(full), undefined, () => false);
    expect(notices).toEqual([expect.stringContaining("other refused")]);

    for (const presentations of [
      environments({ accounts: [account], coversWholePool: false }),
      environments({ error: "hub refused" }),
      environments(full, { phase: "offline" }),
    ]) {
      expect(view(presentations).failures).toContain("failing refused");
      expect(view(presentations).asked).toContain(offline);
      expect(view(presentations).reread).toContain(failing);
      expect(limitsRefreshKey(presentations)).not.toBe(limitsRefreshKey(environments(full)));
    }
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
    expect(panel.secondaryAlert).toBe("Claude & GPT (5-hour) empty now");
    expect(panel.nextResetText).toMatch(/^Resets \+\d+% in /);

    const expandedPanel = buildPanel({
      presentations: agyPresentations,
      providerId: "agy",
      expanded: true,
    });
    expect(expandedPanel.secondaryAlert).toBe("Claude & GPT (5-hour) empty now");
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

    const fractionalReserve = buildBudgetLimitsPanelView(
      presentations,
      {
        environmentId: envId,
        budget: {
          ...makeBudget("gcp", "GCP"),
          accounts: [{ id: "a1", label: "Main", active: true, spent: 0, cap: 100, reserve: 1.15 }],
          points: [{ ts: NOW_MS / 1000, spent: 0 }],
        },
      },
      new Set(),
      NOW_MS,
    );
    expect(fractionalReserve.reserveSummary).toBe("$100 balance · $1.1 reserve");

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

  it("falls back to preferences.horizon, widens collapsed Antigravity 5h lookback for secondary weekly alerts, and uses fallback shared hub environments", () => {
    const envPrimary = EnvironmentId.make("env-primary");
    const envFallback = EnvironmentId.make("env-fallback");
    const hubId = UsageLimitSourceId.make("shared-hub");
    const sharedHub = {
      id: hubId,
      kind: "pool" as const,
      label: "Shared Hub",
      endpoint: "https://pool.example.com",
      checkedAt: CHECKED_AT,
      accounts: [
        {
          id: "agy-1",
          driver: ProviderDriverKind.make("antigravity"),
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: "gemini-session",
                kind: "session" as const,
                label: "Gemini · Session",
                usedPercent: 20,
                resetsAt: "2026-12-20T15:00:00.000Z",
              },
              {
                id: "3p-weekly",
                kind: "weekly" as const,
                label: "Claude & GPT · Weekly",
                usedPercent: 60,
                resetsAt: "2026-12-25T12:00:00.000Z",
              },
            ],
          },
        },
      ],
    };
    const presentations = new Map([
      [envPrimary, makePresentation("Primary", [], {}, [sharedHub])],
      [envFallback, makePresentation("Fallback", [], {}, [sharedHub])],
    ]);
    const pool = collectLimitPools(collectLimitAccounts(presentations), NOW_MS).find(
      (item) => item.driver === "antigravity",
    );

    const collapsedQuery = selectProviderLimitsQuery({
      presentations,
      pool,
      providerId: "agy",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      nowMs: NOW_MS,
    });
    expect(collapsedQuery.horizon.label).toBe("5h");
    expect(collapsedQuery.historyInput).toEqual({ lookbackSeconds: 172_800, stepSeconds: 300 });
    expect(collapsedQuery.environmentIds).toEqual([envPrimary]);
    expect(collapsedQuery.fallbackEnvironmentIds).toEqual([envFallback]);

    const offlineFallbackPresentations = new Map([
      [envPrimary, makePresentation("Primary", [], {}, [sharedHub])],
      [envFallback, makePresentation("Fallback", [], { phase: "offline" }, [sharedHub])],
    ]);
    const offlineFallbackQuery = selectProviderLimitsQuery({
      presentations: offlineFallbackPresentations,
      pool,
      providerId: "agy",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      nowMs: NOW_MS,
    });
    expect(offlineFallbackQuery.fallbackEnvironmentIds).toEqual([]);

    const expandedQuery = selectProviderLimitsQuery({
      presentations,
      pool,
      providerId: "agy",
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, horizon: "14d", providerHorizons: {} },
      expanded: true,
      familyOverride: "3p",
      nowMs: NOW_MS,
    });
    expect(expandedQuery.horizon.label).toBe("14d");

    const dualWeeklyPresentations = new Map([
      [
        envPrimary,
        makePresentation("Primary", [], {}, [
          {
            ...sharedHub,
            accounts: [
              {
                ...sharedHub.accounts[0]!,
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    ...sharedHub.accounts[0]!.usageLimits.windows,
                    {
                      id: "gemini-weekly",
                      kind: "weekly" as const,
                      label: "Gemini · Weekly",
                      usedPercent: 30,
                      resetsAt: "2026-12-25T12:00:00.000Z",
                    },
                  ],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const dualWeeklyPool = collectLimitPools(
      collectLimitAccounts(dualWeeklyPresentations),
      NOW_MS,
    ).find((item) => item.driver === "antigravity");
    const expandedThreeDayQuery = selectProviderLimitsQuery({
      presentations: dualWeeklyPresentations,
      pool: dualWeeklyPool,
      providerId: "agy",
      preferences: {
        ...DEFAULT_QUOTA_FORECAST_PREFERENCES,
        providerHorizons: { agy: "3d" },
      },
      expanded: true,
      familyOverride: "gemini",
      nowMs: NOW_MS,
    });
    expect(expandedThreeDayQuery.horizon.label).toBe("3d");
    expect(expandedThreeDayQuery.historyInput).toEqual({
      lookbackSeconds: 172_800,
      stepSeconds: 900,
    });

    const panel = buildProviderLimitsPanelView({
      presentations,
      query: collapsedQuery,
      histories: [
        { environmentId: envPrimary, data: null, error: "Primary RPC timeout" },
        {
          environmentId: envFallback,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: hubId,
                label: "Shared Hub",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 30 * 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { sevenDay: { usedFraction: 0.2 } } },
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000 - 26 * 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { sevenDay: { usedFraction: 0.6 } } },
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
    expect(panel.view?.note?.tone).not.toBe("warning");
    expect(panel.secondaryAlert).toMatch(/^Claude & GPT \(weekly\) empty /);

    const stalePrimaryData = {
      now: NOW_MS / 1000 - 3_600,
      sources: [
        {
          sourceId: hubId,
          label: "Shared Hub",
          truncated: false,
          points: [
            {
              ts: NOW_MS / 1000 - 30 * 3_600,
              accounts: [
                {
                  id: "agy-1",
                  provider: "agy" as const,
                  health: "healthy",
                  disabled: false,
                  windows: {},
                  families: { "3p": { sevenDay: { usedFraction: 0.1 } } },
                },
              ],
            },
          ],
        },
      ],
    };
    const staleBlockedFallback = buildProviderLimitsPanelView({
      presentations,
      query: collapsedQuery,
      histories: [
        { environmentId: envPrimary, data: stalePrimaryData, error: "Primary refresh failed" },
        {
          environmentId: envFallback,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: hubId,
                label: "Shared Hub",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 30 * 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { sevenDay: { usedFraction: 0.2 } } },
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000 - 26 * 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { sevenDay: { usedFraction: 0.6 } } },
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
    expect(staleBlockedFallback.view?.note?.tone).not.toBe("warning");
    expect(staleBlockedFallback.secondaryAlert).toMatch(/^Claude & GPT \(weekly\) empty /);

    const staleWithoutFallback = buildProviderLimitsPanelView({
      presentations,
      query: collapsedQuery,
      histories: [
        { environmentId: envPrimary, data: stalePrimaryData, error: "Primary refresh failed" },
      ],
      nowMs: NOW_MS,
    });
    expect(staleWithoutFallback.view?.note).toEqual({
      text: "Primary refresh failed",
      tone: "warning",
    });

    const recentHub = {
      ...sharedHub,
      id: UsageLimitSourceId.make("recent-hub"),
      label: "Recent Hub",
      endpoint: "https://recent.example.com",
      accounts: [{ ...sharedHub.accounts[0]!, email: "shared-agy@example.com" }],
    };
    const olderHub = {
      ...sharedHub,
      id: UsageLimitSourceId.make("older-hub"),
      label: "Older Hub",
      endpoint: "https://older.example.com",
      accounts: [{ ...sharedHub.accounts[0]!, id: "agy-old", email: "shared-agy@example.com" }],
    };
    const dualHubPresentations = new Map([
      [envPrimary, makePresentation("Primary", [], {}, [olderHub, recentHub])],
    ]);
    const dualPool = collectLimitPools(collectLimitAccounts(dualHubPresentations), NOW_MS).find(
      (item) => item.driver === "antigravity",
    );
    const dualQuery = selectProviderLimitsQuery({
      presentations: dualHubPresentations,
      pool: dualPool,
      providerId: "agy",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      nowMs: NOW_MS,
    });
    const dualPanel = buildProviderLimitsPanelView({
      presentations: dualHubPresentations,
      query: dualQuery,
      histories: [
        {
          environmentId: envPrimary,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId: olderHub.id,
                label: olderHub.label,
                truncated: false,
                points: [30, 29, 28, 27].map((hoursAgo, idx) => ({
                  ts: NOW_MS / 1000 - hoursAgo * 3_600,
                  accounts: [
                    {
                      id: "agy-old",
                      provider: "agy" as const,
                      health: "healthy",
                      disabled: false,
                      windows: {},
                      families: { gemini: { fiveHour: { usedFraction: 0.1 * (idx + 1) } } },
                    },
                  ],
                })),
              },
              {
                sourceId: recentHub.id,
                label: recentHub.label,
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 2 * 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy" as const,
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { gemini: { fiveHour: { usedFraction: 0.1 } } },
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy" as const,
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { gemini: { fiveHour: { usedFraction: 0.2 } } },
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
    expect(dualPanel.drainSummary).toBe("Using 10.0% per hour · 1 account");

    const transportFailure = buildProviderLimitsPanelView({
      presentations,
      query: collapsedQuery,
      histories: [
        {
          environmentId: envPrimary,
          data: null,
          error: "HttpClientError: Transport error (GET http://127.0.0.1:3775/api/bootstrap)",
        },
      ],
      nowMs: NOW_MS,
    });
    expect(transportFailure.view?.note).toEqual({
      text: "Could not reach environment for quota history.",
      tone: "warning",
    });
  });

  it("sums simultaneous pool refills and keeps earlier small refills without skipping", () => {
    const envId = EnvironmentId.make("env-refill");
    const sourceId = UsageLimitSourceId.make("pool-refill");
    const simultaneousResetsAt = "2026-12-20T16:00:00.000Z";
    const simultaneousPresentations = new Map([
      [
        envId,
        makePresentation("Local", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Shared Pool",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "codex-a",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      ...WEEKLY_WINDOW,
                      id: "secondary",
                      usedPercent: 100,
                      resetsAt: simultaneousResetsAt,
                    },
                  ],
                },
              },
              {
                id: "codex-b",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      ...WEEKLY_WINDOW,
                      id: "secondary",
                      usedPercent: 100,
                      resetsAt: simultaneousResetsAt,
                    },
                  ],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const simultaneousPanel = buildPanel({
      presentations: simultaneousPresentations,
      providerId: "codex",
    });
    expect(simultaneousPanel.nextResetText).toBe("Resets +100% in 4h");

    const tinyEarlyPresentations = new Map([
      [
        envId,
        makePresentation("Local", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Weighted Pool",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "codex-small",
                driver: ProviderDriverKind.make("codex"),
                quotaWeights: { sevenDay: 1 },
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      ...WEEKLY_WINDOW,
                      id: "secondary",
                      usedPercent: 1,
                      resetsAt: "2026-12-20T14:00:00.000Z",
                    },
                  ],
                },
              },
              {
                id: "codex-large",
                driver: ProviderDriverKind.make("codex"),
                quotaWeights: { sevenDay: 9 },
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      ...WEEKLY_WINDOW,
                      id: "secondary",
                      usedPercent: 50,
                      resetsAt: "2026-12-21T12:00:00.000Z",
                    },
                  ],
                },
              },
            ],
          },
        ]),
      ],
    ]);
    const tinyEarlyPanel = buildPanel({
      presentations: tinyEarlyPresentations,
      providerId: "codex",
    });
    expect(tinyEarlyPanel.nextResetText).toBe("Resets in 2h");
  });

  it("inverts forecast points and labels for showUsed, warns on same-family secondary windows, and separates pool transport errors", () => {
    const envId = EnvironmentId.make("env-used");
    const sourceId = UsageLimitSourceId.make("pool-used");
    const presentations = new Map([
      [
        envId,
        makePresentation("Local", [], {}, [
          {
            id: sourceId,
            kind: "pool",
            label: "Shared Pool",
            checkedAt: CHECKED_AT,
            accounts: [
              {
                id: "codex-1",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      ...WEEKLY_WINDOW,
                      id: "secondary",
                      usedPercent: 77,
                      resetsAt: "2026-12-22T18:00:00.000Z",
                    },
                  ],
                },
              },
              {
                id: "agy-1",
                driver: ProviderDriverKind.make("antigravity"),
                usageLimits: {
                  checkedAt: CHECKED_AT,
                  windows: [
                    {
                      id: "3p-session",
                      kind: "session",
                      label: "Claude & GPT · Session",
                      usedPercent: 95,
                      resetsAt: "2026-12-20T17:00:00.000Z",
                    },
                    {
                      id: "3p-weekly",
                      kind: "weekly",
                      label: "Claude & GPT · Weekly",
                      usedPercent: 40,
                      resetsAt: "2026-12-25T12:00:00.000Z",
                    },
                  ],
                },
              },
            ],
          },
        ]),
      ],
    ]);

    const codexPool = collectLimitPools(collectLimitAccounts(presentations), NOW_MS).find(
      (item) => item.driver === "codex",
    );
    const codexQuery = selectProviderLimitsQuery({
      presentations,
      pool: codexPool,
      providerId: "codex",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      nowMs: NOW_MS,
    });
    const usedPanel = buildProviderLimitsPanelView({
      presentations,
      query: codexQuery,
      histories: [
        {
          environmentId: envId,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Shared Pool",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "codex-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.7 } },
                        families: {},
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "codex-1",
                        provider: "codex",
                        health: "healthy",
                        disabled: false,
                        windows: { sevenDay: { usedFraction: 0.77 } },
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
      globalResets: [
        {
          provider: "codex",
          kind: "scheduled",
          predictedAt: "2026-12-21T12:00:00.000Z",
          trackerName: "Tracker",
          trackerUrl: "https://tracker.example.com",
        },
      ],
      showUsed: true,
      nowMs: NOW_MS,
    });
    expect(usedPanel.nextResetText).toBe("Restores +77% in 2d 6h");
    expect(usedPanel.takeaway).toMatch(/^Hits limit /);
    expect(usedPanel.view?.series.historyPoints[0]?.remaining).toBeCloseTo(70, 1);
    expect(usedPanel.view?.series.forecastPoints[0]?.remaining).toBeCloseTo(77, 1);
    expect(usedPanel.view?.globalReset?.postResetPoints[1]?.remaining).toBe(0);
    expect(usedPanel.view?.formatRemaining(77)).toBe("77% used");
    expect(usedPanel.view?.formatRemaining(12.5)).toBe("12% used");
    expect(usedPanel.view?.formatGain(53)).toBe("+53% restored");

    const agyPool = collectLimitPools(collectLimitAccounts(presentations), NOW_MS).find(
      (item) => item.driver === "antigravity",
    );
    const agyThreeDayQuery = selectProviderLimitsQuery({
      presentations,
      pool: agyPool,
      providerId: "agy",
      preferences: {
        ...DEFAULT_QUOTA_FORECAST_PREFERENCES,
        family: "3p",
        providerHorizons: { agy: "3d" },
      },
      expanded: true,
      nowMs: NOW_MS,
    });
    expect(agyThreeDayQuery.historyInput.lookbackSeconds).toBe(86_400);
    const agyWeeklyQuery = selectProviderLimitsQuery({
      presentations,
      pool: agyPool,
      providerId: "agy",
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, family: "3p" },
      expanded: true,
      nowMs: NOW_MS,
    });
    const agyPanel = buildProviderLimitsPanelView({
      presentations,
      query: agyWeeklyQuery,
      histories: [
        {
          environmentId: envId,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Shared Pool",
                truncated: false,
                points: [
                  {
                    ts: NOW_MS / 1000 - 3_600,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { fiveHour: { usedFraction: 0.75 } } },
                      },
                    ],
                  },
                  {
                    ts: NOW_MS / 1000,
                    accounts: [
                      {
                        id: "agy-1",
                        provider: "agy",
                        health: "healthy",
                        disabled: false,
                        windows: {},
                        families: { "3p": { fiveHour: { usedFraction: 0.95 } } },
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
    expect(agyPanel.secondaryAlert).toMatch(/^5-hour empty /);

    const poolTransportError = buildProviderLimitsPanelView({
      presentations,
      query: codexQuery,
      histories: [
        {
          environmentId: envId,
          error: null,
          data: {
            now: NOW_MS / 1000,
            sources: [
              {
                sourceId,
                label: "Offline Pool",
                truncated: false,
                points: [],
                error: "The quota pool request failed (ECONNREFUSED).",
              },
            ],
          },
        },
      ],
      nowMs: NOW_MS,
    });
    expect(poolTransportError.view?.note).toEqual({
      text: "Offline Pool: Could not reach quota pool.",
      tone: "warning",
    });
  });
});
