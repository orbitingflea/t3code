import {
  type GetQuotaForecastHistoryInput,
  type QuotaForecastHistoryPoint,
  type QuotaForecastHistorySource,
  QuotaForecastProvider,
} from "@t3tools/contracts/fork/quotaForecast";
import {
  type ProviderConsumeResetCreditResult,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as UrlParams from "effect/http/UrlParams";

import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../../httpClientErrors.ts";
import type { makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import { PoolHistory, PoolUsage, toHistoryPoints, toSourceAccounts } from "./quotaPoolPayload.ts";

const MAX_RESPONSE_MIB = 4;
const MAX_RESPONSE_BYTES = MAX_RESPONSE_MIB * 1024 * 1024;

class QuotaPoolResponseLimitError extends Schema.TaggedError<QuotaPoolResponseLimitError>()(
  "QuotaPoolResponseLimitError",
  {},
) {}

type HistoryPayload = Omit<QuotaForecastHistorySource, "sourceId" | "label" | "error">;

interface QuotaPoolSourceTarget {
  readonly url: string;
  readonly bearerKey: string;
}

const decodeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(PoolUsage));
const decodeHistory = Schema.decodeUnknownEffect(Schema.fromJsonString(PoolHistory));
const decodeConsumed = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("ok"),
      outcome: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
      refreshed: Schema.optional(Schema.Boolean),
    }),
  ),
);
const decodeErrorCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);
const isQuotaPoolResponseLimitError = Schema.is(QuotaPoolResponseLimitError);
const responseLimitExceeded = () =>
  new UsageLimitSourceError({
    detail: `The quota pool response exceeds the ${MAX_RESPONSE_MIB} MiB limit.`,
  });
const mapResponseLimitError = <A, R>(
  effect: Effect.Effect<A, UsageLimitSourceError | QuotaPoolResponseLimitError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      QuotaPoolResponseLimitError: () => Effect.fail(responseLimitExceeded()),
    }),
  );

function mergeHistoryPayloads(responses: ReadonlyArray<HistoryPayload>): HistoryPayload {
  const byTs = new Map<number, Map<string, QuotaForecastHistoryPoint["accounts"][number]>>();
  for (const response of responses) {
    for (const point of response.points) {
      let accounts = byTs.get(point.ts);
      if (!accounts) {
        accounts = new Map();
        byTs.set(point.ts, accounts);
      }
      for (const account of point.accounts) {
        accounts.set(`${account.provider}:${account.id}`, account);
      }
    }
  }
  const intervalSeconds = responses.find((r) => r.intervalSeconds !== undefined)?.intervalSeconds;
  const retentionDays = responses.find((r) => r.retentionDays !== undefined)?.retentionDays;
  return {
    ...(intervalSeconds === undefined ? {} : { intervalSeconds }),
    ...(retentionDays === undefined ? {} : { retentionDays }),
    truncated: responses.some((r) => r.truncated),
    points: [...byTs.entries()]
      .toSorted((a, b) => a[0] - b[0])
      .map(([ts, accounts]) => ({ ts, accounts: [...accounts.values()] })),
  };
}

const UNREACHABLE_TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const RESET_TRANSPORT_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
const TIMEOUT_TRANSPORT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);

function describeFailure(error: unknown, timeout: string): string {
  if (Cause.isTimeoutError(error)) return `The quota pool did not answer within ${timeout}.`;
  if (HttpClientError.isHttpClientError(error)) {
    if (error.reason._tag === "StatusCodeError") {
      return `The quota pool answered with HTTP ${error.reason.response.status}.`;
    }
    const code = transportErrorCode(error);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The quota pool TLS certificate is not trusted (${code}). Add its CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined && TIMEOUT_TRANSPORT_CODES.has(code)) {
      return `The quota pool did not answer within ${timeout}.`;
    }
    if (code !== undefined && RESET_TRANSPORT_CODES.has(code)) {
      return "The connection to the quota pool closed unexpectedly.";
    }
    if (
      (code !== undefined && UNREACHABLE_TRANSPORT_CODES.has(code)) ||
      (code === undefined && error.reason._tag === "TransportError")
    ) {
      return "Could not reach the quota pool.";
    }
    if (code !== undefined) return `The quota pool request failed (${code}).`;
  }
  return "The quota pool request failed.";
}

