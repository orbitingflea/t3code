import type {
  QuotaForecastHistoryPoint,
  QuotaForecastWindows,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { codexPlanLabel } from "../../provider/CodexProvider.ts";

const nullable = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

const PoolWindow = Schema.Struct({
  used_fraction: Schema.Finite,
  reset_at: nullable(Schema.Number),
});
const PoolWindows = Schema.Struct({
  five_hour: nullable(PoolWindow),
  seven_day: nullable(PoolWindow),
});
type PoolWindows = typeof PoolWindows.Type;

const PoolResetCredits = Schema.Struct({
  available_count: Schema.Number,
  next_expires_at: nullable(Schema.Number),
  next_credit_id: nullable(Schema.String),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        credit_id: Schema.String,
        label: Schema.String,
        description: Schema.optional(Schema.String),
        available_count: Schema.Number,
        expires_at: nullable(Schema.Number),
      }),
    ),
  ),
});

const PoolReading = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  health: Schema.String,
  disabled: Schema.optional(Schema.Boolean),
  windows: nullable(PoolWindows),
  families: nullable(Schema.Record(Schema.String, PoolWindows)),
});

const PoolAccount = Schema.Struct({
  ...PoolReading.fields,
  display_label: nullable(Schema.String),
  read_at: nullable(Schema.Number),
  email: nullable(Schema.String),
  org: nullable(Schema.String),
  plan: nullable(Schema.String),
  models: nullable(Schema.Array(Schema.String)),
  weight_5h: nullable(Schema.Number),
  weight_7d: nullable(Schema.Number),
  reset_credits: nullable(PoolResetCredits),
  limited_until: nullable(Schema.Number),
  error_detail: nullable(Schema.String),
});
type PoolAccount = typeof PoolAccount.Type;

export const PoolUsage = Schema.Struct({
  now: Schema.Number,
  pool_id: nullable(Schema.String),
  visibility_scope: nullable(Schema.String),
  accounts: Schema.Array(PoolAccount),
});

export const PoolHistory = Schema.Struct({
  now: Schema.Number,
  interval_s: Schema.optional(Schema.Number),
  retention_days: Schema.optional(Schema.Number),
  truncated: Schema.optional(Schema.Boolean),
  points: Schema.Array(Schema.Struct({ ts: Schema.Finite, accounts: Schema.Array(PoolReading) })),
});

const PROVIDERS = {
  claude: {
    driver: ProviderDriverKind.make("claudeAgent"),
    windowIds: ["five_hour", "seven_day"],
    planLabel: claudePlanLabel,
  },
  codex: {
    driver: ProviderDriverKind.make("codex"),
    windowIds: ["primary", "secondary"],
    planLabel: (plan: string) => codexPlanLabel(plan.toLowerCase()) ?? plan,
  },
  agy: {
    driver: ProviderDriverKind.make("antigravity"),
    windowIds: ["five_hour", "seven_day"],
    planLabel: (plan: string) => plan,
  },
} as const;
type PoolProvider = keyof typeof PROVIDERS;

const isPoolProvider = (provider: string): provider is PoolProvider =>
  Object.hasOwn(PROVIDERS, provider);

function claudePlanLabel(plan: string): string {
  const known = /^(pro|max|max_5x|max_20x|ultra|team|enterprise|free)$/i.test(plan);
  if (!known) return plan;
  const words = plan.toLowerCase().replace("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function familyLabel(family: string): string {
  switch (family) {
    case "3p":
      return "Claude & GPT (shared)";
    case "agy":
      return "Antigravity";
    default:
      return family.charAt(0).toUpperCase() + family.slice(1);
  }
}

const text = (value: string | null | undefined) => value?.trim() || undefined;

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !(value > 0)) return undefined;
  return Option.getOrUndefined(
    Option.map(DateTime.make(Math.round(value * 1000)), DateTime.formatIso),
  );
}

const familyWindows = (families: PoolAccount["families"]) =>
  Object.entries(families ?? {}).flatMap(([name, windows]) => {
    const family = name.trim().toLowerCase();
    return family ? [[family, windows] as const] : [];
  });

function accountWindows(
  account: PoolAccount,
  provider: PoolProvider,
): ReadonlyArray<ServerProviderUsageWindow> {
  const readAt = isoFromEpochSeconds(account.read_at);
  const toWindow = (
    period: keyof PoolWindows,
    id: string,
    label: string,
    window: PoolWindows[keyof PoolWindows],
  ): ReadonlyArray<ServerProviderUsageWindow> => {
    if (!window) return [];
    const resetsAt = isoFromEpochSeconds(window.reset_at);
    return [
      {
        id,
        kind: period === "five_hour" ? "session" : "weekly",
        label,
        usedPercent: clampPercent(window.used_fraction * 100),
        windowDurationMins: period === "five_hour" ? 5 * 60 : 7 * 24 * 60,
        ...(resetsAt ? { resetsAt } : {}),
        ...(readAt ? { readAt } : {}),
      },
    ];
  };

  const [sessionId, weeklyId] = PROVIDERS[provider].windowIds;
  const families = familyWindows(account.families);
  const windows =
    provider === "agy"
      ? (families.length > 0 ? families : [["agy", account.windows ?? {}] as const]).flatMap(
          ([family, scoped]) => [
            ...toWindow(
              "five_hour",
              `${family}-5h`,
              `${familyLabel(family)} · 5-hour`,
              scoped.five_hour,
            ),
            ...toWindow(
              "seven_day",
              `${family}-weekly`,
              `${familyLabel(family)} · Weekly`,
              scoped.seven_day,
            ),
          ],
        )
      : [
          ...toWindow("five_hour", sessionId, "Session", account.windows?.five_hour),
          ...toWindow("seven_day", weeklyId, "Weekly", account.windows?.seven_day),
          ...(provider === "claude" ? families : []).flatMap(([family, scoped]) =>
            toWindow("seven_day", `seven_day_${family}`, familyLabel(family), scoped.seven_day),
          ),
        ];
  if (windows.length > 0 || account.health !== "rate_limited") return windows;
  return toWindow("five_hour", sessionId, "Session", {
    used_fraction: 1,
    reset_at: account.limited_until,
  });
}

