import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
  QUOTA_FORECAST_WS_METHODS,
  QuotaForecastHistorySource,
  type QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { hubIdentity, limitSourceFilter } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import { errorDisplayMessage } from "../../errors/translatable.ts";
import { request } from "../../rpc/client.ts";
import type { EnvironmentPresentationWithProviders } from "../../state/presentation.ts";
import { persistQuery, type QueryPersistence } from "../../state/queryPersistence.ts";
import { createEnvironmentQueryAtomFamily, queryPersistenceKey } from "../../state/runtime.ts";

const HISTORY_QUERY_LABEL = "environment-data:quota-forecast:history";

const HISTORY_STALE_TIME_MS = 60_000;
const BUDGETS_STALE_TIME_MS = 5 * 60_000;
const GLOBAL_RESETS_STALE_TIME_MS = 5 * 60_000;
const GLOBAL_RESETS_REFRESH_INTERVAL_MS = 10 * 60_000;
const IDLE_TTL_MS = 30 * 60_000;
const REFRESH_INTERVAL_MS = 5 * 60_000;
const PERSIST_MAX_AGE_SECONDS = 24 * 60 * 60;
const HISTORY_LIMIT = 2_000;

export interface QuotaForecastHistoryQueryKey {
  readonly lookbackSeconds: number;
  readonly stepSeconds: number;
}

export interface QuotaForecastHistoryEntry {
  readonly environmentId: EnvironmentId;
  readonly data: GetQuotaForecastHistoryResult | null;
  readonly error: string | null;
}

export interface QuotaForecastHistoryResultEntry {
  readonly environmentId: EnvironmentId;
  readonly result: AsyncResult.AsyncResult<GetQuotaForecastHistoryResult, unknown>;
}

export interface QuotaForecastBudgetEntry {
  readonly environmentId: EnvironmentId;
  readonly budget: QuotaForecastBudgetSnapshot;
}

export interface QuotaForecastBudgets {
  /** The connected environments; a disconnected one still contributes the budgets it last sent. */
  readonly envIds: ReadonlyArray<EnvironmentId>;
  readonly budgets: ReadonlyArray<QuotaForecastBudgetEntry>;
  readonly loading: boolean;
}

function persistRecent<A extends { readonly now: number }, I, Input = unknown>(
  schema: Schema.Codec<A, I>,
  isComplete: (value: A) => boolean,
  maxAgeSecondsForInput: (input: Input | undefined) => number = () => PERSIST_MAX_AGE_SECONDS,
): QueryPersistence<A, Input> {
  const base = persistQuery(schema);
  return {
    load: Effect.fn("quotaForecastPersistence.load")(function* (environmentId, key, input) {
      const stored = yield* base.load(environmentId, key);
      const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
      const maxAgeSeconds = maxAgeSecondsForInput(input);
      return Option.filter(stored, (value) => Math.abs(nowSeconds - value.now) <= maxAgeSeconds);
    }),
    save: (environmentId, key, value) =>
      isComplete(value) ? base.save(environmentId, key, value) : Effect.void,
  };
}

interface HistoryQueryAtomInput extends QuotaForecastHistoryQueryKey {
  readonly poolSources: ReadonlyArray<string>;
  readonly skipSourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]>;
}

const PersistedHistorySourceEntry = Schema.Struct({
  now: Schema.Number,
  source: QuotaForecastHistorySource,
});
type PersistedHistorySourceEntry = typeof PersistedHistorySourceEntry.Type;

const PersistedHistoryEnvelope = Schema.Struct({
  version: Schema.Literal(2),
  now: Schema.Number,
  entries: Schema.Array(PersistedHistorySourceEntry),
});

const PersistedHistoryPayload = Schema.Union([
  PersistedHistoryEnvelope,
  GetQuotaForecastHistoryResult,
]);

function historyPersistenceKey(key: string, input: HistoryQueryAtomInput | undefined): string {
  return input?.skipSourceIds?.length
    ? queryPersistenceKey(HISTORY_QUERY_LABEL, {
        lookbackSeconds: input.lookbackSeconds,
        stepSeconds: input.stepSeconds,
        poolSources: input.poolSources,
      })
    : key;
}

