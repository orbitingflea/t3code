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

interface RollingHistoryWindow {
  readonly spanSeconds: number;
  readonly durationSeconds: number;
  readonly untilOffsetSeconds: number;
}

interface RecentRollingQuery {
  readonly spanSeconds: number;
  readonly durationSeconds: number;
  readonly untilOffsetSeconds: number;
  readonly provider: GetQuotaForecastHistoryInput["provider"];
  readonly stepSeconds: GetQuotaForecastHistoryInput["stepSeconds"];
  readonly limit: GetQuotaForecastHistoryInput["limit"];
  readonly skipSourceIds: ReadonlyArray<UsageLimitSourceId> | undefined;
  readonly lastRequestedAtMs: number;
}

interface ResolvedPoolSource {
  readonly id: UsageLimitSourceId;
  readonly config: UsageLimitSourceConfig;
  readonly bearerKey: string;
  readonly keyDigest: string;
}

function normalizeSkipSourceIds(
  skipSourceIds: ReadonlyArray<UsageLimitSourceId> | undefined,
): ReadonlyArray<UsageLimitSourceId> | undefined {
  if (skipSourceIds === undefined || skipSourceIds.length === 0) return undefined;
  return [...new Set(skipSourceIds)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sharedSkippedSourceIds(
  queries: ReadonlyArray<RecentRollingQuery>,
): ReadonlyArray<UsageLimitSourceId> | undefined {
  if (queries.length === 0) return undefined;
  const first = queries[0]?.skipSourceIds;
  if (first === undefined) return undefined;
  let shared = new Set(first);
  for (let index = 1; index < queries.length; index += 1) {
    const next = queries[index]?.skipSourceIds;
    if (next === undefined) return undefined;
    const nextSet = new Set(next);
    shared = new Set([...shared].filter((id) => nextSet.has(id)));
    if (shared.size === 0) return undefined;
  }
  return [...shared];
}

function isCacheableHistory(result: GetQuotaForecastHistoryResult): boolean {
  return result.sources.length > 0 && result.sources.every((source) => source.error === undefined);
}

function rollingHistoryWindow(
  input: GetQuotaForecastHistoryInput,
  nowSeconds: number,
): RollingHistoryWindow | null {
  if (input.since === undefined) return null;
  const until = input.until ?? nowSeconds;
  const untilOffset = until - nowSeconds;
  if (Math.abs(untilOffset) > ROLLING_WINDOW_TOLERANCE_SECONDS) return null;
  const durationSeconds = Math.round(until - input.since);
  const spanSeconds = Math.round(durationSeconds / 60) * 60;
  if (spanSeconds < MIN_ROLLING_SPAN_SECONDS) return null;
  return {
    spanSeconds,
    durationSeconds,
    untilOffsetSeconds: Math.max(
      -ROLLING_WINDOW_TOLERANCE_SECONDS,
      Math.min(ROLLING_WINDOW_TOLERANCE_SECONDS, Math.round(untilOffset)),
    ),
  };
}

function rollingHistoryCacheKey(
  poolSources: ReadonlyArray<ResolvedPoolSource>,
  window: RollingHistoryWindow,
  input: GetQuotaForecastHistoryInput,
): string {
  const sourcesKey = poolSources
    .map(({ id, config, keyDigest }) => [id, config.url, config.label ?? "", keyDigest])
    .toSorted(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  return JSON.stringify([
    sourcesKey,
    input.provider ?? null,
    input.stepSeconds ?? null,
    input.limit ?? null,
    window.spanSeconds,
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
    window: RollingHistoryWindow,
    input: GetQuotaForecastHistoryInput,
    nowMs: number,
  ) => {
    recentRollingQueries.delete(cacheKey);
    recentRollingQueries.set(cacheKey, {
      spanSeconds: window.spanSeconds,
      durationSeconds: window.durationSeconds,
      untilOffsetSeconds: window.untilOffsetSeconds,
      provider: input.provider,
      stepSeconds: input.stepSeconds,
      limit: input.limit,
      skipSourceIds: normalizeSkipSourceIds(input.skipSourceIds),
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

  const readEnabledPoolSources = Effect.fnUntraced(function* (
    skipSourceIds?: ReadonlyArray<UsageLimitSourceId>,
  ): Effect.fn.Return<ReadonlyArray<ResolvedPoolSource>> {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed((): ServerSettings | null => null),
    );
    const skipSet =
      skipSourceIds !== undefined && skipSourceIds.length > 0 ? new Set(skipSourceIds) : null;
    const enabled = Object.entries(settings?.usageLimitSources ?? {}).filter(
      ([id, config]) =>
        config.enabled &&
        config.kind === "pool" &&
        (skipSet === null || !skipSet.has(id as UsageLimitSourceId)),
    );
    return yield* Effect.forEach(enabled, ([rawId, config]) =>
      Effect.gen(function* () {
        const id = rawId as UsageLimitSourceId;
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
      ({ id: sourceId, config, bearerKey }) =>
        Effect.gen(function* () {
          const label = sourceLabel(sourceId, config);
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
    const poolSources = yield* readEnabledPoolSources(input.skipSourceIds);
    if (poolSources.length === 0) return { now: nowSeconds, sources: [] };

    const window = rollingHistoryWindow(input, nowSeconds);
    if (window === null) {
      return yield* fetchSources(poolSources, input);
    }

    const cacheKey = rollingHistoryCacheKey(poolSources, window, input);
    recordRollingQuery(cacheKey, window, input, nowMs);
    const staleMaxAgeMs = Math.min(
      HISTORY_STALE_MAX_AGE_MS,
      Math.floor((window.durationSeconds * 1000) / 2),
    );
    return yield* historyCache.get(cacheKey, fetchSources(poolSources, input), {
      force: input.force,
      staleMaxAgeMs,
    });
  });

  const warmHistory = Effect.gen(function* () {
    if (recentRollingQueries.size === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const activeQueries: Array<RecentRollingQuery> = [];
    for (const [key, query] of recentRollingQueries) {
      if (nowMs - query.lastRequestedAtMs >= ACTIVE_HISTORY_WARM_WINDOW_MS) {
        recentRollingQueries.delete(key);
        continue;
      }
      activeQueries.push(query);
    }
    if (activeQueries.length === 0) return;
    const poolSources = yield* readEnabledPoolSources(sharedSkippedSourceIds(activeQueries));
    if (poolSources.length === 0) return;
    yield* Effect.forEach(
      activeQueries,
      (query) =>
        Effect.gen(function* () {
          const skipSet = query.skipSourceIds ? new Set(query.skipSourceIds) : null;
          const queryPoolSources =
            skipSet === null
              ? poolSources
              : poolSources.filter((source) => !skipSet.has(source.id));
          if (queryPoolSources.length === 0) return;
          const currentSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const until = currentSeconds + query.untilOffsetSeconds;
          const input: GetQuotaForecastHistoryInput = {
            since: until - query.durationSeconds,
            until,
            ...(query.provider !== undefined ? { provider: query.provider } : {}),
            ...(query.stepSeconds !== undefined ? { stepSeconds: query.stepSeconds } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(query.skipSourceIds !== undefined ? { skipSourceIds: query.skipSourceIds } : {}),
          };
          const window = rollingHistoryWindow(input, currentSeconds);
          if (window === null) return;
          const cacheKey = rollingHistoryCacheKey(queryPoolSources, window, input);
          yield* historyCache.warm(cacheKey, fetchSources(queryPoolSources, input));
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
