import type {
  GetQuotaGlobalResetsInput,
  GetQuotaGlobalResetsResult,
  QuotaGlobalResetPrediction,
  QuotaGlobalResetProvider,
} from "@t3tools/contracts/fork/quotaForecast";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { makeSwrCache } from "./swrCache.ts";

const CACHE_KEY = "global-resets";
const MAX_RESPONSE_BYTES = 256 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const STALE_MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_COOLDOWN_MS = 60_000;
const FORCE_COOLDOWN_MS = 15_000;
const ACTIVE_WARM_WINDOW_MS = 12 * 60_000;
const MAX_SUMMARY_CHARS = 160;

interface ResetTrackerEndpoint {
  readonly provider: QuotaGlobalResetProvider;
  readonly url: string;
  readonly trackerName: string;
  readonly trackerUrl: string;
}

const RESET_TRACKERS: ReadonlyArray<ResetTrackerEndpoint> = [
  {
    provider: "codex",
    url: "https://codex-resets.com/api/v1/status",
    trackerName: "codex-resets.com",
    trackerUrl: "https://codex-resets.com/",
  },
  {
    provider: "codex",
    url: "https://gpt-resets.com/api/v1/status",
    trackerName: "GPT Resets",
    trackerUrl: "https://gpt-resets.com/",
  },
  {
    provider: "claude",
    url: "https://claude-reset.com/api/v1/status",
    trackerName: "Claude Code Resets",
    trackerUrl: "https://claude-reset.com/",
  },
];

const NullableString = Schema.optional(Schema.NullOr(Schema.String));

const SourceObject = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      url: NullableString,
    }),
  ),
);

const ScheduledResetPayload = Schema.Struct({
  scheduled_for: NullableString,
  reset_type: NullableString,
  announced_at: NullableString,
  text: NullableString,
  tweet_url: NullableString,
  source: SourceObject,
});

const TrackerStatusPayload = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        scheduled_reset: Schema.optional(Schema.NullOr(ScheduledResetPayload)),
      }),
    ),
  ),
});

const decodeTrackerStatus = Schema.decodeUnknownOption(Schema.fromJsonString(TrackerStatusPayload));

class TrackerResponseLimitError extends Schema.TaggedError<TrackerResponseLimitError>()(
  "TrackerResponseLimitError",
  {},
) {}

function parseFutureIso(value: string | null | undefined, nowMs: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= nowMs) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(parsed));
}

function parseOptionalIso(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? DateTime.formatIso(DateTime.makeUnsafe(parsed)) : undefined;
}

function sanitizeHttpsUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = URL.parse(value.trim());
  if (!parsed || parsed.protocol !== "https:") return undefined;
  return parsed.toString();
}

