import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastBudgetSnapshot } from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ServerProvider } from "@t3tools/contracts/server";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { layoutForecastChart } from "./quotaForecastChart.ts";
import {
  buildBudgetLimitsPanelView,
  buildProviderLimitsPanelView,
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  partitionProviderLimitWindows,
  resolveQuotaForecast,
  resolveThreadMiniForecastTarget,
  selectQuotaForecast,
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
): EnvironmentPresentationWithProviders {
  return {
    entry: { target: { _tag: "PrimaryConnectionTarget", label } },
    connection: { phase: "connected", ...connection },
    serverConfig: {
      providers,
      usageLimitSources: [],
      settings: { usageLimitSources: {} },
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;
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

describe("selectQuotaForecast", () => {
  it("skips providers without a window for the active horizon and locks the first one with data", () => {
    const envId = EnvironmentId.make("env-1");
    const claudeFiveHourOnly = makeProvider("claudeAgent", [FIVE_HOUR_WINDOW]);
    const codexWeekly = makeProvider("codex", [WEEKLY_WINDOW]);
    const claudeWeekly = makeProvider("claudeAgent", [FIVE_HOUR_WINDOW, WEEKLY_WINDOW]);
    const noBudgets = { envIds: [envId], budgets: [], loading: false };

    const onlyFiveHour = new Map([[envId, makePresentation("Local", [claudeFiveHourOnly])]]);
    const beforeWeekly = selectQuotaForecast(
      onlyFiveHour,
      DEFAULT_QUOTA_FORECAST_PREFERENCES,
      noBudgets,
    );
    expect(beforeWeekly.key).toBe("claude");
    expect(beforeWeekly.keyToSave).toBeNull();

    const codexFiveHourOnly = makeProvider("codex", [FIVE_HOUR_WINDOW]);
    const onlyCodexFiveHour = new Map([[envId, makePresentation("Local", [codexFiveHourOnly])]]);
    const gcpBudget = { environmentId: envId, budget: makeBudget("gcp", "Local Billing") };
    const codexBeforeWeekly = selectQuotaForecast(
      onlyCodexFiveHour,
      DEFAULT_QUOTA_FORECAST_PREFERENCES,
      { envIds: [envId], budgets: [gcpBudget], loading: false },
    );
    expect(codexBeforeWeekly.key).toBe("codex");
    expect(codexBeforeWeekly.keyToSave).toBeNull();

    const budgetOnly = selectQuotaForecast(
      new Map([[envId, makePresentation("Local", [])]]),
      DEFAULT_QUOTA_FORECAST_PREFERENCES,
      { envIds: [envId], budgets: [gcpBudget], loading: false },
    );
    expect(budgetOnly.key).toBe("budget:env-1:gcp");
    expect(budgetOnly.keyToSave).toBe("budget:env-1:gcp");

    const fiveHourSelected = selectQuotaForecast(
      onlyFiveHour,
      { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, horizon: "5h" },
      noBudgets,
    );
    expect(fiveHourSelected.key).toBe("claude");
    expect(fiveHourSelected.keyToSave).toBe("claude");

    const withCodexWeekly = new Map([
      [envId, makePresentation("Local", [claudeFiveHourOnly, codexWeekly])],
    ]);
    const selected = selectQuotaForecast(
      withCodexWeekly,
      DEFAULT_QUOTA_FORECAST_PREFERENCES,
      noBudgets,
    );
    expect(selected.key).toBe("codex");
    expect(selected.keyToSave).toBe("codex");

    const afterClaudeWeeklyArrives = selectQuotaForecast(
      new Map([[envId, makePresentation("Local", [claudeWeekly, codexWeekly])]]),
      { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, provider: selected.keyToSave },
      noBudgets,
    );
    expect(afterClaudeWeeklyArrives.key).toBe("codex");
    expect(afterClaudeWeeklyArrives.keyToSave).toBe("codex");
  });

  it("waits until all environments finish loading before upgrading a legacy budget key", () => {
    const firstEnvId = EnvironmentId.make("env-first");
    const secondEnvId = EnvironmentId.make("env-second");
    const presentations = new Map([
      [firstEnvId, makePresentation("First")],
      [secondEnvId, makePresentation("Second")],
    ]);
    const firstGcp = { environmentId: firstEnvId, budget: makeBudget("gcp", "First Billing") };
    const secondGcp = { environmentId: secondEnvId, budget: makeBudget("gcp", "Second Billing") };
    const legacyPrefs = { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, provider: "budget:gcp" };

    const whileLoading = selectQuotaForecast(presentations, legacyPrefs, {
      envIds: [firstEnvId, secondEnvId],
      budgets: [secondGcp],
      loading: true,
    });
    expect(whileLoading.waitingForBudget).toBe(true);
    expect(whileLoading.key).toBe("budget:gcp");
    expect(whileLoading.keyToSave).toBe("budget:gcp");
    expect(whileLoading.budget).toBeNull();
    expect(
      resolveQuotaForecast({
        presentations,
        preferences: legacyPrefs,
        selection: whileLoading,
        history: null,
        historyError: null,
        nowMs: NOW_MS,
      }).preferencesToSave,
    ).toBeNull();

    const scopedWhileLoading = selectQuotaForecast(
      presentations,
      { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, provider: "budget:env-second:gcp" },
      { envIds: [firstEnvId, secondEnvId], budgets: [secondGcp], loading: true },
    );
    expect(scopedWhileLoading.waitingForBudget).toBe(false);
    expect(scopedWhileLoading.key).toBe("budget:env-second:gcp");

    const afterLoaded = selectQuotaForecast(presentations, legacyPrefs, {
      envIds: [firstEnvId, secondEnvId],
      budgets: [firstGcp, secondGcp],
      loading: false,
    });
    expect(afterLoaded.waitingForBudget).toBe(false);
    expect(afterLoaded.key).toBe("budget:env-first:gcp");
    expect(afterLoaded.keyToSave).toBe("budget:env-first:gcp");
    expect(
      resolveQuotaForecast({
        presentations,
        preferences: legacyPrefs,
        selection: afterLoaded,
        history: null,
        historyError: null,
        nowMs: NOW_MS,
      }).preferencesToSave,
    ).toEqual({ provider: "budget:env-first:gcp", family: null });
  });

  it("separates connecting and reconnecting environments from offline ones in emptyText", () => {
    const connectingId = EnvironmentId.make("env-connecting");
    const reconnectingId = EnvironmentId.make("env-reconnecting");
    const approvalId = EnvironmentId.make("env-approval");
    const offlineId = EnvironmentId.make("env-offline");
    const presentations = new Map([
      [connectingId, makePresentation("Alpha", [], { phase: "connecting" })],
      [reconnectingId, makePresentation("Beta", [], { phase: "reconnecting" })],
      [
        approvalId,
        makePresentation("Delta", [], { phase: "reconnecting", awaitingApproval: true }),
      ],
      [offlineId, makePresentation("Gamma", [], { phase: "offline" })],
    ]);
    const selection = selectQuotaForecast(presentations, DEFAULT_QUOTA_FORECAST_PREFERENCES, {
      envIds: [],
      budgets: [],
      loading: false,
    });
    const { emptyText } = resolveQuotaForecast({
      presentations,
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      selection,
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    });
    expect(emptyText).toContain("Connecting to Alpha...");
    expect(emptyText).toContain("Reconnecting to Beta...");
    expect(emptyText).toContain("Not connected to Delta, Gamma.");
    expect(emptyText).not.toContain("Not connected to Alpha");
    expect(emptyText).not.toContain("Not connected to Beta");
    expect(emptyText).not.toContain("Reconnecting to Delta");
  });

  it("keeps small budget axis tick labels distinct", () => {
    const envId = EnvironmentId.make("env-1");
    const presentations = new Map([[envId, makePresentation("Local")]]);
    const tinyBudget: QuotaForecastBudgetSnapshot = {
      ...makeBudget("tiny", "Tiny Billing"),
      accounts: [{ id: "tiny-acct", label: "Tiny Billing", active: true, spent: 0.04, cap: 0.1 }],
    };
    const budgets = {
      envIds: [envId],
      budgets: [{ environmentId: envId, budget: tinyBudget }],
      loading: false,
    };
    const selection = selectQuotaForecast(
      presentations,
      DEFAULT_QUOTA_FORECAST_PREFERENCES,
      budgets,
    );
    const { view } = resolveQuotaForecast({
      presentations,
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      selection,
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    });
    expect(view?.yTicks.map((tick) => tick.label)).toEqual([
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
    const zeroView = resolveQuotaForecast({
      presentations,
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      selection: selectQuotaForecast(presentations, DEFAULT_QUOTA_FORECAST_PREFERENCES, {
        envIds: [envId],
        budgets: [{ environmentId: envId, budget: zeroBudget }],
        loading: false,
      }),
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    }).view!;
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
    const fallbackPanel = buildProviderLimitsPanelView({
      presentations: sessionOnly,
      providerId: "claude",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      history: null,
      historyError: null,
      nowMs: NOW_MS,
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
      buildProviderLimitsPanelView({
        presentations: codexMonthlyOnly,
        providerId: "codex",
        preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
        expanded: false,
        history: null,
        historyError: null,
        nowMs: NOW_MS,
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
    const weightedPanel = buildProviderLimitsPanelView({
      presentations: weightedCodex,
      providerId: "codex",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      history: null,
      historyError: null,
      nowMs: NOW_MS,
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
    const blockedPanel = buildProviderLimitsPanelView({
      presentations: blockedSession,
      providerId: "codex",
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, providerHorizons: { codex: "5h" } },
      expanded: true,
      history: null,
      historyError: null,
      nowMs: NOW_MS,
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
    const live3pPanel = buildProviderLimitsPanelView({
      presentations: agyLive3pOnly,
      providerId: "agy",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      history: {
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
      historyError: null,
      nowMs: NOW_MS,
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

  it("resolves thread mini forecast targets and keeps explicit Antigravity family overrides strict", () => {
    expect(resolveThreadMiniForecastTarget("claudeAgent", "claude-opus-4-6")).toEqual({
      providerId: "claude",
    });
    expect(resolveThreadMiniForecastTarget("codex", "gpt-5.3-codex")).toEqual({
      providerId: "codex",
    });
    expect(resolveThreadMiniForecastTarget("antigravity", "claude-sonnet-4-6")).toEqual({
      providerId: "agy",
      family: "3p",
    });
    expect(resolveThreadMiniForecastTarget("antigravity", "gemini-2.5-pro")).toEqual({
      providerId: "agy",
      family: "gemini",
    });
    expect(resolveThreadMiniForecastTarget("cursor", "auto")).toBeNull();

    const envId = EnvironmentId.make("env-1");
    const geminiOnly = new Map([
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
          ]),
        ]),
      ],
    ]);
    const missing3p = buildProviderLimitsPanelView({
      presentations: geminiOnly,
      providerId: "agy",
      preferences: DEFAULT_QUOTA_FORECAST_PREFERENCES,
      expanded: false,
      familyOverride: "3p",
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    });
    expect(missing3p.view).toBeNull();
    expect(missing3p.remainingPct).toBeNull();
    expect(missing3p.environmentId).toBeNull();
  });
});
