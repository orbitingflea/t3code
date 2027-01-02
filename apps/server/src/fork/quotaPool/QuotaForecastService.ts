import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type {
  GetQuotaForecastBudgetsInput,
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryInput,
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsInput,
  GetQuotaGlobalResetsResult,
  QuotaForecastHistorySource,
} from "@t3tools/contracts/fork/quotaForecast";
import { type ServerSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as SecretResolverLayer from "../../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../../secrets/settingsSecretValue.ts";
import * as Settings from "../../serverSettings.ts";
import { makeGlobalResetsSource } from "./globalResetsSource.ts";
import { makeMonthlyBudgetSource } from "./monthlyBudgetSource.ts";
import { makeQuotaPoolApi } from "./quotaPoolApi.ts";
import { makeSwrCache } from "./swrCache.ts";

export interface QuotaForecastShape {
  readonly getHistory: (
    input: GetQuotaForecastHistoryInput,
  ) => Effect.Effect<GetQuotaForecastHistoryResult>;
  readonly getBudgets: (
    input: GetQuotaForecastBudgetsInput,
  ) => Effect.Effect<GetQuotaForecastBudgetsResult>;
  readonly getGlobalResets: (
    input: GetQuotaGlobalResetsInput,
  ) => Effect.Effect<GetQuotaGlobalResetsResult>;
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
    Effect.map(DateTime.now, (now) => ({ now: DateTime.toEpochMillis(now) / 1000, sources: [] })),
  getBudgets: () =>
    Effect.map(DateTime.now, (now) => ({ now: DateTime.toEpochMillis(now) / 1000, budgets: [] })),
  getGlobalResets: () =>
    Effect.map(DateTime.now, (now) => ({
      now: DateTime.toEpochMillis(now) / 1000,
      predictions: [],
    })),
};

const HISTORY_CACHE_TTL_MS = 60_000;
const HISTORY_STALE_MAX_AGE_MS = 15 * 60_000;
const HISTORY_RETRY_COOLDOWN_MS = 60_000;
const ROLLING_WINDOW_TOLERANCE_SECONDS = 90;
const MIN_ROLLING_SPAN_SECONDS = 600;
const MAX_HISTORY_CACHE_ENTRIES = 12;
const ACTIVE_HISTORY_WARM_WINDOW_MS = 24 * 60 * 60_000;
const BACKGROUND_WARM_INTERVAL_MS = 2 * 60_000;

interface RecentRollingQuery {
  readonly lookbackSeconds: number;
  readonly leadSeconds: number;
  readonly provider: GetQuotaForecastHistoryInput["provider"];
  readonly stepSeconds: GetQuotaForecastHistoryInput["stepSeconds"];
  readonly limit: GetQuotaForecastHistoryInput["limit"];
  readonly lastRequestedAtMs: number;
}

interface ResolvedPoolSource {
  readonly id: string;
  readonly config: UsageLimitSourceConfig;
  readonly bearerKey: string;
  readonly keyDigest: string;
}

function isCacheableHistory(result: GetQuotaForecastHistoryResult): boolean {
  return result.sources.length > 0 && result.sources.every((source) => source.error === undefined);
}

function rollingHistoryCacheKey(
  poolSources: ReadonlyArray<ResolvedPoolSource>,
  input: GetQuotaForecastHistoryInput,
  nowSeconds: number,
): string | null {
  if (input.since === undefined) return null;
  const until = input.until ?? nowSeconds;
  if (Math.abs(until - nowSeconds) > ROLLING_WINDOW_TOLERANCE_SECONDS) return null;
  const spanSeconds = Math.round((until - input.since) / 60) * 60;
  if (spanSeconds < MIN_ROLLING_SPAN_SECONDS) return null;
  const sourcesKey = poolSources
    .map(({ id, config, keyDigest }) => [id, config.url, config.label ?? "", keyDigest])
    .toSorted(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  return JSON.stringify([
    sourcesKey,
    input.provider ?? null,
    input.stepSeconds ?? null,
    input.limit ?? null,
    spanSeconds,
  ]);
}

const makeInternal = Effect.gen(function* () {
  const poolApi = yield* makeQuotaPoolApi;
  const budgetSource = yield* makeMonthlyBudgetSource;
  const globalResetsSource = yield* makeGlobalResetsSource;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const digest = yield* Digest.Digest;
  const textEncoder = new TextEncoder();
  const historyCache = yield* makeSwrCache<GetQuotaForecastHistoryResult>({
    ttlMs: HISTORY_CACHE_TTL_MS,
    staleMaxAgeMs: HISTORY_STALE_MAX_AGE_MS,
    retryCooldownMs: HISTORY_RETRY_COOLDOWN_MS,
    maxEntries: MAX_HISTORY_CACHE_ENTRIES,
    isCacheable: isCacheableHistory,
  });
  const recentRollingQueries = new Map<string, RecentRollingQuery>();

  const recordRollingQuery = (
    cacheKey: string,
    input: GetQuotaForecastHistoryInput,
    nowMs: number,
  ) => {
    if (input.since === undefined) return;
    const nowSeconds = Math.floor(nowMs / 1000);
    const leadSeconds = Math.max(0, Math.round((input.until ?? nowSeconds) - nowSeconds));
    const lookbackSeconds = Math.max(60, Math.round(nowSeconds - input.since));
    recentRollingQueries.delete(cacheKey);
    recentRollingQueries.set(cacheKey, {
      lookbackSeconds,
      leadSeconds,
      provider: input.provider,
      stepSeconds: input.stepSeconds,
      limit: input.limit,
      lastRequestedAtMs: nowMs,
    });
    while (recentRollingQueries.size > MAX_HISTORY_CACHE_ENTRIES) {
      const oldestKey = recentRollingQueries.keys().next().value;
      if (oldestKey === undefined) break;
      recentRollingQueries.delete(oldestKey);
    }
  };

  const readBearerKey = Effect.fnUntraced(function* (config: UsageLimitSourceConfig) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });

  const readEnabledPoolSources = Effect.fnUntraced(function* (): Effect.fn.Return<
    ReadonlyArray<ResolvedPoolSource>
  > {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const enabled = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([, config]) => config.enabled && config.kind === "pool",
    );
    return yield* Effect.forEach(enabled, ([id, config]) =>
      Effect.gen(function* () {
        const bearerKey = yield* readBearerKey(config).pipe(Effect.orElseSucceed(() => ""));
        const keyDigest = yield* digest.digestHex(Digest.sha256, textEncoder.encode(bearerKey));
        return { id, config, bearerKey, keyDigest };
      }),
    );
  });

  const fetchSources = Effect.fnUntraced(function* (
    poolSources: ReadonlyArray<ResolvedPoolSource>,
    input: GetQuotaForecastHistoryInput,
  ): Effect.fn.Return<GetQuotaForecastHistoryResult> {
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
    const sources: ReadonlyArray<QuotaForecastHistorySource> = yield* Effect.forEach(
      poolSources,
      ({ id: rawId, config, bearerKey }) =>
        Effect.gen(function* () {
          const sourceId = rawId as UsageLimitSourceId;
          const label = sourceLabel(rawId, config);
          const unread = (error: string) => ({
            sourceId,
            label,
            truncated: false,
            points: [],
            error,
          });
          if (bearerKey.length === 0) {
            return unread(
              typeof config.managementKey === "string"
                ? "No bearer key configured."
                : "Could not read the bearer key from its secret provider.",
            );
          }
          return yield* poolApi.readHistory({ url: config.url, bearerKey }, input).pipe(
            Effect.map((history) => ({ sourceId, label, ...history })),
            Effect.catch(({ detail }) => Effect.succeed(unread(detail))),
          );
        }),
      { concurrency: "unbounded" },
    );
    return { now: nowSeconds, sources };
  });

  const getHistory: QuotaForecastShape["getHistory"] = Effect.fnUntraced(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowSeconds = nowMs / 1000;
    const poolSources = yield* readEnabledPoolSources();
    if (poolSources.length === 0) return { now: nowSeconds, sources: [] };

    const cacheKey = rollingHistoryCacheKey(poolSources, input, nowSeconds);
    if (cacheKey === null) {
      return yield* fetchSources(poolSources, input);
    }

    recordRollingQuery(cacheKey, input, nowMs);
    return yield* historyCache.get(cacheKey, fetchSources(poolSources, input), {
      force: input.force,
    });
  });

  const warmHistory = Effect.gen(function* () {
    if (recentRollingQueries.size === 0) return;
    const poolSources = yield* readEnabledPoolSources();
    if (poolSources.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const activeQueries: Array<RecentRollingQuery> = [];
    for (const [key, query] of recentRollingQueries) {
      if (nowMs - query.lastRequestedAtMs >= ACTIVE_HISTORY_WARM_WINDOW_MS) {
        recentRollingQueries.delete(key);
        continue;
      }
      activeQueries.push(query);
    }
    yield* Effect.forEach(
      activeQueries,
      (query) =>
        Effect.gen(function* () {
          const currentSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const input: GetQuotaForecastHistoryInput = {
            since: currentSeconds - query.lookbackSeconds,
            until: currentSeconds + query.leadSeconds,
            ...(query.provider !== undefined ? { provider: query.provider } : {}),
            ...(query.stepSeconds !== undefined ? { stepSeconds: query.stepSeconds } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
          };
          const cacheKey = rollingHistoryCacheKey(poolSources, input, currentSeconds);
          if (cacheKey === null) return;
          yield* historyCache.warm(cacheKey, fetchSources(poolSources, input));
        }),
      { concurrency: "unbounded" },
    );
  });

  const warmHostOnce = Effect.all(
    [budgetSource.warm.pipe(Effect.ignoreCause), warmHistory.pipe(Effect.ignoreCause)],
    { concurrency: "unbounded" },
  ).pipe(Effect.asVoid);

  const warmGlobalResetsOnce = globalResetsSource.warmIfActive.pipe(Effect.ignoreCause);

  return {
    service: QuotaForecastService.of({
      getHistory,
      getBudgets: budgetSource.getBudgets,
      getGlobalResets: globalResetsSource.getGlobalResets,
    }),
    warmHostOnce,
    warmGlobalResetsOnce,
  };
});

export const make = Effect.map(makeInternal, ({ service }) => service);

const makeWithBackgroundWarm = Effect.gen(function* () {
  const { service, warmHostOnce, warmGlobalResetsOnce } = yield* makeInternal;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  yield* Effect.all(
    [
      backgroundPolicy.shouldRunHostWork.pipe(
        Effect.flatMap((allowed) => (allowed ? warmHostOnce : Effect.void)),
      ),
      backgroundPolicy.shouldRunOpportunisticWork.pipe(
        Effect.flatMap((allowed) => (allowed ? warmGlobalResetsOnce : Effect.void)),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.catchCause((cause) => Effect.logDebug("Quota forecast warm failed", { cause })),
    Effect.andThen(Effect.sleep(BACKGROUND_WARM_INTERVAL_MS)),
    Effect.forever,
    Effect.withTracerEnabled(false),
    Effect.forkScoped,
  );
  return service;
});

export const layer = Layer.effect(QuotaForecastService, makeWithBackgroundWarm).pipe(
  Layer.provide(SecretResolverLayer.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layerDigest),
);

/** Server test layers that do not build this service still answer with empty history. */
export const orUnavailable = Effect.serviceOption(QuotaForecastService).pipe(
  Effect.map(Option.getOrElse(() => QuotaForecastService.of(unavailable))),
);
