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

const MAX_RESPONSE_BYTES = 256 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const FORCE_COOLDOWN_MS = 15_000;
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

const ActiveWatchPayload = Schema.Struct({
  expires_at: NullableString,
  reset_type: NullableString,
  observed_at: NullableString,
  text: NullableString,
  tweet_url: NullableString,
  source: SourceObject,
});

const TrackerStatusPayload = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        scheduled_reset: Schema.optional(Schema.NullOr(ScheduledResetPayload)),
        active_watch: Schema.optional(Schema.NullOr(ActiveWatchPayload)),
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
  if (scheduled) {
    const predictedAt = parseFutureIso(scheduled.scheduled_for, nowMs);
    if (predictedAt) {
      const sourceUrl = sanitizeHttpsUrl(scheduled.source?.url ?? scheduled.tweet_url);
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
  }

  const watch = data.active_watch;
  if (watch) {
    const predictedAt = parseFutureIso(watch.expires_at, nowMs);
    if (predictedAt) {
      const sourceUrl = sanitizeHttpsUrl(watch.tweet_url ?? watch.source?.url);
      const resetType = sanitizeResetType(watch.reset_type);
      const summary = sanitizeSummary(watch.text);
      const announcedAt = parseOptionalIso(watch.observed_at);
      return {
        provider: tracker.provider,
        kind: "watch",
        predictedAt,
        ...(resetType ? { resetType } : {}),
        ...(summary ? { summary } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        trackerName: tracker.trackerName,
        trackerUrl: tracker.trackerUrl,
        ...(announcedAt ? { announcedAt } : {}),
      };
    }
  }

  return null;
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
    const candidateRank = candidate.kind === "scheduled" ? 2 : 1;
    const currentRank = current.kind === "scheduled" ? 2 : 1;
    if (candidateRank > currentRank) {
      byProvider.set(candidate.provider, candidate);
      continue;
    }
    if (candidateRank === currentRank) {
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
  }
  return ["claude", "codex"]
    .map((provider) => byProvider.get(provider as QuotaGlobalResetProvider))
    .filter((entry): entry is QuotaGlobalResetPrediction => entry !== undefined);
}

interface CachedGlobalResets {
  readonly fetchedAtMs: number;
  readonly result: GetQuotaGlobalResetsResult;
}

export const makeGlobalResetsSource = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const cacheRef = yield* Ref.make<CachedGlobalResets | null>(null);

  const fetchTracker = Effect.fn("GlobalResetsSource.fetchTracker")(function* (
    tracker: ResetTrackerEndpoint,
    nowMs: number,
  ) {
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
            Effect.map((text) => parseTrackerStatus(text, tracker, nowMs)),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
        }),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      );
  });

  const getGlobalResets = Effect.fn("GlobalResetsSource.getGlobalResets")(function* (
    input: GetQuotaGlobalResetsInput = {},
  ): Effect.fn.Return<GetQuotaGlobalResetsResult> {
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cacheRef);
    const maxAge = input.force ? FORCE_COOLDOWN_MS : CACHE_TTL_MS;
    if (cached !== null && nowMs - cached.fetchedAtMs < maxAge) {
      return cached.result;
    }

    const raw = yield* Effect.forEach(RESET_TRACKERS, (tracker) => fetchTracker(tracker, nowMs), {
      concurrency: "unbounded",
    });
    const predictions = pickPreferredPredictions(
      raw.filter((entry): entry is QuotaGlobalResetPrediction => entry !== null),
    );
    const result: GetQuotaGlobalResetsResult = {
      now: nowMs / 1000,
      predictions,
    };
    yield* Ref.set(cacheRef, { fetchedAtMs: nowMs, result });
    return result;
  });

  return { getGlobalResets };
});
