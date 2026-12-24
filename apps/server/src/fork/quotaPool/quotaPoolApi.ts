import type {
  GetQuotaForecastHistoryInput,
  QuotaForecastHistoryAccount,
  QuotaForecastHistoryPoint,
  QuotaForecastProvider,
  QuotaForecastWindows,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditResult,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { codexPlanLabel } from "../../provider/CodexProvider.ts";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MAX_USAGE_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;

export interface QuotaPoolSourceTarget {
  readonly url: string;
  readonly bearerKey: string;
}

const PoolWindowSchema = Schema.Struct({
  used_fraction: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
});

const PoolWindowsSchema = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(PoolWindowSchema)),
  seven_day: Schema.optional(Schema.NullOr(PoolWindowSchema)),
});

const PoolResetCreditOptionSchema = Schema.Struct({
  credit_id: Schema.String,
  kind: Schema.optional(Schema.String),
  label: Schema.String,
  description: Schema.optional(Schema.String),
  available_count: Schema.Number,
  expires_at: Schema.optional(Schema.NullOr(Schema.Number)),
});

const PoolResetCreditsSchema = Schema.Struct({
  available_count: Schema.Number,
  next_expires_at: Schema.optional(Schema.NullOr(Schema.Number)),
  next_credit_id: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.Array(PoolResetCreditOptionSchema)),
});

const PoolAccountSchema = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  display_label: Schema.optional(Schema.NullOr(Schema.String)),
  disabled: Schema.optional(Schema.Boolean),
  health: Schema.String,
  read_at: Schema.optional(Schema.NullOr(Schema.Number)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  org: Schema.optional(Schema.NullOr(Schema.String)),
  plan: Schema.optional(Schema.NullOr(Schema.String)),
  weight_5h: Schema.optional(Schema.NullOr(Schema.Number)),
  weight_7d: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_credits: Schema.optional(Schema.NullOr(PoolResetCreditsSchema)),
  windows: Schema.optional(Schema.NullOr(PoolWindowsSchema)),
  families: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, PoolWindowsSchema))),
  limited_until: Schema.optional(Schema.NullOr(Schema.Number)),
  family_limited_until: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Number))),
  error_detail: Schema.optional(Schema.NullOr(Schema.String)),
});

const PoolUsageResponseSchema = Schema.Struct({
  now: Schema.Number,
  accounts: Schema.Array(PoolAccountSchema),
});

const PoolHistoryAccountSchema = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  health: Schema.String,
  disabled: Schema.optional(Schema.Boolean),
  windows: Schema.optional(Schema.NullOr(PoolWindowsSchema)),
  families: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, PoolWindowsSchema))),
});

const PoolHistoryPointSchema = Schema.Struct({
  ts: Schema.Number,
  accounts: Schema.Array(PoolHistoryAccountSchema),
});

const PoolHistoryResponseSchema = Schema.Struct({
  now: Schema.Number,
  since: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  interval_s: Schema.optional(Schema.Number),
  retention_days: Schema.optional(Schema.Number),
  truncated: Schema.optional(Schema.Boolean),
  points: Schema.Array(PoolHistoryPointSchema),
});

const PoolConsumeSuccessSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  outcome: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
  refreshed: Schema.optional(Schema.Boolean),
});

const PoolErrorBodySchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  retryable: Schema.optional(Schema.Boolean),
});

const decodeUsageJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PoolUsageResponseSchema));
const decodeHistoryJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PoolHistoryResponseSchema),
);
const decodeConsumeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PoolConsumeSuccessSchema),
);
const decodeErrorJson = Schema.decodeUnknownOption(Schema.fromJsonString(PoolErrorBodySchema));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

type PoolWindow = typeof PoolWindowSchema.Type;
type PoolWindows = typeof PoolWindowsSchema.Type;
type PoolAccount = typeof PoolAccountSchema.Type;
type PoolResetCredits = typeof PoolResetCreditsSchema.Type;

const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function nodeErrorCode(cause: unknown): string | undefined {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
}

