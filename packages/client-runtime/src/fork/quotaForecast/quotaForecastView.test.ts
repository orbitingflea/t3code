import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastBudgetSnapshot } from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import {
  DEFAULT_QUOTA_FORECAST_PREFERENCES,
  resolveQuotaForecast,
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
): EnvironmentPresentationWithProviders {
  return {
    entry: { target: { _tag: "PrimaryConnectionTarget", label } },
    connection: { phase: "connected" },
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
});
