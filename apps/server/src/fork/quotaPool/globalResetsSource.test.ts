import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import {
  makeGlobalResetsSource,
  parseTrackerStatus,
  pickPreferredPredictions,
} from "./globalResetsSource.ts";

const NOW_MS = Date.parse("2026-12-29T01:30:00.000Z");

describe("globalResetsSource", () => {
  it("parses scheduled resets while ignoring watches, expired entries, and non-https URLs", () => {
    const scheduled = parseTrackerStatus(
      JSON.stringify({
        data: {
          scheduled_reset: {
            scheduled_for: "2026-12-30T08:00:00.000Z",
            reset_type: "regular",
            announced_at: "2026-12-29T00:58:05.000Z",
            text: "We will reset again tomorrow",
            source: { url: "https://x.com/thsottiaux/status/2137714741552595054" },
          },
        },
      }),
      {
        provider: "codex",
        trackerName: "codex-resets.com",
        trackerUrl: "https://codex-resets.com/",
      },
      NOW_MS,
    );
    expect(scheduled).toEqual({
      provider: "codex",
      kind: "scheduled",
      predictedAt: "2026-12-30T08:00:00.000Z",
      resetType: "regular",
      summary: "We will reset again tomorrow",
      sourceUrl: "https://x.com/thsottiaux/status/2137714741552595054",
      trackerName: "codex-resets.com",
      trackerUrl: "https://codex-resets.com/",
      announcedAt: "2026-12-29T00:58:05.000Z",
    });

    const fallbackSource = parseTrackerStatus(
      JSON.stringify({
        data: {
          scheduled_reset: {
            scheduled_for: "2026-12-30T20:00:00.000Z",
            source: { url: "http://insecure.example/status" },
            tweet_url: "https://x.com/claude/status/42",
          },
        },
      }),
      {
        provider: "claude",
        trackerName: "Claude Code Resets",
        trackerUrl: "https://claude-reset.com/",
      },
      NOW_MS,
    );
    expect(fallbackSource?.sourceUrl).toBe("https://x.com/claude/status/42");

    const unsafeSource = parseTrackerStatus(
      JSON.stringify({
        data: {
          scheduled_reset: {
            scheduled_for: "2026-12-30T20:00:00.000Z",
            tweet_url: "javascript:alert(1)",
          },
        },
      }),
      {
        provider: "claude",
        trackerName: "Claude Code Resets",
        trackerUrl: "https://claude-reset.com/",
      },
      NOW_MS,
    );
    expect(unsafeSource?.sourceUrl).toBeUndefined();

    const watchOnly = parseTrackerStatus(
      JSON.stringify({
        data: {
          scheduled_reset: null,
          active_watch: {
            expires_at: "2026-12-30T20:00:00.000Z",
            reset_type: "full",
            observed_at: "2026-12-29T00:58:05.000Z",
            text: "Watch signal",
          },
        },
      }),
      {
        provider: "claude",
        trackerName: "Claude Code Resets",
        trackerUrl: "https://claude-reset.com/",
      },
      NOW_MS,
    );
    expect(watchOnly).toBeNull();

    const expired = parseTrackerStatus(
      JSON.stringify({
        data: {
          scheduled_reset: {
            scheduled_for: "2026-12-28T08:00:00.000Z",
          },
        },
      }),
      {
        provider: "codex",
        trackerName: "codex-resets.com",
        trackerUrl: "https://codex-resets.com/",
      },
      NOW_MS,
    );
    expect(expired).toBeNull();
  });

  it("prefers sourced and earlier predictions for the same provider", () => {
    const picked = pickPreferredPredictions([
      {
        provider: "codex",
        kind: "scheduled",
        predictedAt: "2026-12-30T20:00:00.000Z",
        trackerName: "GPT Resets",
        trackerUrl: "https://gpt-resets.com/",
      },
      {
        provider: "codex",
        kind: "scheduled",
        predictedAt: "2026-12-30T08:00:00.000Z",
        sourceUrl: "https://x.com/thsottiaux/status/2137714741552595054",
        trackerName: "codex-resets.com",
        trackerUrl: "https://codex-resets.com/",
      },
    ]);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.kind).toBe("scheduled");
    expect(picked[0]?.trackerName).toBe("codex-resets.com");
  });

  it.effect("fetches trackers anonymously with caching and silent fallback on failure", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const calls: Array<{ url: string; auth: string | undefined }> = [];
      const mockClient = HttpClient.make((request) => {
        calls.push({ url: request.url, auth: request.headers.authorization });
        if (request.url.includes("codex-resets.com")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    scheduled_reset: {
                      scheduled_for: "2026-12-30T08:00:00.000Z",
                      reset_type: "regular",
                      text: "Reset tomorrow",
                      source: { url: "https://x.com/thsottiaux/status/1" },
                    },
                  },
                }),
                { status: 200 },
              ),
            ),
          );
        }
        if (request.url.includes("gpt-resets.com")) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error("network down"),
              }),
            }),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data: { scheduled_reset: null, active_watch: null } }), {
              status: 200,
            }),
          ),
        );
      });

      const source = yield* makeGlobalResetsSource.pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      const [first, concurrent] = yield* Effect.all(
        [source.getGlobalResets({}), source.getGlobalResets({})],
        { concurrency: "unbounded" },
      );
      expect(first.predictions).toHaveLength(1);
      expect(concurrent.predictions).toHaveLength(1);
      expect(first.predictions[0]?.provider).toBe("codex");
      expect(calls).toHaveLength(3);
      expect(calls.every((call) => call.auth === undefined)).toBe(true);

      const second = yield* source.getGlobalResets({});
      expect(second.predictions).toHaveLength(1);
      expect(calls).toHaveLength(3);
    }),
  );

  it.effect("drops elapsed cached predictions and preserves future ones when refresh fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      let failAll = false;
      const mockClient = HttpClient.make((request) => {
        if (failAll) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error("outage"),
              }),
            }),
          );
        }
        if (request.url.includes("codex-resets.com")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    scheduled_reset: {
                      scheduled_for: "2026-12-29T01:32:00.000Z",
                    },
                  },
                }),
                { status: 200 },
              ),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data: { scheduled_reset: null } }), { status: 200 }),
          ),
        );
      });

      const source = yield* makeGlobalResetsSource.pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      const initial = yield* source.getGlobalResets({});
      expect(initial.predictions).toHaveLength(1);

      failAll = true;
      yield* TestClock.adjust("30 seconds");
      const forcedDuringOutage = yield* source.getGlobalResets({ force: true });
      expect(forcedDuringOutage.predictions).toHaveLength(1);
      expect(forcedDuringOutage.now).toBe((NOW_MS + 30_000) / 1000);

      yield* TestClock.adjust("2 minutes");
      const afterResetPassed = yield* source.getGlobalResets({});
      expect(afterResetPassed.predictions).toHaveLength(0);
      expect(afterResetPassed.now).toBe((NOW_MS + 150_000) / 1000);
    }),
  );

  it.effect("drops cached predictions past the 24-hour stale limit during an outage", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      let failAll = false;
      const mockClient = HttpClient.make((request) => {
        if (failAll) {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error("outage"),
              }),
            }),
          );
        }
        if (request.url.includes("codex-resets.com")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    scheduled_reset: {
                      scheduled_for: "2026-12-31T08:00:00.000Z",
                    },
                  },
                }),
                { status: 200 },
              ),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ data: { scheduled_reset: null } }), { status: 200 }),
          ),
        );
      });

      const source = yield* makeGlobalResetsSource.pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      expect((yield* source.getGlobalResets({})).predictions).toHaveLength(1);

      failAll = true;
      yield* TestClock.adjust("24 hours");
      expect((yield* source.getGlobalResets({})).predictions).toHaveLength(0);
    }),
  );

  it.effect(
    "serves stale predictions while revalidating and warms only within the active window",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const gate = yield* Deferred.make<void>();
        let round = 0;
        let calls = 0;
        const mockClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            calls += 1;
            if (round === 1) yield* Deferred.await(gate);
            if (request.url.includes("codex-resets.com")) {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    data: {
                      scheduled_reset: {
                        scheduled_for: "2026-12-30T08:00:00.000Z",
                        text:
                          round === 0
                            ? "Initial reset"
                            : round === 1
                              ? "Updated reset"
                              : "Warmed reset",
                      },
                    },
                  }),
                  { status: 200 },
                ),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ data: { scheduled_reset: null } }), { status: 200 }),
            );
          }),
        );

        const source = yield* makeGlobalResetsSource.pipe(
          Effect.provideService(HttpClient.HttpClient, mockClient),
        );
        yield* source.warmIfActive;
        expect(calls).toBe(0);

        const first = yield* source.getGlobalResets({});
        expect(first.predictions[0]?.summary).toBe("Initial reset");
        expect(calls).toBe(3);

        round = 1;
        yield* TestClock.adjust("6 minutes");
        const stale = yield* source.getGlobalResets({});
        expect(stale.predictions[0]?.summary).toBe("Initial reset");

        yield* Deferred.succeed(gate, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const updated = yield* source.getGlobalResets({});
        expect(updated.predictions[0]?.summary).toBe("Updated reset");
        expect(calls).toBe(6);

        round = 2;
        yield* TestClock.adjust("6 minutes");
        yield* source.warmIfActive;
        expect(calls).toBe(9);
        expect((yield* source.getGlobalResets({})).predictions[0]?.summary).toBe("Warmed reset");

        yield* TestClock.adjust("12 minutes");
        yield* source.warmIfActive;
        expect(calls).toBe(9);

        const forceGate = yield* Deferred.make<void>();
        round = 2;
        yield* TestClock.adjust("30 seconds");
        const forcedClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            calls += 1;
            yield* Deferred.await(forceGate);
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ data: { scheduled_reset: null } }), { status: 200 }),
            );
          }),
        );
        const forceSource = yield* makeGlobalResetsSource.pipe(
          Effect.provideService(HttpClient.HttpClient, forcedClient),
        );
        const callsBeforeForce = calls;
        const pending = yield* Effect.all(
          [
            forceSource.getGlobalResets({ force: true }),
            forceSource.getGlobalResets({ force: true }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(forceGate, undefined);
        yield* Fiber.join(pending);
        expect(calls - callsBeforeForce).toBe(3);
      }).pipe(Effect.scoped),
  );
});
