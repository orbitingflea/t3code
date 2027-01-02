import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthSessionId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import { makeQuotaPoolApi, quotaPoolEndpoint } from "./quotaPoolApi.ts";
import * as QuotaForecastService from "./QuotaForecastService.ts";

const NOW_S = 1_765_728_000;

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-quota-pool-" }).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const SAMPLE_USAGE_PAYLOAD = {
  now: NOW_S,
  accounts: [
    {
      id: "claude-alpha",
      provider: "claude",
      display_label: "Claude Alpha",
      disabled: false,
      health: "healthy",
      read_at: NOW_S - 60,
      email: "alpha@example.test",
      org: "org_alpha",
      plan: "max_20x",
      models: ["claude-sonnet-4-6", " "],
      weight_5h: null,
      weight_7d: 2.9,
      reset_credits: {
        available_count: 2,
        next_expires_at: NOW_S + 86_400,
        next_credit_id: "grant-5h",
        options: [
          {
            credit_id: "grant-5h",
            kind: "session",
            label: "5-hour reset",
            description: "Refills your 5-hour limit.",
            available_count: 1,
            expires_at: NOW_S + 86_400,
          },
          {
            credit_id: "grant-weekly",
            kind: "weekly",
            label: "Weekly reset",
            description: "Refills your weekly limit.",
            available_count: 1,
            expires_at: NOW_S + 172_800,
          },
        ],
      },
      windows: {
        five_hour: { used_fraction: 0.42, reset_at: NOW_S + 7_200 },
        seven_day: { used_fraction: 0.18, reset_at: NOW_S + 432_000 },
      },
      families: {},
    },
    {
      id: "codex-beta",
      provider: "codex",
      display_label: "Codex Beta",
      disabled: false,
      health: "healthy",
      read_at: NOW_S - 30,
      email: "beta@example.test",
      plan: "pro",
      models: [],
      weight_5h: -1,
      weight_7d: 0,
      reset_credits: {
        available_count: 1,
        next_expires_at: NOW_S + 172_800,
        next_credit_id: "cred-codex-1",
        options: [],
      },
      windows: {
        five_hour: { used_fraction: 0.65, reset_at: NOW_S + 3_600 },
        seven_day: { used_fraction: 0.5, reset_at: NOW_S + 259_200 },
      },
      families: {},
    },
    {
      id: "agy-gamma",
      provider: "agy",
      display_label: "AGY Gamma",
      disabled: false,
      health: "healthy",
      read_at: NOW_S - 45,
      email: "gamma@example.test",
      plan: "AI Ultra",
      reset_credits: null,
      windows: { five_hour: null, seven_day: null },
      families: {
        "3p": {
          five_hour: { used_fraction: 0.2, reset_at: NOW_S + 9_000 },
          seven_day: { used_fraction: 0.1, reset_at: NOW_S + 300_000 },
        },
        gemini: {
          five_hour: { used_fraction: 0.55, reset_at: NOW_S + 5_400 },
          seven_day: { used_fraction: 0.35, reset_at: NOW_S + 400_000 },
        },
      },
    },
    {
      id: "disabled-acct",
      provider: "claude",
      disabled: true,
      health: "healthy",
      windows: { five_hour: { used_fraction: 0.1, reset_at: NOW_S + 3_600 }, seven_day: null },
    },
    {
      id: "broken-acct",
      provider: "codex",
      display_label: "Broken Codex",
      disabled: false,
      health: "needs_login",
      error_detail: "Session expired",
      windows: { five_hour: null, seven_day: null },
    },
    {
      id: "limited-acct",
      provider: "claude",
      display_label: "Limited Claude",
      disabled: false,
      health: "rate_limited",
      limited_until: NOW_S + 1_800,
      windows: { five_hour: null, seven_day: null },
    },
    {
      id: "other-acct",
      provider: "future_provider",
      disabled: false,
      health: "healthy",
      windows: { five_hour: null, seven_day: null },
    },
  ],
};

const SAMPLE_HISTORY_PAYLOAD = {
  now: NOW_S,
  since: NOW_S - 3_600,
  until: NOW_S,
  interval_s: 60,
  retention_days: 14,
  truncated: false,
  points: [
    {
      ts: NOW_S - 1_800,
      accounts: [
        {
          id: "claude-alpha",
          provider: "claude",
          health: "healthy",
          disabled: false,
          windows: {
            five_hour: { used_fraction: 0.3, reset_at: NOW_S + 7_200 },
            seven_day: { used_fraction: 0.15, reset_at: NOW_S + 432_000 },
          },
          families: {},
        },
      ],
    },
    {
      ts: NOW_S - 60,
      accounts: [
        {
          id: "claude-alpha",
          provider: "claude",
          health: "healthy",
          disabled: false,
          windows: {
            five_hour: { used_fraction: 0.42, reset_at: NOW_S + 7_200 },
            seven_day: { used_fraction: 0.18, reset_at: NOW_S + 432_000 },
          },
          families: {},
        },
      ],
    },
  ],
};

const emptySecretResolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

const alwaysAllowBackground = Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
  snapshot: Effect.succeed({
    activeClients: 1,
    hasVisibleClients: true,
    latestActivityAt: null,
  }),
  shouldRunHostWork: Effect.succeed(true),
  shouldRunScopeWork: () => Effect.succeed(true),
  shouldRunOpportunisticWork: Effect.succeed(true),
  reportClientActivity: () => Effect.void,
  onClientConnected: () => Effect.void,
  onClientDisconnected: () => Effect.void,
} as unknown as BackgroundPolicy.BackgroundPolicy["Service"]);