function resetCredits(
  raw: typeof PoolResetCredits.Type | null | undefined,
): ServerProviderResetCredits | undefined {
  if (!raw || !(raw.available_count >= 0)) return undefined;
  const nextExpiresAt = isoFromEpochSeconds(raw.next_expires_at);
  const nextCreditId = text(raw.next_credit_id);
  const options = (raw.options ?? []).flatMap((option) => {
    const creditId = text(option.credit_id);
    const label = text(option.label);
    if (!creditId || !label || !(option.available_count >= 0)) return [];
    const expiresAt = isoFromEpochSeconds(option.expires_at);
    return [
      {
        creditId,
        label,
        description: text(option.description) ?? label,
        availableCount: Math.floor(option.available_count),
        ...(expiresAt ? { expiresAt } : {}),
      },
    ];
  });
  return {
    availableCount: Math.floor(raw.available_count),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(nextCreditId ? { nextCreditId } : {}),
    ...(options.length > 0 ? { options } : {}),
  };
}

function accountLimits(account: PoolAccount, provider: PoolProvider, checkedAt: string) {
  const windows = accountWindows(account, provider);
  const needsLogin = account.health === "needs_login";
  if (
    needsLogin ||
    account.health === "error" ||
    (account.health === "unknown" && windows.length === 0)
  ) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message:
        text(account.error_detail) ??
        (needsLogin
          ? "Account requires sign-in on the quota pool."
          : "The quota pool could not read this account's usage."),
    });
  }
  const limits = makeUsageLimits({ checkedAt, windows });
  const credits = resetCredits(account.reset_credits);
  return {
    ...limits,
    windows: sortUsageWindows(PROVIDERS[provider].driver, limits.windows),
    ...(credits ? { resetCredits: credits } : {}),
  };
}

const positive = (weight: number | null | undefined) =>
  typeof weight === "number" && weight > 0 && Number.isFinite(weight) ? weight : undefined;

/** Accounts of a provider T3 Code has no driver for are listed in `unreadProviders`. */
export function toSourceAccounts(usage: typeof PoolUsage.Type, receivedAt: string) {
  const checkedAt = isoFromEpochSeconds(usage.now) ?? receivedAt;
  const accounts: UsageLimitSourceAccount[] = [];
  const unread = new Set<string>();
  for (const account of usage.accounts) {
    if (account.disabled) continue;
    const { provider } = account;
    if (!isPoolProvider(provider)) {
      if (provider.trim()) unread.add(provider.trim());
      continue;
    }
    const id = text(account.id);
    if (!id) continue;
    const label = text(account.display_label);
    const email = text(account.email);
    const workspaceId = text(account.org);
    const plan = text(account.plan);
    const models = Array.isArray(account.models)
      ? account.models.flatMap((entry) => {
          const model = text(entry);
          return model ? [model] : [];
        })
      : undefined;
    const fiveHour = positive(account.weight_5h);
    const sevenDay = positive(account.weight_7d);
    accounts.push({
      id,
      driver: PROVIDERS[provider].driver,
      ...(label ? { label } : {}),
      ...(email ? { email } : {}),
      ...(plan ? { plan: PROVIDERS[provider].planLabel(plan) } : {}),
      ...(models ? { models } : {}),
      quotaWeights: { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) },
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: accountLimits(account, provider, checkedAt),
    });
  }
  const poolId = text(usage.pool_id);
  return {
    accounts,
    unreadProviders: [...unread].toSorted(),
    ...(poolId ? { poolId, coversWholePool: usage.visibility_scope === "full" } : {}),
  };
}

function forecastWindows(raw: PoolWindows | null | undefined): QuotaForecastWindows {
  const convert = (window: PoolWindows[keyof PoolWindows]) => {
    if (!window) return undefined;
    const resetsAt = isoFromEpochSeconds(window.reset_at);
    return {
      usedFraction: Math.max(0, Math.min(1, window.used_fraction)),
      ...(resetsAt ? { resetsAt } : {}),
    };
  };
  const fiveHour = convert(raw?.five_hour);
  const sevenDay = convert(raw?.seven_day);
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}

export function toHistoryPoints(
  history: typeof PoolHistory.Type,
): ReadonlyArray<QuotaForecastHistoryPoint> {
  return history.points.flatMap(({ ts, accounts: readings }) => {
    const accounts = readings.flatMap(({ id: rawId, provider, health, disabled, ...reading }) => {
      const id = text(rawId);
      if (!id || !isPoolProvider(provider)) return [];
      const families = familyWindows(reading.families)
        .map(([family, windows]) => [family, forecastWindows(windows)] as const)
        .filter(([, windows]) => windows.fiveHour || windows.sevenDay);
      return [
        {
          id,
          provider,
          health,
          disabled: disabled === true,
          windows: forecastWindows(reading.windows),
          families: Object.fromEntries(families),
        },
      ];
    });
    return accounts.length > 0 ? [{ ts, accounts }] : [];
  });
}