const CONSUME_ERRORS = new Map([
  ["forbidden", "This quota pool key does not have permission to redeem reset credits."],
  ["unauthorized", "The quota pool rejected the configured bearer key."],
  ["unknown_account", "That account is no longer listed on the quota pool."],
  ["unsupported_provider", "Reset credits are not supported for this provider."],
  [
    "claude_reset_credits_disabled",
    "Claude reset-credit redemption is disabled on this quota pool.",
  ],
  ["cooldown", "This account is in a reset cooldown. Try again later."],
  ["busy", "Another reset-credit redemption is already in progress for this account."],
  ["rate_limited", "The provider rate-limited this reset-credit request."],
  ["needs_login", "This account needs to sign in again before redeeming credits."],
  ["unconfirmed", "Could not confirm whether the reset credit was applied."],
  ["missing_credit_id", "The selected reset credit is no longer valid. Refresh and try again."],
  ["invalid_credit_id", "The selected reset credit is no longer valid. Refresh and try again."],
]);

const CONSUME_OUTCOMES = {
  reset: "reset",
  nothing_to_reset: "nothingToReset",
  no_credit: "noCredit",
  already_redeemed: "alreadyRedeemed",
} as const;

function poolBaseUrl(raw: string): URL | undefined {
  const url = URL.parse(raw.trim());
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  url.pathname = url.pathname.replace(/(\/v1\/usage(?:\/history)?)?\/*$/i, "") + "/";
  return url;
}

/** Canonical origin and endpoint for a quota pool source URL, or undefined if invalid. */
export function quotaPoolEndpoint(raw: string) {
  const base = poolBaseUrl(raw);
  return (
    base && {
      origin: base.origin,
      endpoint: `${base.origin}${base.pathname.replace(/\/+$/, "")}`,
    }
  );
}

export const makeQuotaPoolApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  const send = Effect.fn("QuotaPoolApi.send")(function* (
    target: QuotaPoolSourceTarget,
    path: string,
    body?: Record<string, string>,
  ) {
    const base = poolBaseUrl(target.url);
    if (!base)
      return yield* new UsageLimitSourceError({ detail: "The quota pool URL is not valid." });
    const url = new URL(path, base).toString();
    const request =
      body === undefined
        ? HttpClientRequest.get(url)
        : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body));
    const timeout = body === undefined ? "15 seconds" : "30 seconds";
    let bytes = 0;
    return yield* (body === undefined ? HttpClient.filterStatusOk(client) : client)
      .execute(
        request.pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setHeader("Authorization", `Bearer ${target.bearerKey}`),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.mapEffect((chunk) => {
              bytes += chunk.byteLength;
              return bytes > MAX_RESPONSE_BYTES
                ? Effect.fail(new QuotaPoolResponseLimitError())
                : Effect.succeed(chunk);
            }),
            Stream.decodeText(),
            Stream.mkString,
            Effect.map((text) => ({ status: response.status, text })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(timeout),
        Effect.mapError((error) =>
          isUsageLimitSourceError(error) || isQuotaPoolResponseLimitError(error)
            ? error
            : new UsageLimitSourceError({ detail: describeFailure(error, timeout) }),
        ),
      );
  });

  const unexpected = (kind: string) => (cause: Schema.SchemaError) =>
    Effect.logDebug("quota pool decode failed", { kind, cause }).pipe(
      Effect.andThen(
        new UsageLimitSourceError({
          detail: `The quota pool returned an unexpected ${kind} response.`,
        }),
      ),
    );

  const readAccounts = Effect.fn("QuotaPoolApi.readAccounts")(function* (
    target: QuotaPoolSourceTarget,
  ) {
    const { text } = yield* send(target, "v1/usage").pipe(mapResponseLimitError);
    const usage = yield* decodeUsage(text).pipe(Effect.catch(unexpected("usage")));
    return toSourceAccounts(usage, DateTime.formatIso(yield* DateTime.now));
  });

  const consumeResetCredit = Effect.fn("QuotaPoolApi.consumeResetCredit")(function* (
    target: QuotaPoolSourceTarget,
    rawAccountId: string,
    rawCreditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const accountId = rawAccountId.trim();
    if (!accountId || accountId.includes("/") || accountId.includes("..")) {
      return yield* new UsageLimitSourceError({ detail: "Invalid quota pool account identifier." });
    }
    const creditId = rawCreditId.trim();
    const { status, text } = yield* send(
      target,
      `v1/accounts/${encodeURIComponent(accountId)}/reset-credits/consume`,
      creditId ? { credit_id: creditId } : {},
    ).pipe(mapResponseLimitError);
    if (status < 200 || status >= 300) {
      const code = Option.getOrUndefined(decodeErrorCode(text))?.error ?? "";
      return yield* new UsageLimitSourceError({
        detail:
          CONSUME_ERRORS.get(code) ??
          `The quota pool refused the reset-credit request (HTTP ${status}).`,
      });
    }
    const consumed = yield* decodeConsumed(text).pipe(Effect.catch(unexpected("reset-credit")));
    const outcome = CONSUME_OUTCOMES[consumed.outcome];
    return outcome === "reset" && consumed.refreshed === false
      ? {
          outcome,
          warning:
            "Credit redeemed, but the quota pool could not refresh this account yet. Readings will update on the next poll.",
        }
      : { outcome };
  });

  const fetchHistory = Effect.fn("QuotaPoolApi.fetchHistory")(function* (
    target: QuotaPoolSourceTarget,
    query: GetQuotaForecastHistoryInput,
  ): Effect.fn.Return<HistoryPayload, UsageLimitSourceError | QuotaPoolResponseLimitError> {
    const params = UrlParams.toString({
      since: query.since,
      until: query.until,
      provider: query.provider,
      step_s: query.stepSeconds,
      limit: query.limit,
    });
    const { text } = yield* send(target, `v1/usage/history?${params}`);
    const history = yield* decodeHistory(text).pipe(Effect.catch(unexpected("history")));
    return {
      ...(history.interval_s === undefined ? {} : { intervalSeconds: history.interval_s }),
      ...(history.retention_days === undefined ? {} : { retentionDays: history.retention_days }),
      truncated: history.truncated === true,
      points: toHistoryPoints(history),
    };
  });

  const readHistoryByProvider = Effect.fn("QuotaPoolApi.readHistoryByProvider")(function* (
    target: QuotaPoolSourceTarget,
    query: GetQuotaForecastHistoryInput,
  ): Effect.fn.Return<
    Omit<QuotaForecastHistorySource, "sourceId" | "label">,
    UsageLimitSourceError
  > {
    const results = yield* Effect.forEach(
      QuotaForecastProvider.literals,
      (provider) =>
        fetchHistory(target, { ...query, provider }).pipe(
          mapResponseLimitError,
          Effect.result,
          Effect.map((result) => ({ provider, result })),
        ),
      { concurrency: "unbounded" },
    );
    const successes: HistoryPayload[] = [];
    const failures: Array<{ readonly provider: QuotaForecastProvider; readonly detail: string }> =
      [];
    for (const entry of results) {
      if (Result.isSuccess(entry.result)) {
        successes.push(entry.result.success);
      } else {
        failures.push({ provider: entry.provider, detail: entry.result.failure.detail });
      }
    }
    if (successes.length === 0) {
      const details = new Set(failures.map((failure) => failure.detail));
      return yield* new UsageLimitSourceError({
        detail:
          details.size === 1
            ? failures[0]!.detail
            : failures.map((failure) => `${failure.provider}: ${failure.detail}`).join("; "),
      });
    }
    const merged = mergeHistoryPayloads(successes);
    return failures.length === 0
      ? merged
      : {
          ...merged,
          error: failures.map((failure) => `${failure.provider}: ${failure.detail}`).join("; "),
        };
  });

  const readHistory = Effect.fn("QuotaPoolApi.readHistory")(function* (
    target: QuotaPoolSourceTarget,
    query: GetQuotaForecastHistoryInput,
  ): Effect.fn.Return<
    Omit<QuotaForecastHistorySource, "sourceId" | "label">,
    UsageLimitSourceError
  > {
    if (query.provider !== undefined) {
      return yield* fetchHistory(target, query).pipe(mapResponseLimitError);
    }
    return yield* fetchHistory(target, query).pipe(
      Effect.catchTags({
        QuotaPoolResponseLimitError: () => readHistoryByProvider(target, query),
      }),
    );
  });

  return { readAccounts, consumeResetCredit, readHistory };
});