describe("quotaPoolApi", () => {
  it("normalizes pool endpoint URLs", () => {
    expect(quotaPoolEndpoint("http://127.0.0.1:8731/")).toEqual({
      origin: "http://127.0.0.1:8731",
      endpoint: "http://127.0.0.1:8731",
    });
    expect(quotaPoolEndpoint("https://pool.example.test/prefix/v1/usage/")).toEqual({
      origin: "https://pool.example.test",
      endpoint: "https://pool.example.test/prefix",
    });
    expect(quotaPoolEndpoint("http://user:pass@127.0.0.1:8731")).toBeUndefined();
    expect(quotaPoolEndpoint("not-a-url")).toBeUndefined();
  });

  it.effect("decodes /v1/usage for Claude, Codex, and Antigravity accounts", () =>
    Effect.gen(function* () {
      const seenUrls: string[] = [];
      const seenAuth: Array<string | undefined> = [];
      const api = yield* makeQuotaPoolApi.pipe(
        Effect.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              seenUrls.push(request.url);
              seenAuth.push(request.headers.authorization);
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, Response.json(SAMPLE_USAGE_PAYLOAD)),
              );
            }),
          ),
        ),
      );

      const result = yield* api.readAccounts({
        url: "http://127.0.0.1:8731/v1/usage",
        bearerKey: "pool-key-123",
      });

      expect(seenUrls).toEqual(["http://127.0.0.1:8731/v1/usage"]);
      expect(seenAuth).toEqual(["Bearer pool-key-123"]);
      expect(result.unreadProviders).toEqual(["future_provider"]);
      expect(result.accounts.map((a) => a.id)).toEqual([
        "claude-alpha",
        "codex-beta",
        "agy-gamma",
        "broken-acct",
        "limited-acct",
      ]);

      const claude = result.accounts[0]!;
      expect(claude.driver).toBe("claudeAgent");
      expect(claude.plan).toBe("Max 20x");
      expect(claude.models).toEqual(["claude-sonnet-4-6"]);
      expect(claude.quotaWeights).toEqual({ sevenDay: 2.9 });
      expect(claude.workspaceId).toBe("org_alpha");
      expect(claude.usageLimits.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ["five_hour", 42],
        ["seven_day", 18],
      ]);
      expect(claude.usageLimits.resetCredits?.availableCount).toBe(2);
      expect(claude.usageLimits.resetCredits?.options?.map((o) => o.creditId)).toEqual([
        "grant-5h",
        "grant-weekly",
      ]);

      const codex = result.accounts[1]!;
      expect(codex.driver).toBe("codex");
      expect(codex.plan).toBe("ChatGPT Pro 200 Subscription");
      expect(codex.models).toEqual([]);
      expect(codex.quotaWeights).toEqual({});
      expect(codex.usageLimits.windows.map((w) => [w.id, w.usedPercent])).toEqual([
        ["primary", 65],
        ["secondary", 50],
      ]);
      expect(codex.usageLimits.resetCredits?.nextCreditId).toBe("cred-codex-1");

      const agy = result.accounts[2]!;
      expect(agy.driver).toBe("antigravity");
      expect(agy.plan).toBe("AI Ultra");
      expect(agy.models).toBeUndefined();
      expect(agy.usageLimits.windows.map((w) => w.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
        "3p-5h",
        "3p-weekly",
      ]);
      expect(agy.usageLimits.resetCredits).toBeUndefined();

      const broken = result.accounts[3]!;
      expect(broken.usageLimits.unavailable?.reason).toBe("probeFailed");
      expect(broken.usageLimits.unavailable?.message).toBe("Session expired");

      const limited = result.accounts[4]!;
      expect(limited.usageLimits.unavailable).toBeUndefined();
      expect(limited.usageLimits.windows[0]?.usedPercent).toBe(100);
      expect(limited.usageLimits.windows[0]?.resetsAt).toBeDefined();
    }),
  );

  it.effect("redeems reset credits and maps outcomes and daemon errors", () =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; method: string }> = [];
      let nextResponse: Response = Response.json({
        status: "ok",
        account_id: "codex-beta",
        provider: "codex",
        outcome: "reset",
        credit_id: "cred-codex-1",
        refreshed: false,
      });

      const api = yield* makeQuotaPoolApi.pipe(
        Effect.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requests.push({ url: request.url, method: request.method });
              return Effect.succeed(HttpClientResponse.fromWeb(request, nextResponse));
            }),
          ),
        ),
      );

      const resetUnrefreshed = yield* api.consumeResetCredit(
        { url: "http://127.0.0.1:8731", bearerKey: "admin-key" },
        "codex-beta",
        "cred-codex-1",
      );
      expect(requests[0]).toEqual({
        url: "http://127.0.0.1:8731/v1/accounts/codex-beta/reset-credits/consume",
        method: "POST",
      });
      expect(resetUnrefreshed.outcome).toBe("reset");
      expect(resetUnrefreshed.warning).toContain("could not refresh");

      nextResponse = Response.json({ error: "claude_reset_credits_disabled" }, { status: 403 });
      const disabledErr = yield* api
        .consumeResetCredit(
          { url: "http://127.0.0.1:8731", bearerKey: "admin-key" },
          "claude-alpha",
          "grant-5h",
        )
        .pipe(Effect.result);
      expect(Result.isFailure(disabledErr)).toBe(true);
      if (Result.isFailure(disabledErr)) {
        expect(disabledErr.failure.detail).toContain("disabled");
      }

      nextResponse = Response.json({ error: "forbidden" }, { status: 403 });
      const forbiddenErr = yield* api
        .consumeResetCredit(
          { url: "http://127.0.0.1:8731", bearerKey: "usage-key" },
          "codex-beta",
          "cred-codex-1",
        )
        .pipe(Effect.result);
      expect(Result.isFailure(forbiddenErr)).toBe(true);
      if (Result.isFailure(forbiddenErr)) {
        expect(forbiddenErr.failure.detail).toContain("permission");
      }
    }),
  );

  it.effect("reads /v1/usage/history and wires UsageLimitSources + QuotaForecastService", () =>
    Effect.gen(function* () {
      const seenHistoryUrls: string[] = [];
      let usageCalls = 0;

      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          if (request.url.includes("/v1/usage/history")) {
            seenHistoryUrls.push(request.url);
            if (request.url.includes("broken.example.test")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("nope", { status: 503 })),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json(SAMPLE_HISTORY_PAYLOAD)),
            );
          }
          if (request.url.includes("/reset-credits/consume")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  status: "ok",
                  account_id: "codex-beta",
                  provider: "codex",
                  outcome: "reset",
                  credit_id: "cred-codex-1",
                  refreshed: true,
                }),
              ),
            );
          }
          if (request.url.includes("/v1/usage")) {
            usageCalls += 1;
            if (request.url.includes("broken.example.test")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("down", { status: 502 })),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json(SAMPLE_USAGE_PAYLOAD)),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );

      const settingsLayer = ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("pool-main")]: {
            kind: "pool",
            label: "Primary Pool",
            url: "http://127.0.0.1:8731",
            managementKey: "secret-key",
            enabled: true,
          },
          [UsageLimitSourceId.make("pool-broken")]: {
            kind: "pool",
            label: "Offline Pool",
            url: "https://broken.example.test:8731",
            managementKey: "secret-key",
            enabled: true,
          },
        },
      });

      const testEnv = Layer.mergeAll(
        httpLayer,
        settingsLayer,
        emptySecretResolver,
        alwaysAllowBackground,
        serverConfigLayer,
        Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
      );

      yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;
        yield* sources.refresh;
        const snapshots = yield* sources.current;
        const mainSnap = snapshots.find((s) => s.id === "pool-main");
        expect(mainSnap?.kind).toBe("pool");
        expect(mainSnap?.accounts.length).toBe(5);

        const beforeRedeemCalls = usageCalls;
        const redeem = yield* sources.consumeResetCredit({
          sourceId: UsageLimitSourceId.make("pool-main"),
          accountId: "codex-beta",
          creditId: "cred-codex-1",
        });
        expect(redeem).toEqual({ outcome: "reset" });
        expect(usageCalls).toBeGreaterThan(beforeRedeemCalls);

        const forecast = yield* QuotaForecastService.make;
        const history = yield* forecast.getHistory({
          since: NOW_S - 3_600,
          until: NOW_S,
          provider: "claude",
          stepSeconds: 60,
          limit: 500,
        });

        expect(seenHistoryUrls[0]).toContain("provider=claude");
        expect(seenHistoryUrls[0]).toContain("step_s=60");
        expect(seenHistoryUrls[0]).toContain("limit=500");
        expect(history.sources).toHaveLength(2);
        const okSource = history.sources.find((s) => s.sourceId === "pool-main");
        const errSource = history.sources.find((s) => s.sourceId === "pool-broken");
        expect(okSource?.points).toHaveLength(2);
        expect(okSource?.intervalSeconds).toBe(60);
        expect(okSource?.retentionDays).toBe(14);
        expect(errSource?.error).toContain("HTTP 503");
      }).pipe(Effect.scoped, Effect.provide(testEnv));
    }),
  );

  it.effect("remembers across restarts which pool an address reached", () =>
    Effect.gen(function* () {
      const sourceId = UsageLimitSourceId.make("pool");
      let usage: object | null = {
        ...SAMPLE_USAGE_PAYLOAD,
        pool_id: "pool-a",
        visibility_scope: "full",
      };
      const settings = yield* ServerSettings.ServerSettingsService;
      let failSettingsRead = false;
      const flakySettings = Layer.succeed(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          ...settings,
          getSettings: Effect.suspend(() =>
            failSettingsRead
              ? Effect.fail(new Error("temporary settings read failure") as never)
              : settings.getSettings,
          ),
        }),
      );
      const read = UsageLimitSources.make.pipe(
        Effect.flatMap((sources) => Effect.andThen(sources.refresh, sources.current)),
        Effect.map(([source]) => source),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            flakySettings,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() =>
                  HttpClientResponse.fromWeb(
                    request,
                    usage ? Response.json(usage) : new Response("down", { status: 502 }),
                  ),
                ),
              ),
            ),
            emptySecretResolver,
            alwaysAllowBackground,
            Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
          ),
        ),
      );

      expect(yield* read).toMatchObject({ poolId: "pool-a", coversWholePool: true });

      usage = { ...SAMPLE_USAGE_PAYLOAD, pool_id: "pool-a", visibility_scope: "scoped" };
      expect(yield* read).toMatchObject({ poolId: "pool-a", coversWholePool: false });

      // A temporary settings read failure must not erase remembered pool IDs from memory or disk.
      failSettingsRead = true;
      expect(yield* read).toBeUndefined();
      failSettingsRead = false;

      usage = null;
      const failed = yield* read;
      expect(failed).toMatchObject({ poolId: "pool-a", error: expect.any(String) });
      expect(failed).not.toHaveProperty("coversWholePool");

      const { usageLimitSources } = yield* settings.getSettings;
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: { ...usageLimitSources[sourceId]!, url: "http://127.0.0.1:9000" },
        },
      });
      expect(yield* read).not.toHaveProperty("poolId");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          serverConfigLayer,
          ServerSettings.layerTest({
            usageLimitSources: {
              [UsageLimitSourceId.make("pool")]: {
                kind: "pool",
                label: "Pool",
                url: "http://127.0.0.1:8731",
                managementKey: "secret-key",
                enabled: true,
              },
            },
          }),
        ),
      ),
    ),
  );

  it.effect("refreshExcept skips covered sources while refreshing other enabled sources", () =>
    Effect.gen(function* () {
      const coveredId = UsageLimitSourceId.make("pool-covered");
      const localId = UsageLimitSourceId.make("pool-local");
      const requestedUrls: string[] = [];

      const testEnv = Layer.mergeAll(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              requestedUrls.push(request.url);
              const poolId = request.url.includes("8731") ? "shared-pool" : "local-pool";
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_USAGE_PAYLOAD,
                  pool_id: poolId,
                  visibility_scope: "scoped",
                }),
              );
            }),
          ),
        ),
        ServerSettings.layerTest({
          usageLimitSources: {
            [coveredId]: {
              kind: "pool",
              label: "Covered Pool",
              url: "http://127.0.0.1:8731",
              managementKey: "secret-key",
              enabled: true,
            },
            [localId]: {
              kind: "pool",
              label: "Local Pool",
              url: "http://127.0.0.1:8732",
              managementKey: "secret-key",
              enabled: true,
            },
          },
        }),
        emptySecretResolver,
        alwaysAllowBackground,
        serverConfigLayer,
        Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
      );

      yield* Effect.gen(function* () {
        const sources = yield* UsageLimitSources.make;

        yield* sources.streamChanges.pipe(
          Stream.filter((rows) => rows.length > 0),
          Stream.runHead,
        );
        requestedUrls.length = 0;

        yield* sources.refreshExcept(new Set([coveredId]));
        expect(requestedUrls).toEqual(["http://127.0.0.1:8732/v1/usage"]);
        const snapshots = yield* sources.current;
        expect(snapshots.find((s) => s.id === coveredId)?.poolId).toBe("shared-pool");
        expect(snapshots.find((s) => s.id === localId)?.poolId).toBe("local-pool");
      }).pipe(Effect.scoped, Effect.provide(testEnv));
    }),
  );

  it.effect(
    "splits unfiltered history reads by provider when the combined response exceeds 4 MiB",
    () =>
      Effect.gen(function* () {
        const oneMiB = new Uint8Array(1024 * 1024);
        const oversizedResponse = () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < 5; i += 1) controller.enqueue(oneMiB);
                controller.close();
              },
            }),
          );
        const providerPayload = (provider: "claude" | "codex" | "agy", ts: number) => ({
          now: NOW_S,
          interval_s: 60,
          retention_days: 14,
          truncated: provider === "codex",
          points: [
            {
              ts,
              accounts: [
                {
                  id: `${provider}-acct`,
                  provider,
                  health: "healthy",
                  windows: {
                    five_hour: { used_fraction: 0.25, reset_at: NOW_S + 3_600 },
                    seven_day: { used_fraction: 0.1, reset_at: NOW_S + 86_400 },
                  },
                },
              ],
            },
          ],
        });
        const timestamps = { claude: NOW_S - 120, codex: NOW_S - 120, agy: NOW_S - 60 } as const;

        const seenProviders: Array<string | null> = [];
        let oversizeClaude = false;
        let oversizeAll = false;
        const testEnv = Layer.mergeAll(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const provider = new URL(request.url).searchParams.get("provider");
              seenProviders.push(provider);
              if (provider === null || oversizeAll || (oversizeClaude && provider === "claude")) {
                return Effect.succeed(HttpClientResponse.fromWeb(request, oversizedResponse()));
              }
              const key = provider as keyof typeof timestamps;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(providerPayload(key, timestamps[key])),
                ),
              );
            }),
          ),
          ServerSettings.layerTest({
            usageLimitSources: {
              [UsageLimitSourceId.make("pool-large")]: {
                kind: "pool",
                label: "Large Pool",
                url: "http://127.0.0.1:8731",
                managementKey: "secret-key",
                enabled: true,
              },
            },
          }),
          emptySecretResolver,
          alwaysAllowBackground,
          serverConfigLayer,
          Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
        );

        const query = { since: NOW_S - 3_600, until: NOW_S, stepSeconds: 60, limit: 2_000 };
        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.make;

          const merged = yield* forecast.getHistory(query);
          expect(merged.sources[0]?.error).toBeUndefined();
          expect(merged.sources[0]?.intervalSeconds).toBe(60);
          expect(merged.sources[0]?.retentionDays).toBe(14);
          expect(merged.sources[0]?.truncated).toBe(true);
          expect(merged.sources[0]?.points.map((p) => [p.ts, p.accounts.map((a) => a.id)])).toEqual(
            [
              [NOW_S - 120, ["claude-acct", "codex-acct"]],
              [NOW_S - 60, ["agy-acct"]],
            ],
          );
          expect(seenProviders).toEqual([null, "claude", "codex", "agy"]);

          oversizeClaude = true;
          const partial = yield* forecast.getHistory(query);
          expect(partial.sources[0]?.error).toContain("claude");
          expect(partial.sources[0]?.error).toContain("4 MiB");
          expect(
            partial.sources[0]?.points.map((p) => [p.ts, p.accounts.map((a) => a.id)]),
          ).toEqual([
            [NOW_S - 120, ["codex-acct"]],
            [NOW_S - 60, ["agy-acct"]],
          ]);

          oversizeAll = true;
          const allFailed = yield* forecast.getHistory(query);
          expect(allFailed.sources[0]?.points).toEqual([]);
          expect(allFailed.sources[0]?.error).toBe(
            "The quota pool response exceeds the 4 MiB limit.",
          );

          seenProviders.length = 0;
          const explicitOversized = yield* forecast.getHistory({ ...query, provider: "claude" });
          expect(explicitOversized.sources[0]?.error).toBe(
            "The quota pool response exceeds the 4 MiB limit.",
          );
          expect(seenProviders).toEqual(["claude"]);
        }).pipe(Effect.scoped, Effect.provide(testEnv));
      }),
  );

  it.effect("caches rolling history across moving timestamps with SWR and force bypass", () =>
    Effect.gen(function* () {
      const startMs = NOW_S * 1000;
      yield* TestClock.setTime(startMs);
      const refreshGate = yield* Deferred.make<void>();
      let calls = 0;
      let failNext = false;

      const testEnv = Layer.mergeAll(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              calls += 1;
              if (calls === 2) yield* Deferred.await(refreshGate);
              if (failNext) {
                return HttpClientResponse.fromWeb(request, new Response("down", { status: 503 }));
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_HISTORY_PAYLOAD,
                  retention_days: calls,
                }),
              );
            }),
          ),
        ),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("pool-main")]: {
              kind: "pool",
              label: "Primary Pool",
              url: "http://127.0.0.1:8731",
              managementKey: "secret-key",
              enabled: true,
            },
          },
        }),
        emptySecretResolver,
        alwaysAllowBackground,
        serverConfigLayer,
        Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
      );

      yield* Effect.gen(function* () {
        const forecast = yield* QuotaForecastService.make;
        const rollingAt = (offsetSeconds: number, force = false) =>
          forecast.getHistory({
            since: NOW_S + offsetSeconds - 172_800,
            until: NOW_S + offsetSeconds + 60,
            stepSeconds: 1_800,
            limit: 2_000,
            ...(force ? { force: true } : {}),
          });

        const [first, concurrent] = yield* Effect.all([rollingAt(0), rollingAt(0)], {
          concurrency: "unbounded",
        });
        expect(first.sources[0]?.retentionDays).toBe(1);
        expect(concurrent.sources[0]?.retentionDays).toBe(1);
        expect(calls).toBe(1);

        yield* TestClock.adjust("20 seconds");
        const warmHit = yield* rollingAt(20);
        expect(warmHit.sources[0]?.retentionDays).toBe(1);
        expect(calls).toBe(1);

        yield* TestClock.adjust("60 seconds");
        const staleHit = yield* rollingAt(80);
        expect(staleHit.sources[0]?.retentionDays).toBe(1);
        yield* Deferred.succeed(refreshGate, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(calls).toBe(2);
        expect((yield* rollingAt(80)).sources[0]?.retentionDays).toBe(2);

        failNext = true;
        yield* TestClock.adjust("90 seconds");
        const failedForce = yield* rollingAt(170, true);
        expect(failedForce.sources[0]?.error).toContain("HTTP 503");
        expect(calls).toBe(3);

        const preservedAfterError = yield* rollingAt(170);
        expect(preservedAfterError.sources[0]?.error).toBeUndefined();
        expect(preservedAfterError.sources[0]?.retentionDays).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(testEnv));

      failNext = false;
      const slowBgGate = yield* Deferred.make<void>();
      const slowBgEnv = Layer.mergeAll(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              calls += 1;
              const seq = calls;
              if (seq === 5) yield* Deferred.await(slowBgGate);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_HISTORY_PAYLOAD,
                  retention_days: seq,
                }),
              );
            }),
          ),
        ),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("pool-main")]: {
              kind: "pool",
              label: "Primary Pool",
              url: "http://127.0.0.1:8731",
              managementKey: "secret-key",
              enabled: true,
            },
          },
        }),
        emptySecretResolver,
        alwaysAllowBackground,
        serverConfigLayer,
        Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
      );
      yield* Effect.gen(function* () {
        const slowBgForecast = yield* QuotaForecastService.make;
        const raceAt = (offsetSeconds: number, force = false) =>
          slowBgForecast.getHistory({
            since: NOW_S + offsetSeconds - 172_800,
            until: NOW_S + offsetSeconds + 60,
            stepSeconds: 1_800,
            limit: 2_000,
            ...(force ? { force: true } : {}),
          });
        expect((yield* raceAt(170)).sources[0]?.retentionDays).toBe(4);
        yield* TestClock.adjust("90 seconds");
        expect((yield* raceAt(260)).sources[0]?.retentionDays).toBe(4);
        expect((yield* raceAt(260, true)).sources[0]?.retentionDays).toBe(6);
        yield* Deferred.succeed(slowBgGate, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect((yield* raceAt(260)).sources[0]?.retentionDays).toBe(6);
      }).pipe(Effect.scoped, Effect.provide(slowBgEnv));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "invalidates history cache on credential change, skips tiny ranges, and honors background policy",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_S * 1000);
        let calls = 0;
        let allowHostWork = false;
        let currentKey = "key-a";

        const settingsService = {
          getSettings: Effect.sync(() => ({
            usageLimitSources: {
              [UsageLimitSourceId.make("pool-main")]: {
                kind: "pool" as const,
                label: "Primary Pool",
                url: "http://127.0.0.1:8731",
                managementKey: currentKey,
                enabled: true,
              },
            },
          })),
        } as unknown as ServerSettings.ServerSettingsService["Service"];

        const policyLayer = Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
          shouldRunHostWork: Effect.sync(() => allowHostWork),
          shouldRunScopeWork: () => Effect.sync(() => allowHostWork),
          shouldRunOpportunisticWork: Effect.sync(() => allowHostWork),
        } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]);

        const testEnv = Layer.mergeAll(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                calls += 1;
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    ...SAMPLE_HISTORY_PAYLOAD,
                    retention_days: calls,
                  }),
                );
              }),
            ),
          ),
          Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
          emptySecretResolver,
          policyLayer,
          serverConfigLayer,
        );

        const layer = QuotaForecastService.layer.pipe(Layer.provide(testEnv));
        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.QuotaForecastService;

          const first = yield* forecast.getHistory({
            since: NOW_S - 172_800,
            until: NOW_S + 60,
            stepSeconds: 1_800,
            limit: 2_000,
          });
          expect(first.sources[0]?.retentionDays).toBe(1);
          expect(calls).toBe(1);

          currentKey = "";
          const removedKey = yield* forecast.getHistory({
            since: NOW_S - 172_800,
            until: NOW_S + 60,
            stepSeconds: 1_800,
            limit: 2_000,
          });
          expect(removedKey.sources[0]?.error).toContain("No bearer key");
          expect(calls).toBe(1);

          currentKey = "key-b";
          const rotated = yield* forecast.getHistory({
            since: NOW_S - 172_800,
            until: NOW_S + 60,
            stepSeconds: 1_800,
            limit: 2_000,
          });
          expect(rotated.sources[0]?.retentionDays).toBe(2);
          expect(calls).toBe(2);

          const tiny1 = yield* forecast.getHistory({
            since: NOW_S - 60,
            until: NOW_S,
            stepSeconds: 60,
          });
          const tiny2 = yield* forecast.getHistory({
            since: NOW_S - 120,
            until: NOW_S - 60,
            stepSeconds: 60,
          });
          expect(tiny1.sources[0]?.retentionDays).toBe(3);
          expect(tiny2.sources[0]?.retentionDays).toBe(4);
          expect(calls).toBe(4);

          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(calls).toBe(4);

          allowHostWork = true;
          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(calls).toBe(5);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "invalidates history cache when a referenced secret rotates or becomes unreadable",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_S * 1000);
        const secretRef = {
          provider: SecretProviderId.make("vault"),
          reference: "pool#key",
        };
        let resolvedSecret: string | undefined = "token-acct-a";
        const seenAuthHeaders: Array<string | undefined> = [];
        let secretReadCalls = 0;

        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const auth = request.headers.authorization;
              seenAuthHeaders.push(auth);
              const retentionDays =
                auth === "Bearer token-acct-a"
                  ? 10
                  : auth === "Bearer token-acct-b"
                    ? 20
                    : auth === "Bearer token-acct-c"
                      ? 30
                      : 0;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_HISTORY_PAYLOAD,
                  retention_days: retentionDays,
                }),
              );
            }),
          ),
        );

        const secretResolver = Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Effect.sync(() => {
                secretReadCalls += 1;
                return references.map((reference) =>
                  reference.reference === secretRef.reference ? resolvedSecret : undefined,
                );
              }),
            invalidate: () => Effect.void,
          }),
        );

        const settingsLayer = ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("pool-main")]: {
              kind: "pool",
              label: "Primary Pool",
              url: "http://127.0.0.1:8731",
              managementKey: secretRef,
              enabled: true,
            },
          },
        });

        const testEnv = Layer.mergeAll(
          httpLayer,
          settingsLayer,
          secretResolver,
          alwaysAllowBackground,
          serverConfigLayer,
          Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
        );

        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.make;
          const query = (offsetSeconds: number) =>
            forecast.getHistory({
              since: NOW_S + offsetSeconds - 172_800,
              until: NOW_S + offsetSeconds + 60,
              stepSeconds: 1_800,
              limit: 2_000,
            });

          const initial = yield* query(0);
          expect(initial.sources[0]?.retentionDays).toBe(10);
          expect(seenAuthHeaders).toEqual(["Bearer token-acct-a"]);
          expect(secretReadCalls).toBe(1);

          yield* TestClock.adjust("10 seconds");
          const cached = yield* query(10);
          expect(cached.sources[0]?.retentionDays).toBe(10);
          expect(seenAuthHeaders).toEqual(["Bearer token-acct-a"]);

          resolvedSecret = "token-acct-b";
          const rotated = yield* query(10);
          expect(rotated.sources[0]?.retentionDays).toBe(20);
          expect(seenAuthHeaders).toEqual(["Bearer token-acct-a", "Bearer token-acct-b"]);

          yield* TestClock.adjust("90 seconds");
          resolvedSecret = undefined;
          const removed = yield* query(100);
          expect(removed.sources[0]?.error).toContain("secret provider");
          expect(removed.sources[0]?.points).toEqual([]);
          expect(seenAuthHeaders).toEqual(["Bearer token-acct-a", "Bearer token-acct-b"]);

          resolvedSecret = "token-acct-c";
          const restored = yield* query(100);
          expect(restored.sources[0]?.retentionDays).toBe(30);
          expect(seenAuthHeaders).toEqual([
            "Bearer token-acct-a",
            "Bearer token-acct-b",
            "Bearer token-acct-c",
          ]);
        }).pipe(Effect.scoped, Effect.provide(testEnv));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "warms global resets only for active foreground clients and stops once requests cease",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_S * 1000);
        let trackerCalls = 0;

        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              trackerCalls += 1;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ data: { scheduled_reset: null } }),
              );
            }),
          ),
        );

        const settingsLayer = ServerSettings.layerTest({ usageLimitSources: {} });
        const policyLayer = BackgroundPolicy.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make()),
              settingsLayer,
            ),
          ),
        );

        const testEnv = Layer.mergeAll(
          httpLayer,
          settingsLayer,
          emptySecretResolver,
          policyLayer,
          serverConfigLayer,
          Layer.succeed(HostProcess.Environment, {}),
        );

        const layer = QuotaForecastService.layer.pipe(Layer.provideMerge(testEnv));
        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.QuotaForecastService;
          const policy = yield* BackgroundPolicy.BackgroundPolicy;

          yield* forecast.getGlobalResets({});
          expect(trackerCalls).toBe(3);

          // With no connected foreground clients, background warming must not poll public trackers.
          yield* TestClock.adjust("12 minutes");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(trackerCalls).toBe(3);

          const renewForegroundLease = Effect.gen(function* () {
            yield* policy.reportClientActivity(
              AuthSessionId.make("session-1"),
              RpcClientId.make(1),
              {
                clientId: "client-1",
                clientKind: "web",
                visible: true,
                focused: true,
                recentlyInteracted: true,
                scopes: [],
                ttlMs: 120_000,
                observedAt: yield* DateTime.now,
              },
            );
          });

          // An active foreground client request restarts warming so the next 10m poll sees fresh data.
          yield* renewForegroundLease;
          yield* forecast.getGlobalResets({});
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(trackerCalls).toBe(6);

          for (let step = 0; step < 4; step += 1) {
            yield* renewForegroundLease;
            yield* TestClock.adjust("90 seconds");
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
          }
          expect(trackerCalls).toBe(9);

          // Once client requests stop (e.g. global resets disabled), warming stops after the active window.
          for (let step = 0; step < 8; step += 1) {
            yield* renewForegroundLease;
            yield* TestClock.adjust("90 seconds");
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
          }
          expect(trackerCalls).toBe(9);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "skips covered pool sources in getHistory and background warming without waiting on them",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_S * 1000);
        const requestedUrls: string[] = [];
        const coveredGate = yield* Deferred.make<void>();
        let separateCalls = 0;

        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.gen(function* () {
              requestedUrls.push(request.url);
              if (request.url.startsWith("http://127.0.0.1:8731/")) {
                yield* Deferred.await(coveredGate);
                return HttpClientResponse.fromWeb(request, new Response("down", { status: 503 }));
              }
              separateCalls += 1;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_HISTORY_PAYLOAD,
                  retention_days: separateCalls,
                }),
              );
            }),
          ),
        );

        const settingsLayer = ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("pool-covered")]: {
              kind: "pool",
              label: "Covered Pool",
              url: "http://127.0.0.1:8731",
              managementKey: "secret-covered",
              enabled: true,
            },
            [UsageLimitSourceId.make("pool-separate")]: {
              kind: "pool",
              label: "Separate Pool",
              url: "http://127.0.0.1:8732",
              managementKey: "secret-separate",
              enabled: true,
            },
          },
        });

        const testEnv = Layer.mergeAll(
          httpLayer,
          settingsLayer,
          emptySecretResolver,
          alwaysAllowBackground,
          serverConfigLayer,
          Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
        );

        const layer = QuotaForecastService.layer.pipe(Layer.provide(testEnv));
        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.QuotaForecastService;
          const result = yield* forecast.getHistory({
            since: NOW_S - 3_600,
            until: NOW_S + 60,
            stepSeconds: 60,
            limit: 2_000,
            skipSourceIds: [UsageLimitSourceId.make("pool-covered")],
          });
          expect(result.sources.map((source) => source.sourceId)).toEqual(["pool-separate"]);
          expect(result.sources[0]?.error).toBeUndefined();
          expect(result.sources[0]?.retentionDays).toBe(1);
          expect(requestedUrls.every((url) => url.startsWith("http://127.0.0.1:8732/"))).toBe(true);

          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(separateCalls).toBe(2);
          expect(requestedUrls.every((url) => url.startsWith("http://127.0.0.1:8732/"))).toBe(true);

          const refreshed = yield* forecast.getHistory({
            since: NOW_S + 120 - 3_600,
            until: NOW_S + 120 + 60,
            stepSeconds: 60,
            limit: 2_000,
            skipSourceIds: [UsageLimitSourceId.make("pool-covered")],
          });
          expect(refreshed.sources[0]?.retentionDays).toBe(2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves negative end-time offset duration during background warm and expires stale short-window history",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_S * 1000);
        const seenSpans: number[] = [];
        let calls = 0;

        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              calls += 1;
              const url = new URL(request.url);
              const since = Number(url.searchParams.get("since"));
              const until = Number(url.searchParams.get("until"));
              seenSpans.push(until - since);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  ...SAMPLE_HISTORY_PAYLOAD,
                  retention_days: calls,
                }),
              );
            }),
          ),
        );

        const settingsLayer = ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("pool-main")]: {
              kind: "pool",
              label: "Primary Pool",
              url: "http://127.0.0.1:8731",
              managementKey: "secret-key",
              enabled: true,
            },
          },
        });

        const testEnv = Layer.mergeAll(
          httpLayer,
          settingsLayer,
          emptySecretResolver,
          alwaysAllowBackground,
          serverConfigLayer,
          Layer.succeed(ProcessRunner.ProcessRunner, { run: () => Effect.die("unused") }),
        );

        const layer = QuotaForecastService.layer.pipe(Layer.provide(testEnv));
        yield* Effect.gen(function* () {
          const forecast = yield* QuotaForecastService.QuotaForecastService;

          const laggedInitial = yield* forecast.getHistory({
            since: NOW_S - 3_689,
            until: NOW_S - 60,
            stepSeconds: 60,
            limit: 2_000,
          });
          expect(laggedInitial.sources[0]?.retentionDays).toBe(1);
          expect(seenSpans).toEqual([3_629]);

          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(calls).toBe(2);
          expect(seenSpans).toEqual([3_629, 3_629]);

          const laggedAfterWarm = yield* forecast.getHistory({
            since: NOW_S + 120 - 3_689,
            until: NOW_S + 120 - 60,
            stepSeconds: 60,
            limit: 2_000,
          });
          expect(laggedAfterWarm.sources[0]?.retentionDays).toBe(2);
          expect(calls).toBe(2);
        }).pipe(Effect.provide(layer));

        yield* Effect.gen(function* () {
          const forecastNoWarm = yield* QuotaForecastService.make;
          const tenMinAt = (offsetSeconds: number) =>
            forecastNoWarm.getHistory({
              since: NOW_S + offsetSeconds - 600,
              until: NOW_S + offsetSeconds,
              stepSeconds: 60,
              limit: 2_000,
            });

          const firstTenMin = yield* tenMinAt(120);
          expect(firstTenMin.sources[0]?.retentionDays).toBe(3);

          yield* TestClock.adjust("4 minutes");
          const staleHit = yield* tenMinAt(360);
          expect(staleHit.sources[0]?.retentionDays).toBe(3);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(calls).toBe(4);

          yield* TestClock.adjust("14 minutes");
          const expiredTenMin = yield* tenMinAt(1_200);
          expect(expiredTenMin.sources[0]?.retentionDays).toBe(5);
          expect(calls).toBe(5);
        }).pipe(Effect.scoped, Effect.provide(testEnv));
      }).pipe(Effect.scoped),
  );

  it.effect("maps ECONNREFUSED cleanly while preserving TLS expiry error codes", () =>
    Effect.gen(function* () {
      const readWithCause = (cause: Error) =>
        makeQuotaPoolApi.pipe(
          Effect.flatMap((api) =>
            api
              .readAccounts({ url: "http://127.0.0.1:8731", bearerKey: "pool-key" })
              .pipe(Effect.result),
          ),
          Effect.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      cause,
                    }),
                  }),
                ),
              ),
            ),
          ),
        );
      const readWithError = (code: string, message: string) =>
        readWithCause(Object.assign(new Error(message), { code }));

      const refused = yield* readWithError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:8731");
      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) {
        expect(refused.failure.detail).toBe("Could not reach the quota pool.");
        expect(refused.failure.detail).not.toContain("ECONNREFUSED");
      }

      const connectTimeout = yield* readWithError(
        "UND_ERR_CONNECT_TIMEOUT",
        "Connect Timeout Error",
      );
      expect(Result.isFailure(connectTimeout)).toBe(true);
      if (Result.isFailure(connectTimeout)) {
        expect(connectTimeout.failure.detail).toBe("The connection to the quota pool timed out.");
      }

      const redirectRejected = yield* readWithCause(
        new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
      );
      expect(Result.isFailure(redirectRejected)).toBe(true);
      if (Result.isFailure(redirectRejected)) {
        expect(redirectRejected.failure.detail).toBe("The quota pool request failed.");
      }

      const expired = yield* readWithError("CERT_HAS_EXPIRED", "certificate has expired");
      expect(Result.isFailure(expired)).toBe(true);
      if (Result.isFailure(expired)) {
        expect(expired.failure.detail).toBe("The quota pool request failed (CERT_HAS_EXPIRED).");
      }
    }),
  );
});
