import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { UsageLimitSourceId } from "../usageLimitSourceId.ts";

export const QUOTA_FORECAST_WS_METHODS = {
  getHistory: "fork.quotaForecast.getHistory",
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
export type QuotaForecastHistoryAccount = typeof QuotaForecastHistoryAccount.Type;

const QuotaForecastHistoryPoint = Schema.Struct({
  ts: Schema.Number,
  accounts: Schema.Array(QuotaForecastHistoryAccount),
});
export type QuotaForecastHistoryPoint = typeof QuotaForecastHistoryPoint.Type;

const QuotaForecastHistorySource = Schema.Struct({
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
