import type {
  GetQuotaForecastBudgetsInput,
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryInput,
  GetQuotaForecastHistoryResult,
  QuotaForecastHistorySource,
} from "@t3tools/contracts/fork/quotaForecast";
import { type ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProcessRunner from "../../processRunner.ts";
import * as SecretResolverLayer from "../../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../../secrets/settingsSecretValue.ts";
import * as Settings from "../../serverSettings.ts";
import { makeMonthlyBudgetSource } from "./monthlyBudgetSource.ts";
import { makeQuotaPoolApi } from "./quotaPoolApi.ts";

export interface QuotaForecastShape {
  readonly getHistory: (
    input: GetQuotaForecastHistoryInput,
  ) => Effect.Effect<GetQuotaForecastHistoryResult>;
  readonly getBudgets: (
    input: GetQuotaForecastBudgetsInput,
  ) => Effect.Effect<GetQuotaForecastBudgetsResult>;
}

export class QuotaForecastService extends Context.Service<
  QuotaForecastService,
  QuotaForecastShape
>()("t3/fork/quotaPool/QuotaForecastService") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Quota pool";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

const unavailable: QuotaForecastShape = {
  getHistory: () =>
    DateTime.now.pipe(
      Effect.map((now) => ({
        now: DateTime.toEpochMillis(now) / 1000,
        sources: [],
      })),
    ),
  getBudgets: () =>
    DateTime.now.pipe(
      Effect.map((now) => ({
        now: DateTime.toEpochMillis(now) / 1000,
        budgets: [],
      })),
    ),
};

export const make = Effect.gen(function* () {
  const poolApi = yield* makeQuotaPoolApi;
  const budgetSource = yield* makeMonthlyBudgetSource();
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;

  const readBearerKey = Effect.fnUntraced(function* (config: UsageLimitSourceConfig) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });

  const getHistory: QuotaForecastShape["getHistory"] = Effect.fnUntraced(function* (input) {
    const nowSeconds = DateTime.toEpochMillis(yield* DateTime.now) / 1000;
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const poolSources = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled && config.kind === "pool",
    );
    const sources: ReadonlyArray<QuotaForecastHistorySource> = yield* Effect.forEach(
      poolSources,
      ([rawId, config]) =>
        Effect.gen(function* () {
          const sourceId = rawId as UsageLimitSourceId;
          const label = sourceLabel(rawId, config);
          const bearerKey = yield* readBearerKey(config).pipe(Effect.orElseSucceed(() => ""));
          if (bearerKey.length === 0) {
            return {
              sourceId,
              label,
              truncated: false,
              points: [],
              error:
                typeof config.managementKey === "string"
                  ? "No bearer key configured."
                  : "Could not read the bearer key from its secret provider.",
            } satisfies QuotaForecastHistorySource;
          }
          const result = yield* poolApi
            .readHistory({ url: config.url, bearerKey }, input)
            .pipe(Effect.result);
          if (result._tag === "Failure") {
            return {
              sourceId,
              label,
              truncated: false,
              points: [],
              error: result.failure.detail,
            } satisfies QuotaForecastHistorySource;
          }
          const { intervalSeconds, retentionDays, truncated, points } = result.success;
          return {
            sourceId,
            label,
            ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
            ...(retentionDays !== undefined ? { retentionDays } : {}),
            truncated,
            points,
          } satisfies QuotaForecastHistorySource;
        }),
      { concurrency: "unbounded" },
    );
    return { now: nowSeconds, sources };
  });

  return QuotaForecastService.of({ getHistory, getBudgets: budgetSource.getBudgets });
});

export const layer = Layer.effect(QuotaForecastService, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
  Layer.provide(ProcessRunner.layer),
);

/** Server test layers that do not build this service still answer with empty history. */
export const orUnavailable = Effect.serviceOption(QuotaForecastService).pipe(
  Effect.map(Option.getOrElse(() => QuotaForecastService.of(unavailable))),
);