function decodePersistedEntries(payload: typeof PersistedHistoryPayload.Type): {
  readonly now: number;
  readonly entries: ReadonlyArray<PersistedHistorySourceEntry>;
} {
  return "version" in payload
    ? { now: payload.now, entries: payload.entries }
    : {
        now: payload.now,
        entries: payload.sources.map((source) => ({ now: payload.now, source })),
      };
}

function persistHistory(): QueryPersistence<GetQuotaForecastHistoryResult, HistoryQueryAtomInput> {
  const base = persistQuery(PersistedHistoryPayload);
  const maxAgeFor = (input: HistoryQueryAtomInput | undefined) =>
    input === undefined
      ? PERSIST_MAX_AGE_SECONDS
      : Math.min(PERSIST_MAX_AGE_SECONDS, Math.floor(input.lookbackSeconds / 2));
  return {
    load: Effect.fn("quotaForecastPersistence.load")(function* (environmentId, key, input) {
      const stored = yield* base.load(environmentId, historyPersistenceKey(key, input));
      if (Option.isNone(stored)) return Option.none();
      const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
      const maxAgeSeconds = maxAgeFor(input);
      const { now, entries } = decodePersistedEntries(stored.value);
      if (entries.length === 0) {
        return Math.abs(nowSeconds - now) <= maxAgeSeconds
          ? Option.some({ now, sources: [] })
          : Option.none();
      }
      const fresh = entries.filter((entry) => Math.abs(nowSeconds - entry.now) <= maxAgeSeconds);
      if (fresh.length === 0) return Option.none();
      return Option.some({
        now: Math.min(...fresh.map((entry) => entry.now)),
        sources: fresh.map((entry) => entry.source),
      });
    }),
    save: Effect.fn("quotaForecastPersistence.save")(function* (environmentId, key, value, input) {
      if (!value.sources.every((source) => source.error === undefined)) return;
      const storageKey = historyPersistenceKey(key, input);
      const nextEntries: Array<PersistedHistorySourceEntry> = value.sources.map((source) => ({
        now: value.now,
        source,
      }));
      if (input?.skipSourceIds?.length) {
        const skipped = new Set<string>(input.skipSourceIds);
        const returned = new Set<string>(value.sources.map((source) => source.sourceId));
        const maxAgeSeconds = maxAgeFor(input);
        const existing = yield* base.load(environmentId, storageKey);
        if (Option.isSome(existing)) {
          for (const entry of decodePersistedEntries(existing.value).entries) {
            const id = entry.source.sourceId;
            if (
              skipped.has(id) &&
              !returned.has(id) &&
              Math.abs(value.now - entry.now) <= maxAgeSeconds
            ) {
              returned.add(id);
              nextEntries.push(entry);
            }
          }
        }
      }
      yield* base.save(environmentId, storageKey, {
        version: 2,
        now: value.now,
        entries: nextEntries,
      });
    }),
  };
}

export function poolSourceMatchesDriver(
  snapshot: UsageLimitSourceSnapshot | undefined,
  driver?: string,
): boolean {
  return (
    driver === undefined ||
    snapshot === undefined ||
    snapshot.accounts.length === 0 ||
    snapshot.accounts.some((account) => account.driver === driver)
  );
}

export function poolSourceIdentity(
  environmentId: EnvironmentId,
  presentation: EnvironmentPresentationWithProviders | undefined,
  sourceId: UsageLimitSourceSnapshot["id"],
): {
  readonly identity: string;
  readonly snapshot: UsageLimitSourceSnapshot | undefined;
} {
  const snapshot = presentation?.serverConfig?.usageLimitSources?.find(
    (source) => source.kind === "pool" && source.id === sourceId,
  );
  return {
    identity: hubIdentity(environmentId, snapshot ?? { id: sourceId }),
    snapshot,
  };
}