function describePoolFailure(error: unknown, timeoutLabel = "15 seconds"): string {
  if (Cause.isTimeoutError(error)) {
    return `The quota pool did not answer within ${timeoutLabel}.`;
  }
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The quota pool answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The quota pool TLS certificate is not trusted (${code}). Add its CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The quota pool request failed (${code}).`;
  }
  return "The quota pool request failed.";
}

function normalizeQuotaPoolBaseUrl(raw: string): URL | undefined {
  const parsed = URL.parse(raw.trim());
  if (
    !parsed ||
    !/^https?:$/.test(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  parsed.pathname = parsed.pathname.replace(/(\/v1\/usage(?:\/history)?)?\/*$/i, "") + "/";
  return parsed;
}

/** Canonical origin and endpoint for a quota pool source URL, or undefined if invalid. */
export function quotaPoolEndpoint(raw: string):
  | {
      readonly origin: string;
      readonly endpoint: string;
    }
  | undefined {
  const base = normalizeQuotaPoolBaseUrl(raw);
  if (!base) return undefined;
  return {
    origin: base.origin,
    endpoint: `${base.origin}${base.pathname.replace(/\/+$/, "")}`,
  };
}

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const parsed = DateTime.make(Math.round(value * 1000));
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function readBoundedText(
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
  label: string,
) {
  let bytes = 0;
  return response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > maxBytes
        ? Effect.fail(
            new UsageLimitSourceError({
              detail: `${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`,
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );
}

function formatClaudePlan(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  switch (trimmed.toLowerCase()) {
    case "pro":
      return "Pro";
    case "max":
      return "Max";
    case "max_5x":
      return "Max 5x";
    case "max_20x":
      return "Max 20x";
    case "ultra":
      return "Ultra";
    case "team":
      return "Team";
    case "enterprise":
      return "Enterprise";
    case "free":
      return "Free";
    default:
      return trimmed;
  }
}

function formatPoolPlan(provider: string, raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (provider === "codex") {
    return codexPlanLabel(trimmed.toLowerCase()) ?? trimmed;
  }
  if (provider === "claude") {
    return formatClaudePlan(trimmed);
  }
  return trimmed;
}

function formatFamilyLabel(family: string): string {
  switch (family.toLowerCase()) {
    case "gemini":
      return "Gemini";
    case "3p":
      return "Claude & GPT (shared)";
    case "agy":
      return "Antigravity";
    default:
      return family.charAt(0).toUpperCase() + family.slice(1);
  }
}

function toUsageWindow(input: {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly window: PoolWindow;
  readonly windowDurationMins: number;
  readonly readAt: string | undefined;
}): ServerProviderUsageWindow {
  const resetsAt = isoFromEpochSeconds(input.window.reset_at);
  return {
    id: input.id,
    kind: input.kind,
    label: input.label,
    usedPercent: clampPercent(clampFraction(input.window.used_fraction) * 100),
    windowDurationMins: input.windowDurationMins,
    ...(resetsAt ? { resetsAt } : {}),
    ...(input.readAt ? { readAt: input.readAt } : {}),
  };
}

function buildAccountWindows(
  account: PoolAccount,
  driver: ProviderDriverKind,
  readAt: string | undefined,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows: ServerProviderUsageWindow[] = [];
  if (driver === "claudeAgent") {
    if (account.windows?.five_hour) {
      windows.push(
        toUsageWindow({
          id: "five_hour",
          kind: "session",
          label: "Session",
          window: account.windows.five_hour,
          windowDurationMins: SESSION_MINS,
          readAt,
        }),
      );
    }
    if (account.windows?.seven_day) {
      windows.push(
        toUsageWindow({
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          window: account.windows.seven_day,
          windowDurationMins: WEEK_MINS,
          readAt,
        }),
      );
    }
    for (const [family, scoped] of Object.entries(account.families ?? {})) {
      const slug = family.trim().toLowerCase();
      if (!slug || !scoped.seven_day) continue;
      windows.push(
        toUsageWindow({
          id: `seven_day_${slug}`,
          kind: "weekly",
          label: formatFamilyLabel(slug),
          window: scoped.seven_day,
          windowDurationMins: WEEK_MINS,
          readAt,
        }),
      );
    }
  } else if (driver === "codex") {
    if (account.windows?.five_hour) {
      windows.push(
        toUsageWindow({
          id: "primary",
          kind: "session",
          label: "Session",
          window: account.windows.five_hour,
          windowDurationMins: SESSION_MINS,
          readAt,
        }),
      );
    }
    if (account.windows?.seven_day) {
      windows.push(
        toUsageWindow({
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          window: account.windows.seven_day,
          windowDurationMins: WEEK_MINS,
          readAt,
        }),
      );
    }
  } else if (driver === "antigravity") {
    const families = Object.entries(account.families ?? {});
    const entries: ReadonlyArray<readonly [string, PoolWindows]> =
      families.length > 0
        ? families
        : account.windows && (account.windows.five_hour || account.windows.seven_day)
          ? [["agy", account.windows]]
          : [];
    for (const [rawFamily, scoped] of entries) {
      const family = rawFamily.trim().toLowerCase();
      if (!family) continue;
      const familyLabel = formatFamilyLabel(family);
      if (scoped.five_hour) {
        windows.push(
          toUsageWindow({
            id: `${family}-5h`,
            kind: "session",
            label: `${familyLabel} · 5-hour`,
            window: scoped.five_hour,
            windowDurationMins: SESSION_MINS,
            readAt,
          }),
        );
      }
      if (scoped.seven_day) {
        windows.push(
          toUsageWindow({
            id: `${family}-weekly`,
            kind: "weekly",
            label: `${familyLabel} · Weekly`,
            window: scoped.seven_day,
            windowDurationMins: WEEK_MINS,
            readAt,
          }),
        );
      }
    }
  }

  if (windows.length === 0 && account.health === "rate_limited") {
    const resetsAt = isoFromEpochSeconds(account.limited_until);
    windows.push({
      id: driver === "codex" ? "primary" : "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 100,
      windowDurationMins: SESSION_MINS,
      ...(resetsAt ? { resetsAt } : {}),
      ...(readAt ? { readAt } : {}),
    });
  }

  return sortUsageWindows(driver, windows);
}

function toResetCredits(
  raw: PoolResetCredits | null | undefined,
): ServerProviderResetCredits | undefined {
  if (!raw || !Number.isFinite(raw.available_count) || raw.available_count < 0) return undefined;
  const availableCount = Math.floor(raw.available_count);
  const nextExpiresAt = isoFromEpochSeconds(raw.next_expires_at);
  const nextCreditId = raw.next_credit_id?.trim() || undefined;
  const options = (raw.options ?? [])
    .filter(
      (opt) =>
        opt.credit_id.trim().length > 0 &&
        opt.label.trim().length > 0 &&
        Number.isFinite(opt.available_count) &&
        opt.available_count >= 0,
    )
    .map((opt) => {
      const expiresAt = isoFromEpochSeconds(opt.expires_at);
      return {
        creditId: opt.credit_id.trim(),
        label: opt.label.trim(),
        description: opt.description?.trim() || opt.label.trim(),
        availableCount: Math.floor(opt.available_count),
        ...(expiresAt ? { expiresAt } : {}),
      };
    });
  return {
    availableCount,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(nextCreditId ? { nextCreditId } : {}),
    ...(options.length > 0 ? { options } : {}),
  };
}

function mapProviderDriver(provider: string): ProviderDriverKind | undefined {
  switch (provider) {
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "codex":
      return ProviderDriverKind.make("codex");
    case "agy":
      return ProviderDriverKind.make("antigravity");
    default:
      return undefined;
  }
}

function mapHistoryProvider(provider: string): QuotaForecastProvider | undefined {
  if (provider === "claude" || provider === "codex" || provider === "agy") {
    return provider;
  }
  return undefined;
}

function toForecastWindows(raw: PoolWindows | null | undefined): QuotaForecastWindows {
  if (!raw) return {};
  const fiveHour = raw.five_hour
    ? {
        usedFraction: clampFraction(raw.five_hour.used_fraction),
        ...(isoFromEpochSeconds(raw.five_hour.reset_at)
          ? { resetsAt: isoFromEpochSeconds(raw.five_hour.reset_at)! }
          : {}),
      }
    : undefined;
  const sevenDay = raw.seven_day
    ? {
        usedFraction: clampFraction(raw.seven_day.used_fraction),
        ...(isoFromEpochSeconds(raw.seven_day.reset_at)
          ? { resetsAt: isoFromEpochSeconds(raw.seven_day.reset_at)! }
          : {}),
      }
    : undefined;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
  };
}

function describeConsumeError(status: number, code: string | undefined): string {
  switch (code) {
    case "forbidden":
      return "This quota pool key does not have permission to redeem reset credits.";
    case "unauthorized":
      return "The quota pool rejected the configured bearer key.";
    case "unknown_account":
      return "That account is no longer listed on the quota pool.";
    case "unsupported_provider":
      return "Reset credits are not supported for this provider.";
    case "claude_reset_credits_disabled":
      return "Claude reset-credit redemption is disabled on this quota pool.";
    case "cooldown":
      return "This account is in a reset cooldown. Try again later.";
    case "busy":
      return "Another reset-credit redemption is already in progress for this account.";
    case "rate_limited":
      return "The provider rate-limited this reset-credit request.";
    case "needs_login":
      return "This account needs to sign in again before redeeming credits.";
    case "unconfirmed":
      return "Could not confirm whether the reset credit was applied.";
    case "missing_credit_id":
    case "invalid_credit_id":
      return "The selected reset credit is no longer valid. Refresh and try again.";
    default:
      return `The quota pool refused the reset-credit request (HTTP ${status}).`;
  }
}

const CONSUME_OUTCOMES: Readonly<
  Record<typeof PoolConsumeSuccessSchema.Type.outcome, ProviderConsumeResetCreditOutcome>
> = {
  reset: "reset",
  nothing_to_reset: "nothingToReset",
  no_credit: "noCredit",
  already_redeemed: "alreadyRedeemed",
};

export const makeQuotaPoolApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;

  const resolveEndpoint = (target: QuotaPoolSourceTarget, path: string) => {
    const base = normalizeQuotaPoolBaseUrl(target.url);
    if (!base) {
      return Effect.fail(new UsageLimitSourceError({ detail: "The quota pool URL is not valid." }));
    }
    return Effect.succeed(new URL(path, base).toString());
  };

  const readAccounts = Effect.fn("QuotaPoolApi.readAccounts")(function* (
    target: QuotaPoolSourceTarget,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const url = yield* resolveEndpoint(target, "v1/usage");
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${target.bearerKey}`),
    );
    const bodyText = yield* client.execute(request).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) =>
        readBoundedText(response, MAX_USAGE_BYTES, "Quota pool usage response"),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("15 seconds"),
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: describePoolFailure(error) }),
      ),
    );
    const payload = yield* decodeUsageJson(bodyText).pipe(
      Effect.tapError((cause) => Effect.logDebug("quota pool usage decode failed", { cause })),
      Effect.mapError(
        () =>
          new UsageLimitSourceError({
            detail: "The quota pool returned an unexpected usage response.",
          }),
      ),
    );
    const fallbackCheckedAt = DateTime.formatIso(yield* DateTime.now);
    const checkedAt = isoFromEpochSeconds(payload.now) ?? fallbackCheckedAt;
    const accounts: UsageLimitSourceAccount[] = [];
    const unread = new Set<string>();

    for (const raw of payload.accounts) {
      if (raw.disabled) continue;
      const driver = mapProviderDriver(raw.provider);
      if (!driver) {
        const trimmedProvider = raw.provider.trim();
        if (trimmedProvider) unread.add(trimmedProvider);
        continue;
      }
      const id = raw.id.trim();
      if (!id) continue;
      const readAt = isoFromEpochSeconds(raw.read_at);
      const label = raw.display_label?.trim() || undefined;
      const email = raw.email?.trim() || undefined;
      const workspaceId = raw.org?.trim() || undefined;
      const plan = formatPoolPlan(raw.provider, raw.plan);
      const windows = buildAccountWindows(raw, driver, readAt);
      const resetCredits = toResetCredits(raw.reset_credits);
      const failed =
        raw.health === "error" ||
        raw.health === "needs_login" ||
        (raw.health === "unknown" && windows.length === 0);

      const baseLimits = makeUsageLimits({ checkedAt, windows });
      const usageLimits = failed
        ? makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message:
              raw.error_detail?.trim() ||
              (raw.health === "needs_login"
                ? "Account requires sign-in on the quota pool."
                : "The quota pool could not read this account's usage."),
          })
        : {
            ...baseLimits,
            windows: sortUsageWindows(driver, baseLimits.windows),
            ...(resetCredits ? { resetCredits } : {}),
          };

      accounts.push({
        id,
        driver,
        ...(label ? { label } : {}),
        ...(email ? { email } : {}),
        ...(plan ? { plan } : {}),
        quotaWeights: {
          ...(raw.weight_5h ? { fiveHour: raw.weight_5h } : {}),
          ...(raw.weight_7d ? { sevenDay: raw.weight_7d } : {}),
        },
        ...(workspaceId ? { workspaceId } : {}),
        usageLimits,
      });
    }

    return {
      accounts,
      unreadProviders: [...unread].toSorted(),
    };
  });

  const consumeResetCredit = Effect.fn("QuotaPoolApi.consumeResetCredit")(function* (
    target: QuotaPoolSourceTarget,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const trimmedAccount = accountId.trim();
    if (!trimmedAccount || trimmedAccount.includes("/") || trimmedAccount.includes("..")) {
      return yield* new UsageLimitSourceError({ detail: "Invalid quota pool account identifier." });
    }
    const url = yield* resolveEndpoint(
      target,
      `v1/accounts/${encodeURIComponent(trimmedAccount)}/reset-credits/consume`,
    );
    const trimmedCredit = creditId.trim();
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${target.bearerKey}`),
      HttpClientRequest.bodyJsonUnsafe(trimmedCredit ? { credit_id: trimmedCredit } : {}),
    );
    const { status, text } = yield* client.execute(request).pipe(
      Effect.flatMap((response) =>
        readBoundedText(response, MAX_USAGE_BYTES, "Quota pool consume response").pipe(
          Effect.map((text) => ({ status: response.status, text })),
        ),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("30 seconds"),
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: describePoolFailure(error, "30 seconds") }),
      ),
    );

    if (status < 200 || status >= 300) {
      const parsedError = Option.getOrUndefined(decodeErrorJson(text));
      return yield* new UsageLimitSourceError({
        detail: describeConsumeError(status, parsedError?.error),
      });
    }

    const parsed = yield* decodeConsumeJson(text).pipe(
      Effect.tapError((cause) => Effect.logDebug("quota pool consume decode failed", { cause })),
      Effect.mapError(
        () =>
          new UsageLimitSourceError({
            detail: "The quota pool returned an unexpected reset-credit response.",
          }),
      ),
    );
    const outcome = CONSUME_OUTCOMES[parsed.outcome];
    if (outcome === "reset" && parsed.refreshed === false) {
      return {
        outcome,
        warning:
          "Credit redeemed, but the quota pool could not refresh this account yet. Readings will update on the next poll.",
      };
    }
    return { outcome };
  });

  const readHistory = Effect.fn("QuotaPoolApi.readHistory")(function* (
    target: QuotaPoolSourceTarget,
    query: GetQuotaForecastHistoryInput,
  ): Effect.fn.Return<
    {
      readonly now: number;
      readonly intervalSeconds: number | undefined;
      readonly retentionDays: number | undefined;
      readonly truncated: boolean;
      readonly points: ReadonlyArray<QuotaForecastHistoryPoint>;
    },
    UsageLimitSourceError
  > {
    const base = normalizeQuotaPoolBaseUrl(target.url);
    if (!base) {
      return yield* new UsageLimitSourceError({ detail: "The quota pool URL is not valid." });
    }
    const url = new URL("v1/usage/history", base);
    if (query.since !== undefined && Number.isFinite(query.since)) {
      url.searchParams.set("since", String(query.since));
    }
    if (query.until !== undefined && Number.isFinite(query.until)) {
      url.searchParams.set("until", String(query.until));
    }
    if (query.provider !== undefined) {
      url.searchParams.set("provider", query.provider);
    }
    if (
      query.stepSeconds !== undefined &&
      Number.isFinite(query.stepSeconds) &&
      query.stepSeconds >= 0
    ) {
      url.searchParams.set("step_s", String(query.stepSeconds));
    }
    if (query.limit !== undefined && Number.isFinite(query.limit) && query.limit >= 1) {
      url.searchParams.set("limit", String(Math.min(10_000, Math.floor(query.limit))));
    }

    const request = HttpClientRequest.get(url.toString()).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${target.bearerKey}`),
    );
    const bodyText = yield* client.execute(request).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) =>
        readBoundedText(response, MAX_HISTORY_BYTES, "Quota pool history response"),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("15 seconds"),
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: describePoolFailure(error) }),
      ),
    );
    const payload = yield* decodeHistoryJson(bodyText).pipe(
      Effect.tapError((cause) => Effect.logDebug("quota pool history decode failed", { cause })),
      Effect.mapError(
        () =>
          new UsageLimitSourceError({
            detail: "The quota pool returned an unexpected history response.",
          }),
      ),
    );

    const points: QuotaForecastHistoryPoint[] = [];
    for (const rawPoint of payload.points) {
      if (!Number.isFinite(rawPoint.ts)) continue;
      const accounts: QuotaForecastHistoryAccount[] = [];
      for (const rawAcct of rawPoint.accounts) {
        const provider = mapHistoryProvider(rawAcct.provider);
        const id = rawAcct.id.trim();
        if (!provider || !id) continue;
        const families: Record<string, QuotaForecastWindows> = {};
        for (const [family, scoped] of Object.entries(rawAcct.families ?? {})) {
          const key = family.trim().toLowerCase();
          if (!key) continue;
          const converted = toForecastWindows(scoped);
          if (converted.fiveHour || converted.sevenDay) {
            families[key] = converted;
          }
        }
        accounts.push({
          id,
          provider,
          health: rawAcct.health,
          disabled: rawAcct.disabled === true,
          windows: toForecastWindows(rawAcct.windows),
          families,
        });
      }
      if (accounts.length > 0) {
        points.push({ ts: rawPoint.ts, accounts });
      }
    }

    return {
      now: payload.now,
      intervalSeconds: payload.interval_s,
      retentionDays: payload.retention_days,
      truncated: payload.truncated === true,
      points,
    };
  });

  return { readAccounts, consumeResetCredit, readHistory };
});

