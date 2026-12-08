// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 layout signature hashes root/session-home layout without allocating large strings.
import * as NodeCrypto from "node:crypto";

import type { AntigravitySettings, ProviderInstanceId } from "@t3tools/contracts";
import type {
  ProviderUsageInstance,
  ProviderUsageScan,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import type { CachedDatabase } from "../../provider/Drivers/antigravityUsageReader.ts";
import {
  collapseSessionHomeScans,
  USAGE_SESSION_HOMES_ENV,
} from "../extraUsageSources/sessionHomes.ts";
import {
  ANTIGRAVITY_USAGE_CACHE_FILE_NAME,
  decodeAntigravityDiskCache,
  encodeAntigravityDiskCache,
  projectProviderScans,
  toCachedProviderScans,
  type ProvisionalSnapshot,
} from "./diskCache.ts";
import { makeFastAntigravityReader } from "./fastReader.ts";

/**
 * Carries UsageService's `provisional` flag to AntigravityUsage without changing
 * the upstream ProviderUsageReader interface.
 */
export const AntigravityUsageProvisional = Context.Reference<boolean>(
  "t3/fork/AntigravityUsageProvisional",
  { defaultValue: () => false },
);

export interface AntigravityProvisionalInput {
  readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
  readonly unreadInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly windowStartMs: number;
}

export interface AntigravityFullScanInput extends AntigravityProvisionalInput {
  readonly conversationDirs: ReadonlyArray<string>;
  readonly sessionHomeDirs: ReadonlyMap<string, string>;
}

function computeScopeKey(
  instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>,
  unreadInstanceIds: ReadonlyArray<ProviderInstanceId>,
  homeDir: string,
  sessionHomesEnv: string,
): string {
  const hasher = NodeCrypto.createHash("sha256");
  // Preserve instance order because dataRoots order decides first-seen ownership across roots.
  for (const instance of instances) {
    hasher.update("I\0");
    hasher.update(instance.instanceId);
    hasher.update("\0");
    hasher.update(instance.environment["ANTIGRAVITY_DATA_DIR"] ?? "");
    hasher.update("\n");
  }
  hasher.update("--\n");
  for (const id of [...unreadInstanceIds].sort()) {
    hasher.update("U\0");
    hasher.update(id);
    hasher.update("\n");
  }
  hasher.update("--\n");
  hasher.update(homeDir);
  hasher.update("\0");
  hasher.update(sessionHomesEnv);
  return hasher.digest("hex");
}

const currentScopeKey = Effect.fnUntraced(function* (
  instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>,
  unreadInstanceIds: ReadonlyArray<ProviderInstanceId>,
) {
  const homeDir = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const sessionHomesEnv = hostEnvironment[USAGE_SESSION_HOMES_ENV] ?? "";
  return computeScopeKey(instances, unreadInstanceIds, homeDir, sessionHomesEnv);
});

function combineWalkSignature(
  readerWalkSignature: string,
  conversationDirs: ReadonlyArray<string>,
  sessionHomeDirs: ReadonlyMap<string, string>,
  missingRoots: ReadonlySet<string>,
): string {
  const hasher = NodeCrypto.createHash("sha256");
  hasher.update(readerWalkSignature);
  hasher.update("\n");
  for (const dir of conversationDirs) {
    hasher.update(missingRoots.has(dir) ? "M\0" : "D\0");
    hasher.update(dir);
    hasher.update("\n");
  }
  hasher.update("--\n");
  for (const [dir, root] of sessionHomeDirs) {
    hasher.update(dir);
    hasher.update("\0");
    hasher.update(root);
    hasher.update("\n");
  }
  return hasher.digest("hex");
}

export const makeAntigravityUsageCacheStore = Effect.fn("antigravityUsageCache.make")(function* (
  stateDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(stateDir, ANTIGRAVITY_USAGE_CACHE_FILE_NAME);

  const dbCache = new Map<string, CachedDatabase>();
  const fastReader = makeFastAntigravityReader();
  let provisionalSnapshot: ProvisionalSnapshot | null = null;
  let hasPersistedOrNonEmpty = false;
  let cacheDirty = false;

  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);
  const pendingPersists = new Set<Fiber.Fiber<void>>();

  const ensureLoaded = yield* Effect.cached(
    fileSystem.readFileString(cachePath).pipe(
      Effect.map((raw) => {
        const decoded = decodeAntigravityDiskCache(raw);
        for (const [canonical, entry] of decoded.dbs) dbCache.set(canonical, entry);
        provisionalSnapshot = decoded.snapshot;
        if (decoded.dbs.size > 0 || decoded.snapshot !== null) {
          hasPersistedOrNonEmpty = true;
        }
      }),
      Effect.ignoreCause,
    ),
  );

  const persistCache = Effect.gen(function* () {
    if (!cacheDirty) return;
    cacheDirty = false;
    yield* Effect.sync(() => encodeAntigravityDiskCache(dbCache, provisionalSnapshot)).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: cachePath, contents }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      ),
      Effect.catchCause(() =>
        Effect.sync(() => {
          cacheDirty = true;
        }),
      ),
    );
  }).pipe(persistLock.withPermit, Effect.withSpan("antigravityUsageCache.persist"));

  const schedulePersist = Effect.forkDetach(persistCache).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );

  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  const tryProvisionalScan = Effect.fnUntraced(function* ({
    instances,
    unreadInstanceIds,
    windowStartMs,
  }: AntigravityProvisionalInput): Effect.fn.Return<ReadonlyArray<ProviderUsageScan> | null> {
    if (!(yield* AntigravityUsageProvisional)) return null;
    yield* ensureLoaded;
    const snapshot = provisionalSnapshot;
    if (snapshot === null) return null;
    const scopeKey = yield* currentScopeKey(instances, unreadInstanceIds);
    if (snapshot.scopeKey !== scopeKey) return null;
    if (!snapshot.scans.some((scan) => scan.hasRecords)) return null;
    yield* Effect.annotateCurrentSpan({ "antigravity.provisional": true });
    return projectProviderScans(snapshot.scans, windowStartMs, { refreshing: true });
  });

  const scanFull = Effect.fnUntraced(function* ({
    instances,
    unreadInstanceIds,
    conversationDirs,
    sessionHomeDirs,
    windowStartMs,
  }: AntigravityFullScanInput): Effect.fn.Return<ReadonlyArray<ProviderUsageScan>> {
    return yield* scanLock.withPermit(
      Effect.gen(function* () {
        yield* ensureLoaded;
        const scopeKey = yield* currentScopeKey(instances, unreadInstanceIds);
        let computedFullSignature: string | null = null;
        const result = yield* fastReader.readUnfiltered(conversationDirs, dbCache, {
          canSkipResolve: (readerWalkSignature, missingRoots) => {
            computedFullSignature = combineWalkSignature(
              readerWalkSignature,
              conversationDirs,
              sessionHomeDirs,
              missingRoots,
            );
            return (
              provisionalSnapshot !== null &&
              provisionalSnapshot.walkSignature === computedFullSignature
            );
          },
        });

        const fullWalkSignature =
          computedFullSignature ??
          combineWalkSignature(
            result.walkSignature,
            conversationDirs,
            sessionHomeDirs,
            result.missingRoots,
          );

        if (result.cacheChanged) cacheDirty = true;

        if (result.skippedByCaller && provisionalSnapshot !== null) {
          if (provisionalSnapshot.scopeKey !== scopeKey) {
            provisionalSnapshot = { ...provisionalSnapshot, scopeKey };
            cacheDirty = true;
          }
          if (cacheDirty) yield* schedulePersist;
          yield* Effect.annotateCurrentSpan({
            "antigravity.provisional": false,
            "antigravity.memoized": true,
            "antigravity.files": result.stats.filesFound,
            "antigravity.cache_hits": result.stats.cacheHits,
            "antigravity.cache_misses": result.stats.cacheMisses,
          });
          return projectProviderScans(provisionalSnapshot.scans, windowStartMs);
        }

        const filesByRoot = new Map<
          string,
          Array<{ readonly path: string; readonly records: readonly UsageRecord[] }>
        >();
        for (const file of result.files) {
          const existing = filesByRoot.get(file.root);
          const entry = { path: file.path, records: file.records };
          if (existing === undefined) filesByRoot.set(file.root, [entry]);
          else existing.push(entry);
        }

        const scanned: ProviderUsageScan[] = [];
        for (const dir of conversationDirs) {
          const failed =
            result.errors.length > 0 &&
            result.errors.some((error) => error === dir || error.startsWith(`${dir}${path.sep}`));
          const missing = result.missingRoots.has(dir);
          scanned.push({
            dir,
            files: missing && !failed ? null : (filesByRoot.get(dir) ?? []),
            status: failed ? "partial" : "ok",
            ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
          });
        }

        const collapsed = collapseSessionHomeScans(scanned, sessionHomeDirs);
        const cachedScans = toCachedProviderScans(collapsed);
        const snapshotChanged =
          provisionalSnapshot === null ||
          provisionalSnapshot.walkSignature !== fullWalkSignature ||
          provisionalSnapshot.scopeKey !== scopeKey;
        provisionalSnapshot = {
          scopeKey,
          walkSignature: fullWalkSignature,
          scans: cachedScans,
        };
        const hasData = dbCache.size > 0 || cachedScans.some((scan) => scan.hasRecords);
        if ((result.cacheChanged || snapshotChanged) && (hasData || hasPersistedOrNonEmpty)) {
          cacheDirty = true;
          hasPersistedOrNonEmpty = true;
        }
        if (cacheDirty) yield* schedulePersist;

        yield* Effect.annotateCurrentSpan({
          "antigravity.provisional": false,
          "antigravity.memoized": result.memoized,
          "antigravity.files": result.stats.filesFound,
          "antigravity.cache_hits": result.stats.cacheHits,
          "antigravity.cache_misses": result.stats.cacheMisses,
        });
        return projectProviderScans(cachedScans, windowStartMs);
      }),
    );
  });

  return { tryProvisionalScan, scanFull, awaitPersisted } as const;
});