export function environmentPoolSourceIds(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
  environmentId: EnvironmentId,
  driver?: string,
): ReadonlyArray<UsageLimitSourceSnapshot["id"]> {
  const serverConfig = presentations.get(environmentId)?.serverConfig;
  if (!serverConfig) return [];
  const isSelected = limitSourceFilter(presentations);
  const ids = new Set<UsageLimitSourceSnapshot["id"]>();
  for (const source of serverConfig.usageLimitSources ?? []) {
    if (source.kind === "pool" && isSelected(source) && poolSourceMatchesDriver(source, driver)) {
      ids.add(source.id);
    }
  }
  for (const [id, config] of Object.entries(serverConfig.settings?.usageLimitSources ?? {})) {
    if (!config.enabled || config.kind !== "pool") continue;
    const sourceId = id as UsageLimitSourceSnapshot["id"];
    const snapshot = serverConfig.usageLimitSources?.find((source) => source.id === sourceId);
    if (isSelected(snapshot) && poolSourceMatchesDriver(snapshot, driver)) {
      ids.add(sourceId);
    }
  }
  return [...ids];
}

function isAtomObserved(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>): boolean {
  const root = registry.getNodes().get(atom);
  if (root === undefined || root.currentState() === "removed") return false;
  const stack: Array<AtomRegistry.Node<unknown>> = [root];
  const seen = new Set<AtomRegistry.Node<unknown>>();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.listeners.size > 0) return true;
    for (const child of node.children) stack.push(child);
  }
  return false;
}