export interface UsageLimitHubApi {
  readonly readAccounts: (hub: {
    readonly url: string;
    readonly managementKey: string;
  }) => Effect.Effect<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  >;
  readonly consume: (
    hub: { readonly url: string; readonly managementKey: string },
    accountId: string,
    creditId: string,
  ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
}

/** Wraps the upstream CLIProxyAPI client so quota pool sources route through one fork boundary. */
export const withQuotaPoolUsageSource = Effect.fn("QuotaPoolApi.withUsageSource")(function* (
  cliproxy: UsageLimitHubApi,
) {
  const poolApi = yield* makeQuotaPoolApi;
  return {
    endpoint(config: Pick<UsageLimitSourceConfig, "kind" | "url">) {
      return config.kind === "pool" ? (quotaPoolEndpoint(config.url) ?? {}) : {};
    },
    supportsConsume(kind: UsageLimitSourceConfig["kind"]): boolean {
      return kind === "cliproxy" || kind === "pool";
    },
    readAccounts(config: Pick<UsageLimitSourceConfig, "kind" | "url">, managementKey: string) {
      return config.kind === "pool"
        ? poolApi.readAccounts({ url: config.url, bearerKey: managementKey })
        : cliproxy.readAccounts({ url: config.url, managementKey });
    },
    consume(
      config: Pick<UsageLimitSourceConfig, "kind" | "url">,
      managementKey: string,
      accountId: string,
      creditId: string,
    ) {
      return config.kind === "pool"
        ? poolApi.consumeResetCredit(
            { url: config.url, bearerKey: managementKey },
            accountId,
            creditId,
          )
        : cliproxy.consume({ url: config.url, managementKey }, accountId, creditId);
    },
  };
});
