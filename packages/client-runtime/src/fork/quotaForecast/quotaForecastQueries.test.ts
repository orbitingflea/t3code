import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  QUOTA_FORECAST_WS_METHODS,
  type GetQuotaForecastBudgetsResult,
  type GetQuotaForecastHistoryResult,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import type * as RpcSession from "../../rpc/session.ts";
import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { EnvironmentQueryStore } from "../../state/queryPersistence.ts";
import { awaitAtomResult } from "../../state/runtime.ts";
import { createQuotaForecastQueries } from "./quotaForecastQueries.ts";

const ENV_ID = EnvironmentId.make("env-forecast");
const QUERY_INPUT = { lookbackSeconds: 172_800, stepSeconds: 1_800 } as const;
const NOW_MS = Date.parse("2030-06-15T12:00:00.000Z");
const NOW_SECONDS = NOW_MS / 1000;

function connectionState(phase: SupervisorConnectionState["phase"]): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: phase === "offline" ? "offline" : "online",
    phase,
    attempt: 1,
    generation: 1,
  };
}

function makePresentations(
  usageLimitSources: Readonly<
    Record<string, { readonly kind: string; readonly url: string; readonly enabled: boolean }>
  >,
) {
  const presentation = {
    entry: { target: { _tag: "PrimaryConnectionTarget", label: "Forecast Env" } },
    connection: { phase: "connected" },
    serverConfig: {
      providers: [],
      settings: { usageLimitSources },
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;
  return new Map<EnvironmentId, EnvironmentPresentationWithProviders>([[ENV_ID, presentation]]);
}

function makeHarness(
  getHistory: (input?: unknown) => Effect.Effect<GetQuotaForecastHistoryResult>,
  records: Map<string, string>,
  phase: SupervisorConnectionState["phase"] = "connected",
) {
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const saved = yield* Queue.unbounded<string>();
    const supervisorState = yield* SubscriptionRef.make(connectionState(phase));
    const session = {
      client: {
        [QUOTA_FORECAST_WS_METHODS.getHistory]: (input?: unknown) => getHistory(input),
      },
    } as unknown as RpcSession.RpcSession;
    const supervisorSession = yield* SubscriptionRef.make(
      phase === "connected" ? Option.some(session) : Option.none(),
    );
    const streamGeneration = yield* SubscriptionRef.make(0);
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId: ENV_ID,
        label: "Forecast Env",
        httpBaseUrl: "https://forecast.example.test",
        wsBaseUrl: "wss://forecast.example.test",
      }),
      state: supervisorState,
      session: supervisorSession,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
      _id,
      stream,
    ) =>
      SubscriptionRef.changes(streamGeneration).pipe(
        Stream.switchMap(() =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      );
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      entries: yield* SubscriptionRef.make(new Map()),
      run,
      followStream,
      stateChanges: () => SubscriptionRef.changes(supervisorState),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    const storeService = {
      load: (environmentId: EnvironmentId, key: string) =>
        Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId}:${key}`))),
      save: (environmentId: EnvironmentId, key: string, payload: string) =>
        Effect.sync(() => {
          records.set(`${environmentId}:${key}`, payload);
        }).pipe(Effect.andThen(Queue.offer(saved, key))),
    };
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(Clock.Clock, clock),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Layer.succeed(EnvironmentQueryStore, storeService),
      ),
    );
    const presentationsAtom = Atom.make(
      new Map<EnvironmentId, EnvironmentPresentationWithProviders>(),
    );
    const queries = createQuotaForecastQueries(runtime, presentationsAtom);
    return { queries, saved, runtime };
  });
}

describe("quotaForecastQueries", () => {
  it.effect(
    "overwrites persisted nonempty history on a successful empty response without clobbering on source errors",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const presentations = makePresentations({
          "pool-1": { kind: "pool", url: "http://pool-1.test", enabled: true },
        });
        const nonempty: GetQuotaForecastHistoryResult = {
          now: NOW_SECONDS,
          sources: [
            {
              sourceId: UsageLimitSourceId.make("pool-1"),
              label: "Pool 1",
              truncated: false,
              points: [{ ts: NOW_SECONDS - 60, accounts: [] }],
            },
          ],
        };
        const errored: GetQuotaForecastHistoryResult = {
          now: NOW_SECONDS,
          sources: [
            {
              sourceId: UsageLimitSourceId.make("pool-1"),
              label: "Pool 1",
              truncated: false,
              points: [],
              error: "Pool unreachable",
            },
          ],
        };
        const empty: GetQuotaForecastHistoryResult = {
          now: NOW_SECONDS,
          sources: [
            {
              sourceId: UsageLimitSourceId.make("pool-1"),
              label: "Pool 1",
              truncated: false,
              points: [],
            },
          ],
        };
        const responses = [nonempty, errored, empty];
        let calls = 0;
        const records = new Map<string, string>();

        const online = yield* makeHarness(
          () => Effect.sync(() => responses[calls++]!),
          records,
          "connected",
        );
        const registry = AtomRegistry.make();
        try {
          const atom = online.queries.historyAtom(presentations, ENV_ID, QUERY_INPUT);
          expect(yield* awaitAtomResult(registry, atom)).toEqual(nonempty);
          yield* Queue.take(online.saved);

          expect(yield* awaitAtomResult(registry, atom, { refresh: true })).toEqual(errored);
          const offlineAfterError = yield* makeHarness(
            () => Effect.die("unexpected RPC"),
            records,
            "offline",
          );
          const offlineErrorRegistry = AtomRegistry.make();
          try {
            const restored = yield* awaitAtomResult(
              offlineErrorRegistry,
              offlineAfterError.queries.historyAtom(presentations, ENV_ID, QUERY_INPUT),
            );
            expect(restored.sources[0]?.points).toHaveLength(1);
          } finally {
            offlineErrorRegistry.dispose();
          }

          expect(yield* awaitAtomResult(registry, atom, { refresh: true })).toEqual(empty);
          yield* Queue.take(online.saved);
        } finally {
          registry.dispose();
        }

        const offline = yield* makeHarness(() => Effect.die("unexpected RPC"), records, "offline");
        const offlineRegistry = AtomRegistry.make();
        try {
          const atom = offline.queries.historyAtom(presentations, ENV_ID, QUERY_INPUT);
          const restored = yield* awaitAtomResult(offlineRegistry, atom);
          expect(restored.sources[0]?.points).toEqual([]);
        } finally {
          offlineRegistry.dispose();
        }
      }),
  );

  it.effect(
    "scopes the history cache to configured enabled pool sources and ignores non-pool edits or key order",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const twoPools = makePresentations({
          "pool-a": { kind: "pool", url: "http://pool-a.test", enabled: true },
          "pool-b": { kind: "pool", url: "http://pool-b.test", enabled: true },
        });
        const reorderedWithNonPool = makePresentations({
          "pool-b": { kind: "pool", url: "http://pool-b.test", enabled: true },
          "hub-1": { kind: "cliproxy", url: "http://hub.test", enabled: true },
          "pool-a": { kind: "pool", url: "http://pool-a.test", enabled: true },
        });
        const replacedPool = makePresentations({
          "pool-b": { kind: "pool", url: "http://pool-b.test", enabled: true },
          "pool-c": { kind: "pool", url: "http://pool-c.test", enabled: true },
        });
        const urlChangedPool = makePresentations({
          "pool-b": { kind: "pool", url: "http://pool-b.test", enabled: true },
          "pool-c": { kind: "pool", url: "http://pool-c-v2.test", enabled: true },
        });

        let calls = 0;
        const records = new Map<string, string>();
        const online = yield* makeHarness(
          () =>
            Effect.sync((): GetQuotaForecastHistoryResult => {
              calls += 1;
              return {
                now: NOW_SECONDS,
                sources: [
                  {
                    sourceId: UsageLimitSourceId.make(`call-${calls}`),
                    label: `Call ${calls}`,
                    truncated: false,
                    points: [],
                  },
                ],
              };
            }),
          records,
          "connected",
        );

        const registry = AtomRegistry.make();
        try {
          const first = yield* awaitAtomResult(
            registry,
            online.queries.historyAtom(twoPools, ENV_ID, QUERY_INPUT),
          );
          yield* Queue.take(online.saved);
          expect(first.sources[0]?.label).toBe("Call 1");

          const same = yield* awaitAtomResult(
            registry,
            online.queries.historyAtom(reorderedWithNonPool, ENV_ID, QUERY_INPUT),
          );
          expect(same.sources[0]?.label).toBe("Call 1");
          expect(calls).toBe(1);

          const afterReplace = yield* awaitAtomResult(
            registry,
            online.queries.historyAtom(replacedPool, ENV_ID, QUERY_INPUT),
          );
          yield* Queue.take(online.saved);
          expect(afterReplace.sources[0]?.label).toBe("Call 2");
          expect(calls).toBe(2);

          const afterUrlEdit = yield* awaitAtomResult(
            registry,
            online.queries.historyAtom(urlChangedPool, ENV_ID, QUERY_INPUT),
          );
          yield* Queue.take(online.saved);
          expect(afterUrlEdit.sources[0]?.label).toBe("Call 3");
          expect(calls).toBe(3);
        } finally {
          registry.dispose();
        }
      }),
  );

  it("treats connecting or config-less environments as loading for legacy budget keys", () => {
    const firstEnvId = EnvironmentId.make("env-first");
    const secondEnvId = EnvironmentId.make("env-second");
    const makeBudgetResult = (label: string): GetQuotaForecastBudgetsResult => ({
      now: NOW_SECONDS,
      budgets: [
        {
          id: "gcp",
          label: "GCP",
          currency: "USD",
          periodLabel: "2030-06 (PT)",
          periodStartAt: "2030-06-01T07:00:00Z",
          periodEndAt: "2030-07-01T07:00:00Z",
          checkedAt: "2030-06-15T12:00:00Z",
          billingEnabled: true,
          accounts: [{ id: "acct", label, active: true, spent: 10, cap: 100 }],
          points: [],
        },
      ],
    });
    const makeEnvPresentation = (
      label: string,
      phase: SupervisorConnectionState["phase"],
      withConfig: boolean,
    ) =>
      ({
        entry: { target: { _tag: "PrimaryConnectionTarget", label } },
        connection: { phase },
        serverConfig: withConfig ? { providers: [], settings: { usageLimitSources: {} } } : null,
        refusedRouteIds: [],
      }) as unknown as EnvironmentPresentationWithProviders;

    const connectingMap = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      [firstEnvId, makeEnvPresentation("First", "connecting", false)],
      [secondEnvId, makeEnvPresentation("Second", "connected", true)],
    ]);
    const presentationsAtom =
      Atom.make<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>(connectingMap);
    const runtime = Atom.runtime(
      Layer.empty as unknown as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>,
    );
    const queries = createQuotaForecastQueries(runtime, presentationsAtom);
    const firstBudgetsAtom = queries.environmentBudgetsAtom({
      environmentId: firstEnvId,
      input: firstEnvId,
    });
    const secondBudgetsAtom = queries.environmentBudgetsAtom({
      environmentId: secondEnvId,
      input: secondEnvId,
    });
    const registry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(firstBudgetsAtom, AsyncResult.success(makeBudgetResult("First"))),
        Atom.initialValue(secondBudgetsAtom, AsyncResult.success(makeBudgetResult("Second"))),
      ],
    });
    try {
      registry.mount(firstBudgetsAtom);
      registry.mount(secondBudgetsAtom);

      const whileConnecting = registry.get(queries.budgetsAtom);
      expect(whileConnecting.loading).toBe(true);

      const connectedWithoutConfig = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
        [firstEnvId, makeEnvPresentation("First", "connected", false)],
        [secondEnvId, makeEnvPresentation("Second", "connected", true)],
      ]);
      registry.set(presentationsAtom, connectedWithoutConfig);
      expect(registry.get(queries.budgetsAtom).loading).toBe(true);

      const connectedMap = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
        [firstEnvId, makeEnvPresentation("First", "connected", true)],
        [secondEnvId, makeEnvPresentation("Second", "connected", true)],
      ]);
      registry.set(presentationsAtom, connectedMap);
      const afterConnected = registry.get(queries.budgetsAtom);
      expect(afterConnected.loading).toBe(false);
      expect(afterConnected.budgets.map((entry) => entry.environmentId)).toEqual([
        firstEnvId,
        secondEnvId,
      ]);

      const offlineMap = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
        [firstEnvId, makeEnvPresentation("First", "offline", false)],
        [secondEnvId, makeEnvPresentation("Second", "connected", true)],
      ]);
      registry.set(presentationsAtom, offlineMap);
      expect(registry.get(queries.budgetsAtom).loading).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it("queries fallback environments only when a primary history query fails or returns an empty errored source", () => {
    const primaryEnvId = EnvironmentId.make("env-primary");
    const fallbackEnvId = EnvironmentId.make("env-fallback");
    const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      [primaryEnvId, makePresentations({}).get(ENV_ID)!],
      [fallbackEnvId, makePresentations({}).get(ENV_ID)!],
    ]);
    const presentationsAtom = Atom.make(presentations);
    const runtime = Atom.runtime(
      Layer.empty as unknown as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>,
    );
    const queries = createQuotaForecastQueries(runtime, presentationsAtom);
    const primaryAtom = queries.historyAtom(presentations, primaryEnvId, QUERY_INPUT);
    const fallbackAtom = queries.historyAtom(presentations, fallbackEnvId, QUERY_INPUT);
    const okResult: GetQuotaForecastHistoryResult = {
      now: NOW_SECONDS,
      sources: [
        {
          sourceId: UsageLimitSourceId.make("pool-1"),
          label: "Pool 1",
          truncated: false,
          points: [{ ts: NOW_SECONDS - 60, accounts: [] }],
        },
      ],
    };

    const okRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(primaryAtom, AsyncResult.success(okResult)),
        Atom.initialValue(fallbackAtom, AsyncResult.success(okResult)),
      ],
    });
    try {
      okRegistry.mount(primaryAtom);
      const entries = okRegistry.get(
        queries.historyResultsAtom([primaryEnvId], QUERY_INPUT, [fallbackEnvId]),
      );
      expect(entries.map((e) => e.environmentId)).toEqual([primaryEnvId]);
    } finally {
      okRegistry.dispose();
    }

    const failedRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(primaryAtom, AsyncResult.failure(Cause.fail(new Error("RPC failed")))),
        Atom.initialValue(fallbackAtom, AsyncResult.success(okResult)),
      ],
    });
    try {
      failedRegistry.mount(primaryAtom);
      failedRegistry.mount(fallbackAtom);
      const entries = failedRegistry.get(
        queries.historyResultsAtom([primaryEnvId], QUERY_INPUT, [fallbackEnvId]),
      );
      expect(entries.map((e) => e.environmentId)).toEqual([primaryEnvId, fallbackEnvId]);
      expect(entries[1]?.result._tag).toBe("Success");
    } finally {
      failedRegistry.dispose();
    }
  });

  it("ignores unrelated provider errors and queries separate fallbacks for multiple missing hubs", () => {
    const primaryA = EnvironmentId.make("env-primary-a");
    const primaryB = EnvironmentId.make("env-primary-b");
    const fallbackA = EnvironmentId.make("env-fallback-a");
    const fallbackB = EnvironmentId.make("env-fallback-b");
    const makePoolPres = (
      sources: ReadonlyArray<{
        readonly id: string;
        readonly endpoint: string;
        readonly driver: "codex" | "claudeAgent";
      }>,
    ): EnvironmentPresentationWithProviders => {
      const base = makePresentations({}).get(ENV_ID)!;
      return {
        ...base,
        serverConfig: {
          ...base.serverConfig!,
          usageLimitSources: sources.map((source) => ({
            id: UsageLimitSourceId.make(source.id),
            kind: "pool" as const,
            label: source.id,
            endpoint: source.endpoint,
            checkedAt: "2026-12-20T12:00:00.000Z",
            accounts: [
              {
                id: `${source.id}-acct`,
                label: `${source.id}-acct`,
                driver: ProviderDriverKind.make(source.driver),
                usageLimits: { checkedAt: "2026-12-20T12:00:00.000Z", windows: [] },
              },
            ],
          })),
        },
      };
    };
    const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      [
        primaryA,
        makePoolPres([
          { id: "pool-codex-a", endpoint: "https://hub-a.example", driver: "codex" },
          { id: "pool-claude-x", endpoint: "https://hub-x.example", driver: "claudeAgent" },
        ]),
      ],
      [
        primaryB,
        makePoolPres([{ id: "pool-codex-b", endpoint: "https://hub-b.example", driver: "codex" }]),
      ],
      [
        fallbackA,
        makePoolPres([{ id: "pool-codex-a", endpoint: "https://hub-a.example", driver: "codex" }]),
      ],
      [
        fallbackB,
        makePoolPres([{ id: "pool-codex-b", endpoint: "https://hub-b.example", driver: "codex" }]),
      ],
    ]);
    const presentationsAtom = Atom.make(presentations);
    const runtime = Atom.runtime(
      Layer.empty as unknown as Layer.Layer<EnvironmentRegistry.EnvironmentRegistry>,
    );
    const queries = createQuotaForecastQueries(runtime, presentationsAtom);
    const atomPrimaryA = queries.historyAtom(presentations, primaryA, QUERY_INPUT);
    const atomPrimaryB = queries.historyAtom(presentations, primaryB, QUERY_INPUT);
    const atomFallbackA = queries.historyAtom(presentations, fallbackA, QUERY_INPUT);
    const atomFallbackB = queries.historyAtom(presentations, fallbackB, QUERY_INPUT);
    const okSource = (id: string) => ({
      sourceId: UsageLimitSourceId.make(id),
      label: id,
      truncated: false,
      points: [{ ts: NOW_SECONDS - 60, accounts: [] }],
    });

    const unrelatedErrorRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(
          atomPrimaryA,
          AsyncResult.success({
            now: NOW_SECONDS,
            sources: [
              okSource("pool-codex-a"),
              {
                sourceId: UsageLimitSourceId.make("pool-claude-x"),
                label: "pool-claude-x",
                error: "upstream 502",
                truncated: false,
                points: [],
              },
            ],
          }),
        ),
        Atom.initialValue(
          atomFallbackA,
          AsyncResult.success({ now: NOW_SECONDS, sources: [okSource("pool-codex-a")] }),
        ),
      ],
    });
    try {
      unrelatedErrorRegistry.mount(atomPrimaryA);
      const entries = unrelatedErrorRegistry.get(
        queries.historyResultsAtom([primaryA], QUERY_INPUT, [fallbackA], "codex"),
      );
      expect(entries.map((e) => e.environmentId)).toEqual([primaryA]);
    } finally {
      unrelatedErrorRegistry.dispose();
    }

    const multiHubRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(atomPrimaryA, AsyncResult.failure(Cause.fail(new Error("A failed")))),
        Atom.initialValue(atomPrimaryB, AsyncResult.failure(Cause.fail(new Error("B failed")))),
        Atom.initialValue(
          atomFallbackA,
          AsyncResult.success({ now: NOW_SECONDS, sources: [okSource("pool-codex-a")] }),
        ),
        Atom.initialValue(
          atomFallbackB,
          AsyncResult.success({ now: NOW_SECONDS, sources: [okSource("pool-codex-b")] }),
        ),
      ],
    });
    try {
      multiHubRegistry.mount(atomPrimaryA);
      multiHubRegistry.mount(atomPrimaryB);
      multiHubRegistry.mount(atomFallbackA);
      multiHubRegistry.mount(atomFallbackB);
      const entries = multiHubRegistry.get(
        queries.historyResultsAtom(
          [primaryA, primaryB],
          QUERY_INPUT,
          [fallbackA, fallbackB],
          "codex",
        ),
      );
      expect(entries.map((e) => e.environmentId)).toEqual([
        primaryA,
        primaryB,
        fallbackA,
        fallbackB,
      ]);
    } finally {
      multiHubRegistry.dispose();
    }

    const offlineFallbackA = EnvironmentId.make("env-fallback-offline");
    const offlineFallbackPres = makePoolPres([
      { id: "pool-codex-a", endpoint: "https://hub-a.example", driver: "codex" },
    ]);
    const offlinePresentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      ...presentations,
      [
        offlineFallbackA,
        {
          ...offlineFallbackPres,
          connection: { ...offlineFallbackPres.connection, phase: "offline" },
        },
      ],
    ]);
    const offlineQueries = createQuotaForecastQueries(runtime, Atom.make(offlinePresentations));
    const offlinePrimaryAtom = offlineQueries.historyAtom(
      offlinePresentations,
      primaryA,
      QUERY_INPUT,
    );
    const offlineFallbackAtom = offlineQueries.historyAtom(
      offlinePresentations,
      offlineFallbackA,
      QUERY_INPUT,
    );
    const onlineFallbackAtom = offlineQueries.historyAtom(
      offlinePresentations,
      fallbackA,
      QUERY_INPUT,
    );
    const offlineFallbackRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(
          offlinePrimaryAtom,
          AsyncResult.failure(Cause.fail(new Error("Primary refresh failed")), {
            previousSuccess: Option.some(
              AsyncResult.success({ now: NOW_SECONDS - 60, sources: [okSource("pool-codex-a")] }),
            ),
          }),
        ),
        Atom.initialValue(
          offlineFallbackAtom,
          AsyncResult.success({ now: NOW_SECONDS - 1_200, sources: [okSource("pool-codex-a")] }),
        ),
        Atom.initialValue(
          onlineFallbackAtom,
          AsyncResult.success({ now: NOW_SECONDS, sources: [okSource("pool-codex-a")] }),
        ),
      ],
    });
    try {
      offlineFallbackRegistry.mount(offlinePrimaryAtom);
      offlineFallbackRegistry.mount(offlineFallbackAtom);
      offlineFallbackRegistry.mount(onlineFallbackAtom);
      const onlyOfflineEntries = offlineFallbackRegistry.get(
        offlineQueries.historyResultsAtom([primaryA], QUERY_INPUT, [offlineFallbackA], "codex"),
      );
      expect(onlyOfflineEntries.map((e) => e.environmentId)).toEqual([primaryA]);

      const skippedOfflineEntries = offlineFallbackRegistry.get(
        offlineQueries.historyResultsAtom(
          [primaryA],
          QUERY_INPUT,
          [offlineFallbackA, fallbackA],
          "codex",
        ),
      );
      expect(skippedOfflineEntries.map((e) => e.environmentId)).toEqual([primaryA, fallbackA]);
    } finally {
      offlineFallbackRegistry.dispose();
    }

    const fallbackA2 = EnvironmentId.make("env-fallback-a2");
    const refreshingPresentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      ...presentations,
      [
        fallbackA2,
        makePoolPres([{ id: "pool-codex-a", endpoint: "https://hub-a.example", driver: "codex" }]),
      ],
    ]);
    const refreshingQueries = createQuotaForecastQueries(
      runtime,
      Atom.make(refreshingPresentations),
    );
    const refreshingPrimaryAtom = refreshingQueries.historyAtom(
      refreshingPresentations,
      primaryA,
      QUERY_INPUT,
    );
    const refreshingFirstFallbackAtom = refreshingQueries.historyAtom(
      refreshingPresentations,
      fallbackA,
      QUERY_INPUT,
    );
    const refreshingSecondFallbackAtom = refreshingQueries.historyAtom(
      refreshingPresentations,
      fallbackA2,
      QUERY_INPUT,
    );
    const refreshingRegistry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(
          refreshingPrimaryAtom,
          AsyncResult.failure(Cause.fail(new Error("Primary failed"))),
        ),
        Atom.initialValue(
          refreshingFirstFallbackAtom,
          AsyncResult.success(
            {
              now: NOW_SECONDS - 60,
              sources: [
                {
                  sourceId: UsageLimitSourceId.make("pool-codex-a"),
                  label: "pool-codex-a",
                  error: "upstream 502",
                  truncated: false,
                  points: [],
                },
              ],
            },
            { waiting: true },
          ),
        ),
        Atom.initialValue(
          refreshingSecondFallbackAtom,
          AsyncResult.success({ now: NOW_SECONDS, sources: [okSource("pool-codex-a")] }),
        ),
      ],
    });
    try {
      refreshingRegistry.mount(refreshingPrimaryAtom);
      refreshingRegistry.mount(refreshingFirstFallbackAtom);
      refreshingRegistry.mount(refreshingSecondFallbackAtom);
      const entries = refreshingRegistry.get(
        refreshingQueries.historyResultsAtom(
          [primaryA],
          QUERY_INPUT,
          [fallbackA, fallbackA2],
          "codex",
        ),
      );
      expect(entries.map((e) => e.environmentId)).toEqual([primaryA, fallbackA, fallbackA2]);
    } finally {
      refreshingRegistry.dispose();
    }
  });

  it.effect(
    "retains persisted history up to half its lookback and sends force on manual refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const presentations = makePresentations({
          "pool-1": { kind: "pool", url: "http://pool-1.test", enabled: true },
        });
        const seenInputs: Array<{ readonly force?: boolean }> = [];
        const records = new Map<string, string>();
        const makeResult = (nowSec: number): GetQuotaForecastHistoryResult => ({
          now: nowSec,
          sources: [
            {
              sourceId: UsageLimitSourceId.make("pool-1"),
              label: "Pool 1",
              truncated: false,
              points: [{ ts: nowSec - 60, accounts: [] }],
            },
          ],
        });
        const shortInput = { lookbackSeconds: 18_000, stepSeconds: 60 } as const;

        const online = yield* makeHarness(
          (input) =>
            Effect.gen(function* () {
              seenInputs.push((input ?? {}) as { readonly force?: boolean });
              return makeResult((yield* Clock.currentTimeMillis) / 1000);
            }),
          records,
          "connected",
        );
        const registry = AtomRegistry.make();
        try {
          const longAtom = online.queries.historyAtom(presentations, ENV_ID, QUERY_INPUT);
          const shortAtom = online.queries.historyAtom(presentations, ENV_ID, shortInput);
          const unmountLong = registry.mount(longAtom);
          const unmountShort = registry.mount(shortAtom);
          try {
            yield* awaitAtomResult(registry, longAtom);
            yield* Queue.take(online.saved);
            yield* awaitAtomResult(registry, shortAtom);
            yield* Queue.take(online.saved);
            expect(seenInputs.every((entry) => entry.force !== true)).toBe(true);

            online.queries.refreshHistory(registry, presentations, ENV_ID);
            yield* Queue.take(online.saved);
            yield* Queue.take(online.saved);
            expect(seenInputs.slice(-2).every((entry) => entry.force === true)).toBe(true);
          } finally {
            unmountShort();
            unmountLong();
          }
        } finally {
          registry.dispose();
        }

        yield* TestClock.setTime(NOW_MS + 6 * 3_600_000);
        const offlineAfterSixHours = yield* makeHarness(
          () => Effect.die("unexpected RPC"),
          records,
          "offline",
        );
        const offlineSixRegistry = AtomRegistry.make();
        try {
          const restoredLong = yield* awaitAtomResult(
            offlineSixRegistry,
            offlineAfterSixHours.queries.historyAtom(presentations, ENV_ID, QUERY_INPUT),
          );
          expect(restoredLong.sources[0]?.points).toHaveLength(1);

          const expiredShortExit = yield* Effect.exit(
            awaitAtomResult(
              offlineSixRegistry,
              offlineAfterSixHours.queries.historyAtom(presentations, ENV_ID, shortInput),
            ),
          );
          expect(expiredShortExit._tag).toBe("Failure");
        } finally {
          offlineSixRegistry.dispose();
        }
      }),
  );

  it.effect(
    "only forces active history windows on manual refresh and skips covered pools on mixed machines",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const speakerEnv = EnvironmentId.make("env-a-speaker");
        const mixedEnv = ENV_ID;
        const makeMixedPresentations = (speakerCoversWholePool: boolean) =>
          new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
            [
              speakerEnv,
              {
                entry: { target: { _tag: "PrimaryConnectionTarget", label: "Speaker Env" } },
                connection: { phase: "connected" },
                serverConfig: {
                  providers: [],
                  usageLimitSources: [
                    {
                      id: UsageLimitSourceId.make("pool-shared"),
                      kind: "pool",
                      label: "Shared Pool",
                      endpoint: "http://pool-shared.test",
                      poolId: "pool-id-1",
                      coversWholePool: speakerCoversWholePool,
                      checkedAt: "2030-06-15T12:00:00.000Z",
                      accounts: [
                        {
                          id: "codex-1",
                          label: "codex-1",
                          driver: ProviderDriverKind.make("codex"),
                          usageLimits: { checkedAt: "2030-06-15T12:00:00.000Z", windows: [] },
                        },
                      ],
                    },
                  ],
                  settings: {
                    usageLimitSources: {
                      "pool-shared": {
                        kind: "pool",
                        url: "http://pool-shared.test",
                        enabled: true,
                      },
                    },
                  },
                },
                refusedRouteIds: [],
              } as unknown as EnvironmentPresentationWithProviders,
            ],
            [
              mixedEnv,
              {
                entry: { target: { _tag: "PrimaryConnectionTarget", label: "Mixed Env" } },
                connection: { phase: "connected" },
                serverConfig: {
                  providers: [],
                  usageLimitSources: [
                    {
                      id: UsageLimitSourceId.make("pool-dup"),
                      kind: "pool",
                      label: "Duplicate Pool",
                      endpoint: "http://pool-dup.test",
                      poolId: "pool-id-1",
                      checkedAt: "2030-06-15T12:00:00.000Z",
                      accounts: [],
                      error: "Pool unreachable",
                    },
                    {
                      id: UsageLimitSourceId.make("pool-separate"),
                      kind: "pool",
                      label: "Separate Pool",
                      endpoint: "http://pool-separate.test",
                      poolId: "pool-id-2",
                      checkedAt: "2030-06-15T12:00:00.000Z",
                      accounts: [
                        {
                          id: "claude-1",
                          label: "claude-1",
                          driver: ProviderDriverKind.make("claudeAgent"),
                          usageLimits: { checkedAt: "2030-06-15T12:00:00.000Z", windows: [] },
                        },
                      ],
                    },
                  ],
                  settings: {
                    usageLimitSources: {
                      "pool-dup": { kind: "pool", url: "http://pool-dup.test", enabled: true },
                      "pool-separate": {
                        kind: "pool",
                        url: "http://pool-separate.test",
                        enabled: true,
                      },
                    },
                  },
                },
                refusedRouteIds: [],
              } as unknown as EnvironmentPresentationWithProviders,
            ],
          ]);

        const seenInputs: Array<{
          readonly stepSeconds?: number;
          readonly force?: boolean;
          readonly skipSourceIds?: ReadonlyArray<string>;
        }> = [];
        const records = new Map<string, string>();
        const shortInput = { lookbackSeconds: 18_000, stepSeconds: 60 } as const;
        const online = yield* makeHarness(
          (input) =>
            Effect.gen(function* () {
              const typed = (input ?? {}) as {
                readonly stepSeconds?: number;
                readonly force?: boolean;
                readonly skipSourceIds?: ReadonlyArray<string>;
              };
              seenInputs.push(typed);
              const nowSec = (yield* Clock.currentTimeMillis) / 1000;
              const skipped = new Set(typed.skipSourceIds ?? []);
              const sources = [
                {
                  sourceId: UsageLimitSourceId.make("pool-whole"),
                  label: "Whole Pool",
                  truncated: false,
                  points: [{ ts: nowSec - 60, accounts: [] }],
                },
                {
                  sourceId: UsageLimitSourceId.make("pool-dup"),
                  label: "Duplicate Pool",
                  truncated: false,
                  points: [{ ts: nowSec - 60, accounts: [] }],
                },
                {
                  sourceId: UsageLimitSourceId.make("pool-separate"),
                  label: "Separate Pool",
                  truncated: false,
                  points: [{ ts: nowSec - 60, accounts: [] }],
                },
              ].filter(
                (source) =>
                  !skipped.has(source.sourceId) &&
                  (source.sourceId !== "pool-whole" ||
                    (skipped.has("pool-dup") && skipped.has("pool-separate"))),
              );
              return { now: nowSec, sources };
            }),
          records,
          "connected",
        );

        const coveredPresentations = makeMixedPresentations(true);
        const uncoveredPresentations = makeMixedPresentations(false);
        const registry = AtomRegistry.make();
        try {
          const uncoveredInitialAtom = online.queries.historyAtom(
            uncoveredPresentations,
            mixedEnv,
            shortInput,
          );
          yield* awaitAtomResult(registry, uncoveredInitialAtom);
          yield* Queue.take(online.saved);
          yield* Queue.take(online.saved);
          expect(seenInputs[0]?.skipSourceIds).toBeUndefined();

          yield* TestClock.setTime(NOW_MS + 2 * 3_600_000);
          const longAtom = online.queries.historyAtom(coveredPresentations, mixedEnv, QUERY_INPUT);
          const shortAtom = online.queries.historyAtom(coveredPresentations, mixedEnv, shortInput);
          const unmountLong = registry.mount(longAtom);
          const unmountShort = registry.mount(shortAtom);
          try {
            yield* awaitAtomResult(registry, longAtom);
            yield* Queue.take(online.saved);
            yield* awaitAtomResult(registry, shortAtom);
            yield* Queue.take(online.saved);
            expect(seenInputs.slice(1).map((entry) => entry.skipSourceIds)).toEqual([
              ["pool-dup"],
              ["pool-dup"],
            ]);

            unmountShort();
            yield* Effect.yieldNow;
            expect(registry.getNodes().get(shortAtom)?.listeners.size ?? 0).toBe(0);
            expect(registry.getNodes().get(longAtom)?.listeners.size ?? 0).toBe(1);
            online.queries.refreshHistory(registry, coveredPresentations, mixedEnv);
            yield* Queue.take(online.saved);
            expect(
              seenInputs.slice(1).map(({ stepSeconds, force, skipSourceIds }) => ({
                stepSeconds,
                force,
                skipSourceIds,
              })),
            ).toEqual([
              {
                stepSeconds: QUERY_INPUT.stepSeconds,
                force: undefined,
                skipSourceIds: ["pool-dup"],
              },
              {
                stepSeconds: shortInput.stepSeconds,
                force: undefined,
                skipSourceIds: ["pool-dup"],
              },
              { stepSeconds: QUERY_INPUT.stepSeconds, force: true, skipSourceIds: ["pool-dup"] },
            ]);

            yield* awaitAtomResult(registry, shortAtom);
            yield* Queue.take(online.saved);
            expect(seenInputs).toHaveLength(5);
            expect(seenInputs[4]?.stepSeconds).toBe(shortInput.stepSeconds);
            expect(seenInputs[4]?.force).toBeUndefined();
            expect(seenInputs[4]?.skipSourceIds).toEqual(["pool-dup"]);
          } finally {
            unmountLong();
          }

          const offlineWhileBothFresh = yield* makeHarness(
            () => Effect.die("unexpected RPC"),
            records,
            "offline",
          );
          const offlineFreshRegistry = AtomRegistry.make();
          try {
            const restoredBoth = yield* awaitAtomResult(
              offlineFreshRegistry,
              offlineWhileBothFresh.queries.historyAtom(
                uncoveredPresentations,
                mixedEnv,
                shortInput,
              ),
            );
            expect(restoredBoth.sources.map((source) => source.sourceId)).toEqual([
              "pool-dup",
              "pool-separate",
            ]);
          } finally {
            offlineFreshRegistry.dispose();
          }

          yield* TestClock.setTime(NOW_MS + 3 * 3_600_000);
          const offlineAfterDupExpired = yield* makeHarness(
            () => Effect.die("unexpected RPC"),
            records,
            "offline",
          );
          const offlineExpiredRegistry = AtomRegistry.make();
          try {
            const restoredSeparateOnly = yield* awaitAtomResult(
              offlineExpiredRegistry,
              offlineAfterDupExpired.queries.historyAtom(
                uncoveredPresentations,
                mixedEnv,
                shortInput,
              ),
            );
            expect(restoredSeparateOnly.sources.map((source) => source.sourceId)).toEqual([
              "pool-separate",
            ]);
          } finally {
            offlineExpiredRegistry.dispose();
          }

          const scopedPresentationsAtom = Atom.make(coveredPresentations);
          const scopedQueries = createQuotaForecastQueries(online.runtime, scopedPresentationsAtom);
          const scopedAtom = scopedQueries.historyResultsAtom(
            [mixedEnv],
            QUERY_INPUT,
            [],
            "claudeAgent",
            { environmentIds: [speakerEnv, mixedEnv] },
          );
          const unmountScoped = registry.mount(scopedAtom);
          try {
            yield* Queue.take(online.saved);
            expect(seenInputs[5]?.skipSourceIds).toEqual(["pool-dup"]);
          } finally {
            unmountScoped();
          }

          const sameEnvCoveringPresentations = new Map<
            EnvironmentId,
            EnvironmentPresentationWithProviders
          >([
            [
              mixedEnv,
              {
                ...coveredPresentations.get(mixedEnv)!,
                serverConfig: {
                  ...coveredPresentations.get(mixedEnv)!.serverConfig!,
                  usageLimitSources: [
                    {
                      id: UsageLimitSourceId.make("pool-whole"),
                      kind: "pool",
                      label: "Whole Pool",
                      endpoint: "http://pool-whole.test",
                      poolId: "pool-id-1",
                      coversWholePool: true,
                      checkedAt: "2030-06-15T12:00:00.000Z",
                      accounts: [],
                    },
                    ...coveredPresentations.get(mixedEnv)!.serverConfig!.usageLimitSources!,
                  ],
                },
              } as unknown as EnvironmentPresentationWithProviders,
            ],
          ]);
          const sourceScopedQueries = createQuotaForecastQueries(
            online.runtime,
            Atom.make(sameEnvCoveringPresentations),
          );
          const sourceScopedAtom = sourceScopedQueries.historyResultsAtom(
            [mixedEnv],
            QUERY_INPUT,
            [],
            undefined,
            {
              environmentIds: [mixedEnv],
              sourceIds: [UsageLimitSourceId.make("pool-dup")],
            },
          );
          const unmountSourceScoped = registry.mount(sourceScopedAtom);
          try {
            yield* Queue.take(online.saved);
            expect(seenInputs[6]?.skipSourceIds).toEqual(["pool-separate", "pool-whole"]);

            sourceScopedQueries.refreshHistory(registry, sameEnvCoveringPresentations, mixedEnv);
            yield* Queue.take(online.saved);
            expect(seenInputs[7]).toMatchObject({
              force: true,
              skipSourceIds: ["pool-separate", "pool-whole"],
            });
          } finally {
            unmountSourceScoped();
          }

          const wholeScopedAtom = sourceScopedQueries.historyResultsAtom(
            [mixedEnv],
            QUERY_INPUT,
            [],
            undefined,
            {
              environmentIds: [mixedEnv],
              sourceIds: [UsageLimitSourceId.make("pool-whole")],
            },
          );
          const unmountWholeScoped = registry.mount(wholeScopedAtom);
          try {
            yield* Queue.take(online.saved);
            expect(seenInputs[8]?.skipSourceIds).toEqual(["pool-dup", "pool-separate"]);
          } finally {
            unmountWholeScoped();
          }
        } finally {
          registry.dispose();
        }

        const staleOverrideRecords = new Map<string, string>();
        let responseNow = NOW_SECONDS + 300;
        let responsePoints = 2;
        const monotonicHarness = yield* makeHarness(
          () =>
            Effect.sync(() => ({
              now: responseNow,
              sources: [
                {
                  sourceId: UsageLimitSourceId.make("pool-separate"),
                  label: "Separate Pool",
                  truncated: false,
                  points: Array.from({ length: responsePoints }, (_, index) => ({
                    ts: responseNow - (index + 1) * 60,
                    accounts: [],
                  })),
                },
              ],
            })),
          staleOverrideRecords,
          "connected",
        );
        const monotonicRegistry = AtomRegistry.make();
        try {
          yield* TestClock.setTime((NOW_SECONDS + 300) * 1000);
          const newerAtom = monotonicHarness.queries.historyAtom(
            coveredPresentations,
            mixedEnv,
            QUERY_INPUT,
          );
          yield* awaitAtomResult(monotonicRegistry, newerAtom);
          yield* Queue.take(monotonicHarness.saved);

          responseNow = NOW_SECONDS + 100;
          responsePoints = 1;
          const olderAtom = monotonicHarness.queries.historyAtom(
            uncoveredPresentations,
            mixedEnv,
            QUERY_INPUT,
          );
          yield* awaitAtomResult(monotonicRegistry, olderAtom);
          yield* Effect.yieldNow;
        } finally {
          monotonicRegistry.dispose();
        }

        const offlineMonotonic = yield* makeHarness(
          () => Effect.die("unexpected RPC"),
          staleOverrideRecords,
          "offline",
        );
        const offlineMonotonicRegistry = AtomRegistry.make();
        try {
          const restored = yield* awaitAtomResult(
            offlineMonotonicRegistry,
            offlineMonotonic.queries.historyAtom(uncoveredPresentations, mixedEnv, QUERY_INPUT),
          );
          expect(restored.now).toBe(NOW_SECONDS + 300);
          expect(restored.sources[0]?.points).toHaveLength(2);
        } finally {
          offlineMonotonicRegistry.dispose();
        }
      }),
  );
});