function sanitizeSummary(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  return compact.length <= MAX_SUMMARY_CHARS
    ? compact
    : `${compact.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function sanitizeResetType(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.trim().toLowerCase();
  return compact || undefined;
}

export function parseTrackerStatus(
  rawText: string,
  tracker: Pick<ResetTrackerEndpoint, "provider" | "trackerName" | "trackerUrl">,
  nowMs: number,
): QuotaGlobalResetPrediction | null {
  const decoded = decodeTrackerStatus(rawText);
  if (Option.isNone(decoded)) return null;
  const data = decoded.value.data;
  if (!data) return null;

  const scheduled = data.scheduled_reset;
  if (!scheduled) return null;
  const predictedAt = parseFutureIso(scheduled.scheduled_for, nowMs);
  if (!predictedAt) return null;

  const sourceUrl =
    sanitizeHttpsUrl(scheduled.source?.url) ?? sanitizeHttpsUrl(scheduled.tweet_url);
  const resetType = sanitizeResetType(scheduled.reset_type);
  const summary = sanitizeSummary(scheduled.text);
  const announcedAt = parseOptionalIso(scheduled.announced_at);
  return {
    provider: tracker.provider,
    kind: "scheduled",
    predictedAt,
    ...(resetType ? { resetType } : {}),
    ...(summary ? { summary } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    trackerName: tracker.trackerName,
    trackerUrl: tracker.trackerUrl,
    ...(announcedAt ? { announcedAt } : {}),
  };
}

export function pickPreferredPredictions(
  candidates: ReadonlyArray<QuotaGlobalResetPrediction>,
): ReadonlyArray<QuotaGlobalResetPrediction> {
  const byProvider = new Map<QuotaGlobalResetProvider, QuotaGlobalResetPrediction>();
  for (const candidate of candidates) {
    const current = byProvider.get(candidate.provider);
    if (!current) {
      byProvider.set(candidate.provider, candidate);
      continue;
    }
    const candidateHasSource = candidate.sourceUrl !== undefined;
    const currentHasSource = current.sourceUrl !== undefined;
    if (
      (candidateHasSource && !currentHasSource) ||
      (candidateHasSource === currentHasSource &&
        Date.parse(candidate.predictedAt) < Date.parse(current.predictedAt))
    ) {
      byProvider.set(candidate.provider, candidate);
    }
  }
  return ["claude", "codex"]
    .map((provider) => byProvider.get(provider as QuotaGlobalResetProvider))
    .filter((entry): entry is QuotaGlobalResetPrediction => entry !== undefined);
}

type TrackerFetchOutcome =
  | {
      readonly ok: true;
      readonly trackerUrl: string;
      readonly prediction: QuotaGlobalResetPrediction | null;
    }
  | { readonly ok: false; readonly trackerUrl: string };

function activePredictionsAt(
  predictions: ReadonlyArray<QuotaGlobalResetPrediction>,
  nowMs: number,
): ReadonlyArray<QuotaGlobalResetPrediction> {
  return predictions.filter((entry) => Date.parse(entry.predictedAt) > nowMs);
}

export const makeGlobalResetsSource = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const cache = yield* makeSwrCache<ReadonlyArray<QuotaGlobalResetPrediction>>({
    ttlMs: CACHE_TTL_MS,
    staleMaxAgeMs: STALE_MAX_AGE_MS,
    retryCooldownMs: RETRY_COOLDOWN_MS,
    forceCooldownMs: FORCE_COOLDOWN_MS,
  });
  const lastRequestedAtRef = yield* Ref.make(Number.NEGATIVE_INFINITY);

  const fetchTracker = Effect.fn("GlobalResetsSource.fetchTracker")(function* (
    tracker: ResetTrackerEndpoint,
    nowMs: number,
  ): Effect.fn.Return<TrackerFetchOutcome> {
    let bytes = 0;
    return yield* HttpClient.filterStatusOk(client)
      .execute(
        HttpClientRequest.get(tracker.url).pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.mapEffect((chunk) => {
              bytes += chunk.byteLength;
              return bytes > MAX_RESPONSE_BYTES
                ? Effect.fail(new TrackerResponseLimitError())
                : Effect.succeed(chunk);
            }),
            Stream.decodeText(),
            Stream.mkString,
            Effect.map((text): TrackerFetchOutcome => ({
              ok: true,
              trackerUrl: tracker.trackerUrl,
              prediction: parseTrackerStatus(text, tracker, nowMs),
            })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
        }),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed((): TrackerFetchOutcome => ({
          ok: false,
          trackerUrl: tracker.trackerUrl,
        })),
      );
  });

  const fetchPredictions = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const outcomes = yield* Effect.forEach(
      RESET_TRACKERS,
      (tracker) => fetchTracker(tracker, nowMs),
      { concurrency: "unbounded" },
    );
    const previousByTracker = new Map(
      activePredictionsAt((yield* cache.peek(CACHE_KEY)) ?? [], nowMs).map((entry) => [
        entry.trackerUrl,
        entry,
      ]),
    );
    const candidates = outcomes
      .map((outcome) =>
        outcome.ok ? outcome.prediction : (previousByTracker.get(outcome.trackerUrl) ?? null),
      )
      .filter((entry): entry is QuotaGlobalResetPrediction => entry !== null);
    return pickPreferredPredictions(candidates);
  });

  const getGlobalResets = Effect.fn("GlobalResetsSource.getGlobalResets")(function* (
    input: GetQuotaGlobalResetsInput = {},
  ): Effect.fn.Return<GetQuotaGlobalResetsResult> {
    yield* Ref.set(lastRequestedAtRef, yield* Clock.currentTimeMillis);
    const predictions = yield* cache.get(CACHE_KEY, fetchPredictions, { force: input.force });
    const nowMs = yield* Clock.currentTimeMillis;
    return {
      now: nowMs / 1000,
      predictions: activePredictionsAt(predictions, nowMs),
    };
  });

  const warmIfActive = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs - (yield* Ref.get(lastRequestedAtRef)) >= ACTIVE_WARM_WINDOW_MS) return;
    yield* cache.warm(CACHE_KEY, fetchPredictions);
  });

  return { getGlobalResets, warmIfActive };
});
