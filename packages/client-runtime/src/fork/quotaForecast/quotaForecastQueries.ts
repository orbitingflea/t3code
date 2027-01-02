import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
  QUOTA_FORECAST_WS_METHODS,
  type QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { hubIdentity, limitSourceFilter } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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

export interface QuotaForecastHistoryScope {
  readonly environmentIds?: ReadonlyArray<EnvironmentId> | undefined;
  readonly sourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]> | undefined;
}

interface QuotaForecastHistoryAtomInput extends QuotaForecastHistoryQueryKey {
  readonly poolSources: ReadonlyArray<string>;
  readonly skipSourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]> | undefined;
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

function parsePoolSourceEntries(
  poolSources: ReadonlyArray<string>,
): ReadonlyArray<readonly [UsageLimitSourceSnapshot["id"], string]> {
  return poolSources.map(
    (entry) => JSON.parse(entry) as readonly [UsageLimitSourceSnapshot["id"], string],
  );
}

function historySourceStorageKey(
  input: QuotaForecastHistoryQueryKey,
  sourceId: UsageLimitSourceSnapshot["id"],
  url: string,
): string {
  return queryPersistenceKey(HISTORY_QUERY_LABEL, {
    lookbackSeconds: input.lookbackSeconds,
    stepSeconds: input.stepSeconds,
    source: [sourceId, url],
  });
}

function persistHistoryBySource(): QueryPersistence<
  GetQuotaForecastHistoryResult,
  QuotaForecastHistoryAtomInput
