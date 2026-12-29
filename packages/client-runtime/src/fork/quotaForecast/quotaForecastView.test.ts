import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastBudgetSnapshot } from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { layoutForecastChart } from "./quotaForecastChart.ts";
import { buildGlobalResetOverlay } from "./quotaForecastMath.ts";
import {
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
});

describe("merged limits panel helpers", () => {
  it("partitions primary 5h/7d windows separately from secondary limits for Claude, Codex, and Antigravity", () => {
    const envId = EnvironmentId.make("env-1");
    const claude = makeProvider("claudeAgent", [
      FIVE_HOUR_WINDOW,
      WEEKLY_WINDOW,
      {
        id: "seven_day_sonnet",
        kind: "weekly",
        label: "Sonnet weekly",
        usedPercent: 10,
        windowDurationMins: 10_080,
      },
      {
        id: "monthly_spend",
        kind: "monthly",
        label: "Monthly extra",
        usedPercent: 40,
      },
    ]);
    const agy = makeProvider("antigravity", [
      {
        id: "gemini-session",
        kind: "session",
        label: "Gemini · Session",
        usedPercent: 25,
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 35,
        windowDurationMins: 10_080,
      },
      {
        id: "3p-session",
        kind: "session",
        label: "Claude & GPT · Session",
        usedPercent: 50,
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 60,
        windowDurationMins: 10_080,
      },
    ]);
    const presentations = new Map([[envId, makePresentation("Local", [claude, agy])]]);
    const pools = collectLimitPools(collectLimitAccounts(presentations), NOW_MS);
    const claudePool = pools.find((p) => p.driver === "claudeAgent")!;
    const agyPool = pools.find((p) => p.driver === "antigravity")!;

    const claudeParts = partitionProviderLimitWindows(claudePool);
    expect(claudeParts.primary.map((w) => w.id)).toEqual(["five_hour", "seven_day"]);
    expect(claudeParts.secondary.map((w) => w.id)).toEqual(["seven_day_sonnet", "monthly_spend"]);

    const agyParts = partitionProviderLimitWindows(agyPool);
    expect(agyParts.primary.map((w) => w.id)).toEqual(["gemini-session", "gemini-weekly"]);
    expect(agyParts.secondary.map((w) => w.id)).toEqual(["3p-session", "3p-weekly"]);

    const agy3pParts = partitionProviderLimitWindows(agyPool, "3p");
    expect(agy3pParts.primary.map((w) => w.id)).toEqual(["3p-session", "3p-weekly"]);
    expect(agy3pParts.secondary.map((w) => w.id)).toEqual(["gemini-session", "gemini-weekly"]);
  });

  it("defaults collapsed panels to 7d/Gemini and attaches global reset projection when enabled", () => {
    const envId = EnvironmentId.make("env-1");
    const codex = makeProvider("codex", [FIVE_HOUR_WINDOW, WEEKLY_WINDOW]);
    const agy = makeProvider("antigravity", [
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 30,
        windowDurationMins: 10_080,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 50,
        windowDurationMins: 10_080,
      },
    ]);
    const presentations = new Map([[envId, makePresentation("Local", [codex, agy])]]);
    const prediction = {
      provider: "codex" as const,
      kind: "scheduled" as const,
      predictedAt: "2026-12-22T12:00:00.000Z",
      resetType: "regular",
      summary: "Reset tomorrow",
      sourceUrl: "https://x.com/thsottiaux/status/1",
      trackerName: "codex-resets.com",
      trackerUrl: "https://codex-resets.com/",
    };

    const collapsedCodex = buildProviderLimitsPanelView({
      presentations,
      providerId: "codex",
      expanded: false,
      preferences: {
        ...DEFAULT_QUOTA_FORECAST_PREFERENCES,
        providerHorizons: { codex: "5h" },
      },
      history: null,
      historyError: null,
      globalResets: [prediction],
      nowMs: NOW_MS,
    });
    expect(collapsedCodex.horizon.label).toBe("7d");
    expect(collapsedCodex.view?.globalReset?.postResetPoints.length).toBeGreaterThanOrEqual(2);

    const chart = layoutForecastChart(
      collapsedCodex.view!.series,
      { left: 40, right: 440, top: 20, bottom: 200 },
      100,
      collapsedCodex.view!.globalReset,
    );
    expect(chart.globalResetMarker).not.toBeNull();
    expect(chart.globalResetMarker?.postResetLine).toContain("M");
    expect(chart.sampleAt(chart.globalResetMarker!.x)?.globalReset?.trackerName).toBe(
      "codex-resets.com",
    );

    const disabledCodex = buildProviderLimitsPanelView({
      presentations,
      providerId: "codex",
      expanded: false,
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, globalResetsEnabled: false },
      history: null,
      historyError: null,
      globalResets: [prediction],
      nowMs: NOW_MS,
    });
    expect(disabledCodex.view?.globalReset).toBeNull();

    const collapsedAgy = buildProviderLimitsPanelView({
      presentations,
      providerId: "agy",
      expanded: false,
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, family: "3p" },
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    });
    expect(collapsedAgy.family).toBe("gemini");

    const expandedAgy = buildProviderLimitsPanelView({
      presentations,
      providerId: "agy",
      expanded: true,
      preferences: { ...DEFAULT_QUOTA_FORECAST_PREFERENCES, family: "3p" },
      history: null,
      historyError: null,
      nowMs: NOW_MS,
    });
    expect(expandedAgy.family).toBe("3p");

    expect(
      buildGlobalResetOverlay(collapsedCodex.view!.series, 2, {
        ...prediction,
        resetType: "banked",
      })?.postResetPoints,
    ).toEqual([]);
  });

  it("maps thread providers and models to mini forecast targets", () => {
    expect(
      resolveThreadMiniForecastTarget(ProviderDriverKind.make("claudeAgent"), "claude-opus-5-6"),
    ).toEqual({
      providerId: "claude",
    });
    expect(
      resolveThreadMiniForecastTarget(ProviderDriverKind.make("codex"), "gpt-6.3-astra"),
    ).toEqual({
      providerId: "codex",
    });
    expect(
      resolveThreadMiniForecastTarget(ProviderDriverKind.make("antigravity"), "gemini-4-neon"),
    ).toEqual({
      providerId: "agy",
      family: "gemini",
    });
    expect(
      resolveThreadMiniForecastTarget(ProviderDriverKind.make("antigravity"), "claude-opus-5-5"),
    ).toEqual({
      providerId: "agy",
      family: "3p",
    });
    expect(resolveThreadMiniForecastTarget(ProviderDriverKind.make("cursor"), "auto")).toBeNull();
  });
});
