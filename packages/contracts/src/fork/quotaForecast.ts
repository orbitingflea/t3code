import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { UsageLimitSourceId } from "../usageLimitSourceId.ts";

export const QUOTA_FORECAST_WS_METHODS = {
  getHistory: "fork.quotaForecast.getHistory",
  getBudgets: "fork.quotaForecast.getBudgets",
  getGlobalResets: "fork.quotaForecast.getGlobalResets",
} as const;

export const QuotaForecastProvider = Schema.Literals(["claude", "codex", "agy"]);
export type QuotaForecastProvider = typeof QuotaForecastProvider.Type;

const QuotaForecastWindow = Schema.Struct({
  usedFraction: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  resetsAt: Schema.optional(IsoDateTime),
});

const QuotaForecastWindows = Schema.Struct({
  fiveHour: Schema.optional(QuotaForecastWindow),
  sevenDay: Schema.optional(QuotaForecastWindow),
});
export type QuotaForecastWindows = typeof QuotaForecastWindows.Type;

const QuotaForecastHistoryAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  provider: QuotaForecastProvider,
  health: Schema.String,
  disabled: Schema.Boolean,
  windows: QuotaForecastWindows,
  families: Schema.Record(Schema.String, QuotaForecastWindows),
});

const QuotaForecastHistoryPoint = Schema.Struct({
  ts: Schema.Number,
  accounts: Schema.Array(QuotaForecastHistoryAccount),
});
export type QuotaForecastHistoryPoint = typeof QuotaForecastHistoryPoint.Type;

export const QuotaForecastHistorySource = Schema.Struct({
  sourceId: UsageLimitSourceId,
  label: TrimmedNonEmptyString,
  intervalSeconds: Schema.optional(Schema.Number),
  retentionDays: Schema.optional(Schema.Number),
  truncated: Schema.Boolean,
  points: Schema.Array(QuotaForecastHistoryPoint),
  error: Schema.optional(TrimmedNonEmptyString),
});
export type QuotaForecastHistorySource = typeof QuotaForecastHistorySource.Type;

const GetQuotaForecastHistoryInput = Schema.Struct({
  since: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  provider: Schema.optional(QuotaForecastProvider),
  stepSeconds: Schema.optional(Schema.Number),
  limit: Schema.optional(PositiveInt),
  skipSourceIds: Schema.optional(Schema.Array(UsageLimitSourceId)),
  force: Schema.optional(Schema.Boolean),
});
export type GetQuotaForecastHistoryInput = typeof GetQuotaForecastHistoryInput.Type;

export const GetQuotaForecastHistoryResult = Schema.Struct({
  now: Schema.Number,
  sources: Schema.Array(QuotaForecastHistorySource),
});
export type GetQuotaForecastHistoryResult = typeof GetQuotaForecastHistoryResult.Type;

export const WsQuotaForecastGetHistoryRpc = Rpc.make(QUOTA_FORECAST_WS_METHODS.getHistory, {
  payload: GetQuotaForecastHistoryInput,
  success: GetQuotaForecastHistoryResult,
  error: EnvironmentAuthorizationError,
});

export const QuotaForecastBudgetAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  active: Schema.Boolean,
  spent: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  cap: Schema.Number.check(Schema.isGreaterThan(0)),
  credit: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  rotateAt: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  /** Part of the remaining amount that must stay unspent on this account. */
  reserve: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type QuotaForecastBudgetAccount = typeof QuotaForecastBudgetAccount.Type;

export const QuotaForecastBudgetPoint = Schema.Struct({
  ts: Schema.Number,
  spent: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type QuotaForecastBudgetPoint = typeof QuotaForecastBudgetPoint.Type;

export const QuotaForecastBudgetRefill = Schema.Struct({
  at: IsoDateTime,
  amount: Schema.Number.check(Schema.isGreaterThan(0)),
  accountId: TrimmedNonEmptyString,
  accountLabel: TrimmedNonEmptyString,
});
export type QuotaForecastBudgetRefill = typeof QuotaForecastBudgetRefill.Type;

export const QuotaForecastBudgetSnapshot = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  currency: TrimmedNonEmptyString,
  periodLabel: Schema.optional(TrimmedNonEmptyString),
  periodStartAt: IsoDateTime,
  periodEndAt: IsoDateTime,
  /** Where the projection ends when it goes past `periodEndAt`. */
  forecastEndAt: Schema.optional(IsoDateTime),
  checkedAt: IsoDateTime,
  billingEnabled: Schema.optional(Schema.Boolean),
  accounts: Schema.Array(QuotaForecastBudgetAccount),
  /** Expected refills after `checkedAt`. Without this field, every account refills to its cap at `periodEndAt`. */
  refills: Schema.optional(Schema.Array(QuotaForecastBudgetRefill)),
  points: Schema.Array(QuotaForecastBudgetPoint),
  error: Schema.optional(TrimmedNonEmptyString),
});
export type QuotaForecastBudgetSnapshot = typeof QuotaForecastBudgetSnapshot.Type;

const GetQuotaForecastBudgetsInput = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
});
export type GetQuotaForecastBudgetsInput = typeof GetQuotaForecastBudgetsInput.Type;

export const GetQuotaForecastBudgetsResult = Schema.Struct({
  now: Schema.Number,
  budgets: Schema.Array(QuotaForecastBudgetSnapshot),
});
export type GetQuotaForecastBudgetsResult = typeof GetQuotaForecastBudgetsResult.Type;

export const WsQuotaForecastGetBudgetsRpc = Rpc.make(QUOTA_FORECAST_WS_METHODS.getBudgets, {
  payload: GetQuotaForecastBudgetsInput,
  success: GetQuotaForecastBudgetsResult,
  error: EnvironmentAuthorizationError,
});

const QuotaGlobalResetProvider = Schema.Literals(["claude", "codex"]);
export type QuotaGlobalResetProvider = typeof QuotaGlobalResetProvider.Type;

const QuotaGlobalResetKind = Schema.Literals(["scheduled"]);
export type QuotaGlobalResetKind = typeof QuotaGlobalResetKind.Type;

const QuotaGlobalResetPrediction = Schema.Struct({
  provider: QuotaGlobalResetProvider,
  kind: QuotaGlobalResetKind,
  predictedAt: IsoDateTime,
  resetType: Schema.optional(TrimmedNonEmptyString),
  summary: Schema.optional(TrimmedNonEmptyString),
  sourceUrl: Schema.optional(TrimmedNonEmptyString),
  trackerName: TrimmedNonEmptyString,
  trackerUrl: TrimmedNonEmptyString,
  announcedAt: Schema.optional(IsoDateTime),
});
export type QuotaGlobalResetPrediction = typeof QuotaGlobalResetPrediction.Type;

const GetQuotaGlobalResetsInput = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
});
export type GetQuotaGlobalResetsInput = typeof GetQuotaGlobalResetsInput.Type;

export const GetQuotaGlobalResetsResult = Schema.Struct({
  now: Schema.Number,
  predictions: Schema.Array(QuotaGlobalResetPrediction),
});
export type GetQuotaGlobalResetsResult = typeof GetQuotaGlobalResetsResult.Type;

export const WsQuotaForecastGetGlobalResetsRpc = Rpc.make(
  QUOTA_FORECAST_WS_METHODS.getGlobalResets,
  {
    payload: GetQuotaGlobalResetsInput,
    success: GetQuotaGlobalResetsResult,
    error: EnvironmentAuthorizationError,
  },
);