> {
  const base = persistQuery(GetQuotaForecastHistoryResult);
  const latestSavedNow = new Map<string, number>();
  const saveLanes = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();
  const withSaveLane = <A, E, R>(laneKey: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const lane = saveLanes.get(laneKey) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        saveLanes.set(laneKey, lane);
        lane.users += 1;
        return lane;
      }),
      (lane) => lane.semaphore.withPermit(effect),
      (lane) =>
        Effect.sync(() => {
          lane.users -= 1;
          if (lane.users === 0 && saveLanes.get(laneKey) === lane) {
            saveLanes.delete(laneKey);
          }
        }),
    );
  const maxAgeSecondsFor = (input: QuotaForecastHistoryAtomInput | undefined) =>
    input === undefined
      ? PERSIST_MAX_AGE_SECONDS
      : Math.min(PERSIST_MAX_AGE_SECONDS, Math.floor(input.lookbackSeconds / 2));
  const noteObservedNow = (laneKey: string, now: number) => {
    const prev = latestSavedNow.get(laneKey);
    if (prev === undefined || now > prev) latestSavedNow.set(laneKey, now);
  };
  const saveIfNotOlder = (
    environmentId: EnvironmentId,
    storageKey: string,
    payload: GetQuotaForecastHistoryResult,
  ) => {
    const laneKey = `${environmentId}\0${storageKey}`;
    return withSaveLane(
      laneKey,
      Effect.gen(function* () {
        const prevNow = latestSavedNow.get(laneKey);
        if (prevNow !== undefined && payload.now < prevNow) return;
        yield* base.save(environmentId, storageKey, payload);
        noteObservedNow(laneKey, payload.now);
      }),
    );
  };
  return {
    load: Effect.fn("quotaForecastHistoryPersistence.load")(function* (environmentId, key, input) {
      const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
      const maxAgeSeconds = maxAgeSecondsFor(input);
      const entries = input ? parsePoolSourceEntries(input.poolSources) : [];
      if (input === undefined || entries.length === 0) {
        if (input?.skipSourceIds && input.skipSourceIds.length > 0) return Option.none();
        const stored = yield* base.load(environmentId, key);
        const recent = Option.filter(
          stored,
          (value) => Math.abs(nowSeconds - value.now) <= maxAgeSeconds,
        );
        if (Option.isSome(recent)) noteObservedNow(`${environmentId}\0${key}`, recent.value.now);
        return recent;
      }
      const skipped = new Set(input.skipSourceIds ?? []);
      const wanted = entries.filter(([id]) => !skipped.has(id));
      const loaded = yield* Effect.forEach(
        wanted,
        ([id, url]) => {
          const storageKey = historySourceStorageKey(input, id, url);
          return base
            .load(environmentId, storageKey)
            .pipe(Effect.map((item) => ({ storageKey, item })));
        },
        { concurrency: "unbounded" },
      );
      let latestNow = Number.NEGATIVE_INFINITY;
      const sources: Array<GetQuotaForecastHistoryResult["sources"][number]> = [];
      for (const { storageKey, item } of loaded) {
        if (Option.isNone(item)) continue;
        if (Math.abs(nowSeconds - item.value.now) > maxAgeSeconds) continue;
        noteObservedNow(`${environmentId}\0${storageKey}`, item.value.now);
        latestNow = Math.max(latestNow, item.value.now);
        for (const source of item.value.sources) sources.push(source);
      }
      if (sources.length > 0) return Option.some({ now: latestNow, sources });
      const { skipSourceIds: _skipSourceIds, ...legacyInput } = input;
      const legacyStored = yield* base.load(
        environmentId,
        queryPersistenceKey(HISTORY_QUERY_LABEL, legacyInput),
      );
      if (
        Option.isNone(legacyStored) ||
        Math.abs(nowSeconds - legacyStored.value.now) > maxAgeSeconds
      ) {
        return Option.none();
      }
      const urlById = new Map(entries);
      const legacySources = legacyStored.value.sources.filter(
        (source) => !skipped.has(source.sourceId),
      );
      for (const source of legacySources) {
        const storageKey = historySourceStorageKey(
          input,
          source.sourceId,
          urlById.get(source.sourceId) ?? "",
        );
        noteObservedNow(`${environmentId}\0${storageKey}`, legacyStored.value.now);
      }
      return legacySources.length === 0
        ? Option.none()
        : Option.some({ now: legacyStored.value.now, sources: legacySources });
    }),
    save: Effect.fn("quotaForecastHistoryPersistence.save")(
      function* (environmentId, key, value, input) {
        if (!value.sources.every((source) => source.error === undefined)) return;
        if (input === undefined || input.poolSources.length === 0) {
          if (input?.skipSourceIds && input.skipSourceIds.length > 0) return;
          yield* saveIfNotOlder(environmentId, key, value);
          return;
        }
        const urlById = new Map(parsePoolSourceEntries(input.poolSources));
        yield* Effect.forEach(
          value.sources,
          (source) =>
            saveIfNotOlder(
              environmentId,
              historySourceStorageKey(input, source.sourceId, urlById.get(source.sourceId) ?? ""),
              { now: value.now, sources: [source] },
            ),
          { concurrency: "unbounded" },
        );
      },
    ),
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

function filterPresentationSources(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
  allowedSourceIds: ReadonlySet<UsageLimitSourceSnapshot["id"]> | null,
): ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders> {
  if (allowedSourceIds === null) return presentations;
  return new Map(
    [...presentations].map(([environmentId, presentation]) => [
      environmentId,
      presentation.serverConfig === null
        ? presentation
        : {
            ...presentation,
            serverConfig: {
              ...presentation.serverConfig,
              usageLimitSources: (presentation.serverConfig.usageLimitSources ?? []).filter(
                (source) => allowedSourceIds.has(source.id),
              ),
            },
          },
    ]),
  );
}

function skippedPoolSourceIds(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
  environmentId: EnvironmentId,
  allowedSourceIds: ReadonlySet<UsageLimitSourceSnapshot["id"]> | null = null,
): ReadonlyArray<UsageLimitSourceSnapshot["id"]> {
  const serverConfig = presentations.get(environmentId)?.serverConfig;
  if (!serverConfig) return [];
  const isSelected = limitSourceFilter(filterPresentationSources(presentations, allowedSourceIds));
  const skipped = new Set<UsageLimitSourceSnapshot["id"]>();
  for (const source of serverConfig.usageLimitSources ?? []) {
    if (
      source.kind === "pool" &&
      ((allowedSourceIds !== null && !allowedSourceIds.has(source.id)) || !isSelected(source))
    ) {
      skipped.add(source.id);
    }
  }
  if (allowedSourceIds !== null) {
    for (const [id, config] of Object.entries(serverConfig.settings?.usageLimitSources ?? {})) {
      const sourceId = id as UsageLimitSourceSnapshot["id"];
      if (config.enabled && config.kind === "pool" && !allowedSourceIds.has(sourceId)) {
        skipped.add(sourceId);
      }
    }
  }
  return [...skipped].sort();
}

function cacheTargetAtom(atom: Atom.Atom<unknown>): Atom.Atom<unknown> {
  let current: Atom.Atom<unknown> = atom;
  while (current.initialValueTarget !== undefined && current.initialValueTarget !== current) {
    current = current.initialValueTarget;
  }
  return current;
}

function isAtomObserved(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>): boolean {
  const root = registry.getNodes().get(atom);
  if (root === undefined) return false;
  const visited = new Set<AtomRegistry.Node<unknown>>();
  const stack: Array<AtomRegistry.Node<unknown>> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    if (node.listeners.size > 0) return true;
    for (const child of node.children) stack.push(child);
  }
  return false;
}