export function createQuotaForecastQueries<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>,
) {
  const forcedHistoryRefreshKeys = new Set<string>();
  const forcedBudgetRefreshEnvs = new Set<EnvironmentId>();
  const forcedGlobalResetsEnvs = new Set<EnvironmentId>();
  const trackedHistoryQueries = new Map<
    string,
    { readonly environmentId: EnvironmentId; readonly input: HistoryQueryAtomInput }
  >();

  const historyForceKey = (environmentId: EnvironmentId, input: HistoryQueryAtomInput) =>
    `${environmentId}\0${input.lookbackSeconds}\0${input.stepSeconds}\0${(input.skipSourceIds ?? []).join("\u001f")}\0${input.poolSources.join("\u001f")}`;

  const historyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: HISTORY_QUERY_LABEL,
    persistence: persistHistory(),
    staleTimeMs: HISTORY_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastHistory.execute")(function* (input: HistoryQueryAtomInput) {
      const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const force = forcedHistoryRefreshKeys.delete(historyForceKey(target.environmentId, input));
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      return yield* request(QUOTA_FORECAST_WS_METHODS.getHistory, {
        since: nowSeconds - input.lookbackSeconds,
        until: nowSeconds + 60,
        stepSeconds: input.stepSeconds,
        limit: HISTORY_LIMIT,
        ...(input.skipSourceIds?.length ? { skipSourceIds: input.skipSourceIds } : {}),
        ...(force ? { force: true } : {}),
      });
    }),
  });

  const historyQueryInput = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
    environmentId: EnvironmentId,
    input: QuotaForecastHistoryQueryKey,
    skipCovered = true,
  ): HistoryQueryAtomInput => {
    const skipSourceIds = skipCovered
      ? (() => {
          const isSelected = limitSourceFilter(presentations);
          return (presentations.get(environmentId)?.serverConfig?.usageLimitSources ?? [])
            .filter((source) => source.kind === "pool" && !isSelected(source))
            .map((source) => source.id)
            .sort();
        })()
      : [];
    const poolSources = Object.entries(
      presentations.get(environmentId)?.serverConfig?.settings?.usageLimitSources ?? {},
    )
      .filter(([, s]) => s.enabled && s.kind === "pool")
      .map(([id, s]) => JSON.stringify([id, s.url]))
      .sort();
    return {
      ...input,
      poolSources,
      ...(skipSourceIds.length > 0 ? { skipSourceIds } : {}),
    };
  };

  const historyAtom = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
    environmentId: EnvironmentId,
    input: QuotaForecastHistoryQueryKey,
    skipCovered = true,
  ) => {
    const queryInput = historyQueryInput(presentations, environmentId, input, skipCovered);
    trackedHistoryQueries.set(historyForceKey(environmentId, queryInput), {
      environmentId,
      input: queryInput,
    });
    return historyQueryAtom({ environmentId, input: queryInput });
  };

  const historyResultsForKeyAtom = Atom.family((key: string) => {
    const parsed = JSON.parse(key) as {
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly fallbackEnvironmentIds: ReadonlyArray<EnvironmentId>;
      readonly input: QuotaForecastHistoryQueryKey;
      readonly driver?: string | undefined;
      readonly coverageEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
    };
    return Atom.make((get): ReadonlyArray<QuotaForecastHistoryResultEntry> => {
      const skipCovered = parsed.coverageEnvironmentIds !== undefined;
      const asked = new Set([
        ...parsed.environmentIds,
        ...parsed.fallbackEnvironmentIds,
        ...(parsed.coverageEnvironmentIds ?? []),
      ]);
      const presentations = new Map(
        [...get(presentationsAtom)].filter(([environmentId]) => asked.has(environmentId)),
      );
      const primary = parsed.environmentIds.map((environmentId) => ({
        environmentId,
        result: get(historyAtom(presentations, environmentId, parsed.input, skipCovered)),
      }));
      if (parsed.fallbackEnvironmentIds.length === 0) return primary;

      const coveredHubs = new Set<string>();
      const missingHubs = new Set<string>();
      let needsOpaqueFallback = false;

      const expectedHubsFor = (environmentId: EnvironmentId): ReadonlyArray<string> =>
        environmentPoolSourceIds(presentations, environmentId, parsed.driver).map(
          (sourceId) =>
            poolSourceIdentity(environmentId, presentations.get(environmentId), sourceId).identity,
        );

      for (const { environmentId, result } of primary) {
        const presentation = presentations.get(environmentId);
        const expectedHubs = expectedHubsFor(environmentId);
        if (result._tag === "Failure") {
          if (expectedHubs.length === 0) {
            needsOpaqueFallback = true;
          } else {
            for (const hub of expectedHubs) {
              if (!coveredHubs.has(hub)) missingHubs.add(hub);
            }
          }
          continue;
        }
        if (result._tag !== "Success") continue;
        for (const source of result.value.sources) {
          const { identity, snapshot } = poolSourceIdentity(
            environmentId,
            presentation,
            source.sourceId,
          );
          if (!poolSourceMatchesDriver(snapshot, parsed.driver)) continue;
          if (source.error !== undefined && source.points.length === 0) {
            if (!coveredHubs.has(identity)) missingHubs.add(identity);
          } else {
            coveredHubs.add(identity);
            missingHubs.delete(identity);
          }
        }
        if (expectedHubs.length === 0) {
          if (result.value.sources.length === 0) needsOpaqueFallback = true;
        } else {
          for (const hub of expectedHubs) {
            if (!coveredHubs.has(hub)) missingHubs.add(hub);
          }
        }
      }

      if (missingHubs.size === 0 && !needsOpaqueFallback) return primary;

      const entries = [...primary];
      for (const environmentId of parsed.fallbackEnvironmentIds) {
        const presentation = presentations.get(environmentId);
        if (presentation?.connection.phase !== "connected") continue;
        const fallbackHubs = expectedHubsFor(environmentId);
        if (
          !needsOpaqueFallback &&
          fallbackHubs.length > 0 &&
          !fallbackHubs.some((hub) => missingHubs.has(hub))
        ) {
          continue;
        }
        const result = get(historyAtom(presentations, environmentId, parsed.input, skipCovered));
        entries.push({ environmentId, result });
        if (result._tag === "Initial") {
          for (const hub of fallbackHubs) missingHubs.delete(hub);
          if (fallbackHubs.length === 0) needsOpaqueFallback = false;
        } else if (result._tag === "Success") {
          for (const source of result.value.sources) {
            const { identity, snapshot } = poolSourceIdentity(
              environmentId,
              presentation,
              source.sourceId,
            );
            if (!poolSourceMatchesDriver(snapshot, parsed.driver)) continue;
            if (source.error === undefined || source.points.length > 0) {
              coveredHubs.add(identity);
              missingHubs.delete(identity);
              needsOpaqueFallback = false;
            }
          }
        }
        if (missingHubs.size === 0 && !needsOpaqueFallback) break;
      }
      return entries;
    }).pipe(Atom.withLabel(`quota-forecast:history-results:${key}`));
  });

  const historyResultsAtom = (
    environmentIds: ReadonlyArray<EnvironmentId>,
    input: QuotaForecastHistoryQueryKey,
    fallbackEnvironmentIds: ReadonlyArray<EnvironmentId> = [],
    driver?: string,
    coverageEnvironmentIds?: ReadonlyArray<EnvironmentId>,
  ) =>
    historyResultsForKeyAtom(
      JSON.stringify({
        environmentIds,
        fallbackEnvironmentIds,
        input,
        driver,
        ...(coverageEnvironmentIds !== undefined ? { coverageEnvironmentIds } : {}),
      }),
    );

  const historiesForKeyAtom = Atom.family((key: string) =>
    Atom.map(historyResultsForKeyAtom(key), (entries): ReadonlyArray<QuotaForecastHistoryEntry> =>
      entries.map(({ environmentId, result }) => ({
        environmentId,
        data: AsyncResult.getOrElse(result, () => null),
        error:
          result._tag === "Failure"
            ? (errorDisplayMessage(Cause.squash(result.cause)) ?? "The environment request failed.")
            : null,
      })),
    ).pipe(Atom.withLabel(`quota-forecast:histories:${key}`)),
  );

  const historiesAtom = (
    environmentIds: ReadonlyArray<EnvironmentId>,
    input: QuotaForecastHistoryQueryKey,
    fallbackEnvironmentIds: ReadonlyArray<EnvironmentId> = [],
    driver?: string,
    coverageEnvironmentIds?: ReadonlyArray<EnvironmentId>,
  ) =>
    historiesForKeyAtom(
      JSON.stringify({
        environmentIds,
        fallbackEnvironmentIds,
        input,
        driver,
        ...(coverageEnvironmentIds !== undefined ? { coverageEnvironmentIds } : {}),
      }),
    );

  const refreshHistoryAtom = Atom.fnSync(
    (
      target: {
        readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>;
        readonly environmentId: EnvironmentId | null;
      },
      get,
    ) => {
      if (
        target.environmentId === null ||
        target.presentations.get(target.environmentId)?.connection.phase !== "connected"
      ) {
        return;
      }
      for (const [forceKey, tracked] of trackedHistoryQueries) {
        if (tracked.environmentId !== target.environmentId) continue;
        const atom = historyQueryAtom({
          environmentId: tracked.environmentId,
          input: tracked.input,
        });
        if (!isAtomObserved(get.registry, atom)) {
          trackedHistoryQueries.delete(forceKey);
          continue;
        }
        forcedHistoryRefreshKeys.add(forceKey);
        get.refresh(atom);
      }
    },
  );

  const refreshHistory = (
    registry: AtomRegistry.AtomRegistry,
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
    environmentId: EnvironmentId | null,
  ) => {
    registry.set(refreshHistoryAtom, { presentations, environmentId });
  };

  const environmentBudgetsAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:quota-forecast:budgets",
    persistence: persistRecent(GetQuotaForecastBudgetsResult, (value) =>
      value.budgets.every((budget) => budget.error === undefined),
    ),
    staleTimeMs: BUDGETS_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastBudgets.execute")(function* (environmentId: EnvironmentId) {
      const force = forcedBudgetRefreshEnvs.delete(environmentId);
      return yield* request(QUOTA_FORECAST_WS_METHODS.getBudgets, force ? { force: true } : {});
    }),
  });

  const budgetsForKeyAtom = Atom.family((selectionKey: string | null) => {
    const allowed =
      selectionKey === null
        ? null
        : new Set(JSON.parse(selectionKey) as ReadonlyArray<EnvironmentId>);
    return Atom.make((get): QuotaForecastBudgets => {
      const envIds: EnvironmentId[] = [];
      const disconnected: EnvironmentId[] = [];
      let loading = false;
      for (const [environmentId, presentation] of get(presentationsAtom)) {
        if (allowed !== null && !allowed.has(environmentId)) continue;
        const { phase } = presentation.connection;
        loading ||=
          phase === "connecting" || (phase === "connected" && presentation.serverConfig === null);
        if (presentation.serverConfig === null) continue;
        (phase === "connected" ? envIds : disconnected).push(environmentId);
      }
      const budgets: QuotaForecastBudgetEntry[] = [];
      for (const environmentId of [...envIds, ...disconnected]) {
        const result = get(environmentBudgetsAtom({ environmentId, input: environmentId }));
        const data = AsyncResult.getOrElse(result, () => null);
        if (data === null) {
          loading ||= envIds.includes(environmentId) && result.waiting && result._tag !== "Failure";
          continue;
        }
        const seen = new Set<string>();
        for (const budget of data.budgets) {
          if (seen.has(budget.id)) continue;
          seen.add(budget.id);
          budgets.push({ environmentId, budget });
        }
      }
      return { envIds, budgets, loading };
    }).pipe(Atom.withLabel(`quota-forecast:budgets:${selectionKey ?? "all"}`));
  });

  const budgetsAtomFor = (selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null) =>
    budgetsForKeyAtom(
      selectedEnvironmentIds === null ? null : JSON.stringify([...selectedEnvironmentIds].sort()),
    );

  const budgetsAtom = budgetsAtomFor(null);

  const refreshBudgetsAtom = Atom.fnSync(
    (selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null, get) => {
      for (const environmentId of get(budgetsAtomFor(selectedEnvironmentIds)).envIds) {
        const atom = environmentBudgetsAtom({ environmentId, input: environmentId });
        if (!isAtomObserved(get.registry, atom)) continue;
        forcedBudgetRefreshEnvs.add(environmentId);
        get.refresh(atom);
      }
    },
  );

  const refreshBudgets = (
    registry: AtomRegistry.AtomRegistry,
    selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  ) => {
    registry.set(refreshBudgetsAtom, selectedEnvironmentIds);
  };

  const environmentGlobalResetsAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:quota-forecast:global-resets",
    persistence: persistRecent(GetQuotaGlobalResetsResult, () => true),
    staleTimeMs: GLOBAL_RESETS_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: GLOBAL_RESETS_REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastGlobalResets.execute")(function* (
      environmentId: EnvironmentId,
    ) {
      const force = forcedGlobalResetsEnvs.delete(environmentId);
      return yield* request(
        QUOTA_FORECAST_WS_METHODS.getGlobalResets,
        force ? { force: true } : {},
      );
    }),
  });

  const globalResetsAtom = (environmentId: EnvironmentId) =>
    environmentGlobalResetsAtom({ environmentId, input: environmentId });

  const refreshGlobalResetsAtom = Atom.fnSync((environmentId: EnvironmentId | null, get) => {
    if (environmentId === null) return;
    const atom = globalResetsAtom(environmentId);
    if (!isAtomObserved(get.registry, atom)) return;
    forcedGlobalResetsEnvs.add(environmentId);
    get.refresh(atom);
  });

  const refreshGlobalResets = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId | null,
  ) => {
    registry.set(refreshGlobalResetsAtom, environmentId);
  };

  return {
    historyAtom,
    historyResultsAtom,
    historiesAtom,
    refreshHistory,
    refreshHistoryAtom,
    environmentBudgetsAtom,
    budgetsAtom,
    budgetsAtomFor,
    refreshBudgets,
    refreshBudgetsAtom,
    globalResetsAtom,
    refreshGlobalResets,
    refreshGlobalResetsAtom,
  };
}