type SourceConfig = Pick<UsageLimitSourceConfig, "kind" | "url">;

/** Wraps the upstream CLIProxyAPI client so quota pool sources route through one fork boundary. */
export const withQuotaPoolUsageSource = Effect.fn("QuotaPoolApi.withUsageSource")(function* (
  cliproxy: Pick<Effect.Success<typeof makeCliproxyApi>, "readAccounts" | "consume">,
) {
  const pool = yield* makeQuotaPoolApi;
  return {
    endpoint: ({ kind, url }: SourceConfig) =>
      kind === "pool" ? (quotaPoolEndpoint(url) ?? {}) : {},
    supportsConsume: (kind: SourceConfig["kind"]) => kind === "cliproxy" || kind === "pool",
    readAccounts: ({ kind, url }: SourceConfig, managementKey: string) =>
      kind === "pool"
        ? pool.readAccounts({ url, bearerKey: managementKey })
        : cliproxy.readAccounts({ url, managementKey }),
    consume: (
      { kind, url }: SourceConfig,
      managementKey: string,
      accountId: string,
      creditId: string,
    ) =>
      kind === "pool"
        ? pool.consumeResetCredit({ url, bearerKey: managementKey }, accountId, creditId)
        : cliproxy.consume({ url, managementKey }, accountId, creditId),
  };
});