function historyForceKey(
  environmentId: EnvironmentId,
  input: QuotaForecastHistoryQueryKey & {
    readonly skipSourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]> | undefined;
  },
): string {
  return JSON.stringify([
    environmentId,
    input.lookbackSeconds,
    input.stepSeconds,
    input.skipSourceIds ?? [],
  ]);
}

export function createQuotaForecastQueries<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>,
) {
  const forcedHistoryRefreshKeys = new Set<string>();
  const forcedBudgetRefreshEnvs = new Set<EnvironmentId>();
  const forcedGlobalResetsEnvs = new Set<EnvironmentId>();
  const historyAtomMeta = new WeakMap<
    Atom.Atom<unknown>,
    {
      readonly environmentId: EnvironmentId;
      readonly input: QuotaForecastHistoryAtomInput;
    }
  >();

  const historyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: HISTORY_QUERY_LABEL,
    persistence: persistHistoryBySource(),
    staleTimeMs: HISTORY_STALE_TIME_MS,
    idleTtlMs: IDLE_TTL_MS,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    execute: Effect.fn("quotaForecastHistory.execute")(function* (
      input: QuotaForecastHistoryAtomInput,
    ) {
      const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const force = forcedHistoryRefreshKeys.delete(historyForceKey(target.environmentId, input));
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      return yield* request(QUOTA_FORECAST_WS_METHODS.getHistory, {
        since: nowSeconds - input.lookbackSeconds,
        until: nowSeconds + 60,
        stepSeconds: input.stepSeconds,
        limit: HISTORY_LIMIT,
        ...(input.skipSourceIds && input.skipSourceIds.length > 0
          ? { skipSourceIds: input.skipSourceIds }
          : {}),
        ...(force ? { force: true } : {}),
      });
    }),
  });

  const buildHistoryAtom = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
    environmentId: EnvironmentId,
    input: QuotaForecastHistoryQueryKey,
    allowedSourceIds: ReadonlySet<UsageLimitSourceSnapshot["id"]> | null = null,
  ) => {
    const skipSourceIds = skippedPoolSourceIds(presentations, environmentId, allowedSourceIds);
    const sources = Object.entries(
      presentations.get(environmentId)?.serverConfig?.settings?.usageLimitSources ?? {},
    )
      .filter(([, s]) => s.enabled && s.kind === "pool")
      .map(([id, s]) => JSON.stringify([id, s.url]))
      .sort();
    const atomInput: QuotaForecastHistoryAtomInput = {
      ...input,
      poolSources: sources,
      ...(skipSourceIds.length > 0 ? { skipSourceIds } : {}),
    };
    const atom = historyQueryAtom({ environmentId, input: atomInput });
    historyAtomMeta.set(cacheTargetAtom(atom), { environmentId, input: atomInput });
    return atom;
  };

  const historyAtom = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
    environmentId: EnvironmentId,
    input: QuotaForecastHistoryQueryKey,
    sourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]>,
  ) =>
    buildHistoryAtom(
      presentations,
      environmentId,
      input,
      sourceIds !== undefined ? new Set(sourceIds) : null,
    );

  const historyResultsForKeyAtom = Atom.family((key: string) => {
    const parsed = JSON.parse(key) as {
      readonly environmentIds: ReadonlyArray<EnvironmentId>;
      readonly fallbackEnvironmentIds: ReadonlyArray<EnvironmentId>;
      readonly scopeEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
      readonly scopeSourceIds?: ReadonlyArray<UsageLimitSourceSnapshot["id"]> | undefined;
      readonly input: QuotaForecastHistoryQueryKey;
      readonly driver?: string | undefined;
    };
    return Atom.make((get): ReadonlyArray<QuotaForecastHistoryResultEntry> => {
      const asked = new Set([
        ...parsed.environmentIds,
        ...parsed.fallbackEnvironmentIds,
        ...(parsed.scopeEnvironmentIds ?? []),
      ]);
      const allowedSourceIds =
        parsed.scopeSourceIds !== undefined ? new Set(parsed.scopeSourceIds) : null;
      const rawPresentations = new Map(
        [...get(presentationsAtom)].filter(([environmentId]) => asked.has(environmentId)),
      );
      const presentations = filterPresentationSources(rawPresentations, allowedSourceIds);
      const queryHistoryAtom = (environmentId: EnvironmentId) =>
        buildHistoryAtom(rawPresentations, environmentId, parsed.input, allowedSourceIds);
      const primary = parsed.environmentIds.map((environmentId) => ({
        environmentId,
        result: get(queryHistoryAtom(environmentId)),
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
        const result = get(queryHistoryAtom(environmentId));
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
    scope?: QuotaForecastHistoryScope,
  ) =>
    historyResultsForKeyAtom(
      JSON.stringify({
        environmentIds,
        fallbackEnvironmentIds,
        input,
        driver,
        ...(scope?.environmentIds !== undefined
          ? { scopeEnvironmentIds: scope.environmentIds }
          : {}),
        ...(scope?.sourceIds !== undefined ? { scopeSourceIds: scope.sourceIds } : {}),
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
    scope?: QuotaForecastHistoryScope,
  ) =>
    historiesForKeyAtom(
      JSON.stringify({
        environmentIds,
        fallbackEnvironmentIds,
        input,
        driver,
        ...(scope?.environmentIds !== undefined
          ? { scopeEnvironmentIds: scope.environmentIds }
          : {}),
        ...(scope?.sourceIds !== undefined ? { scopeSourceIds: scope.sourceIds } : {}),
      }),
    );

  const refreshQueryAtom = (
    get: Atom.FnContext,
    atom: Atom.Atom<unknown>,
    markForced: () => void,
  ) => {
    const cacheAtom = cacheTargetAtom(atom);
    if (!isAtomObserved(get.registry, cacheAtom)) {
      if (get.registry.getNodes().has(cacheAtom)) get.refresh(atom);
      return;
    }
    markForced();
    get.refresh(atom);
  };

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
        target.presentations.get(target.environmentId)?.connection.phase !== "connected" ||
        environmentPoolSourceIds(target.presentations, target.environmentId).length === 0
      ) {
        return;
      }
      for (const atom of get.registry.getNodes().keys()) {
        if (typeof atom === "string") continue;
        const meta = historyAtomMeta.get(atom);
        if (meta === undefined || meta.environmentId !== target.environmentId) continue;
        if (!isAtomObserved(get.registry, atom)) {
          get.refresh(atom);
          continue;
        }
        forcedHistoryRefreshKeys.add(historyForceKey(target.environmentId, meta.input));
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
        refreshQueryAtom(get, atom, () => {
          forcedBudgetRefreshEnvs.add(environmentId);
        });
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
    refreshQueryAtom(get, globalResetsAtom(environmentId), () => {
      forcedGlobalResetsEnvs.add(environmentId);
    });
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
