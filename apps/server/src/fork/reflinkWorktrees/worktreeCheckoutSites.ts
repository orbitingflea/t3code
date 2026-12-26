import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  makeWorktreeCheckoutCache,
  type PreparedCheckout,
} from "../../vcs/worktreeCheckoutCache.ts";
import { makeCheckoutCacheLedger, type RecordedFolder } from "./checkoutCacheLedger.ts";
import { makeCheckoutCacheProbe, type Observed } from "./checkoutCacheProbe.ts";
import { homeCheckoutCacheDir, homeKey } from "./checkoutCacheSites.ts";
import type { CheckoutCacheRetention } from "./fastCheckoutSetting.ts";
import {
  makeWorktreeDeduper,
  resolveExternalWorktreeDeduper,
  WorktreeDeduperCommand,
} from "./worktreeDeduper.ts";

type CheckoutCache = NonNullable<Effect.Success<ReturnType<typeof makeWorktreeCheckoutCache>>>;

type CheckoutCacheLease = Pick<CheckoutCache, "create" | "currentGeneration" | "schedule">;

interface Site {
  readonly folder: RecordedFolder;
  readonly cache: CheckoutCache;
  readonly lease: CheckoutCacheLease;
}

type State =
  | { readonly _tag: "Off" }
  // Linux `git-worktree-add` is on PATH, so the built-in checkout cache stays retired.
  | { readonly _tag: "External"; readonly setting: string }
  // Probed at the next `select`, so settings changes and boot write nothing to the location.
  | {
      readonly _tag: "Pending";
      readonly setting: string | undefined;
      readonly keep: ReadonlySet<string>;
    }
  // A failed probe can pass later, such as on a full drive, so it keeps every usable folder.
  | { readonly _tag: "Unusable"; readonly observed: Observed }
  | { readonly _tag: "OnRoot"; readonly site: Site; readonly observed: Observed }
  | { readonly _tag: "AnyLocation"; readonly site: Site };

const kept = (state: State): ReadonlySet<string> =>
  state._tag === "Pending"
    ? state.keep
    : state._tag === "Unusable"
      ? new Set(state.observed.usable.map(({ folder }) => folder))
      : new Set(state._tag === "Off" || state._tag === "External" ? [] : [state.site.folder]);

const settingToRetire = (state: State): string | undefined =>
  state._tag === "Pending"
    ? (state.setting ?? "")
    : state._tag === "Unusable" || state._tag === "OnRoot"
      ? state.observed.setting
      : undefined;

/**
 * Keeps at most one checkout cache in use: on Linux the first cache folder on the worktree
 * location's drive that clones like `create` needs, on macOS upstream's one cache in the T3 home.
 * Only the location, the T3 home's `caches` folder and the state dir are resolved through links;
 * a cache folder or reserved folder that is a link is never used, written or cleared.
 */
export const makeWorktreeCheckoutSites = Effect.fn("WorktreeCheckoutSites.make")(function* (input: {
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const clone = yield* CheckoutCloner.CheckoutCloner;
  const platform = yield* HostProcess.Platform;
  const mode = platform === "linux" ? "probed" : platform === "darwin" ? "anyLocation" : undefined;
  if (clone === undefined || mode === undefined) {
    const deduper = yield* makeWorktreeDeduper();
    return {
      apply: (_retention: CheckoutCacheRetention) => Effect.void,
      select: (_worktreesDirectorySetting: string): Effect.Effect<CheckoutCacheLease | undefined> =>
        Effect.undefined,
      prepare: (
        _cwd: string,
        _refName: string,
      ): Effect.Effect<PreparedCheckout, never, Scope.Scope> =>
        Effect.succeed(Effect.succeed(null)),
      scheduleDedupe: deduper.schedule,
    };
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const deduperCommand = yield* WorktreeDeduperCommand;
  // Also carries the cloner and host references `makeWorktreeCheckoutCache` reads.
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig | Scope.Scope
  >();
  const homeFolder = Effect.provide(homeCheckoutCacheDir, context);
  const stateDir = yield* fileSystem
    .realPath(config.stateDir)
    .pipe(Effect.orElseSucceed(() => config.stateDir));
  const key = homeKey(stateDir);
  const ledger = yield* makeCheckoutCacheLedger({ stateDir, key });
  const siteProbe = yield* makeCheckoutCacheProbe({ mode, key, clone, homeFolder });
  // Until the first `apply`, the first `select` probes the location it is asked for.
  const state = yield* Ref.make<State>({ _tag: "Pending", setting: undefined, keep: new Set() });
  const lock = yield* Semaphore.make(1);
  // Made only under `lock`: one upstream instance per folder, so its clears and builds share one
  // semaphore and generation and a late clear cannot delete a later build.
  const sites = new Map<RecordedFolder, Site>();

  const siteFor = Effect.fn("WorktreeCheckoutSites.siteFor")(function* (folder: RecordedFolder) {
    const known = sites.get(folder);
    if (known !== undefined) return known;
    const cache = yield* Effect.provide(
      makeWorktreeCheckoutCache({ cacheDir: folder, execute: input.execute }),
      context,
    );
    if (cache === undefined) return yield* Effect.die("the checkout cache needs a cloner");
    const schedule: CheckoutCache["schedule"] = (
      worktreePath,
      generationAtStart,
      checkoutWorkers,
    ) =>
      Ref.get(state).pipe(
        Effect.flatMap((current) =>
          current._tag !== "Unusable" && kept(current).has(folder)
            ? cache.schedule(worktreePath, generationAtStart, checkoutWorkers)
            : Effect.void,
        ),
      );
    const site: Site = { folder, cache, lease: { ...cache, schedule } };
    sites.set(folder, site);
    return site;
  });

  /**
   * The one retire rule: set `next`, then clear each recorded or instantiated folder it does not
   * keep that is a real folder at its own path and not a kept folder under another name (a bind
   * mount). A missing folder is cleared only to stop builds an instance may still run there.
   */
  const transition = Effect.fn("WorktreeCheckoutSites.transition")(function* (next: State) {
    yield* Ref.set(state, next);
    const keep = kept(next);
    const identity = (info: FileSystem.File.Info) =>
      `${info.dev}:${Option.getOrUndefined(info.ino)}`;
    const keptIds = new Set(
      (yield* Effect.forEach(keep, (folder) => Effect.option(fileSystem.stat(folder))))
        .flatMap(Option.toArray)
        .map(identity),
    );
    const { folders } = yield* ledger.entries(yield* homeFolder);
    for (const folder of new Set([...folders, ...sites.keys()])) {
      if (keep.has(folder)) continue;
      const real = yield* Effect.option(fileSystem.realPath(folder));
      const info =
        Option.isSome(real) && real.value === folder
          ? yield* Effect.option(fileSystem.stat(folder))
          : Option.none();
      const clearable = Option.isNone(real)
        ? sites.has(folder)
        : Option.exists(
            info,
            (value) => value.type === "Directory" && !keptIds.has(identity(value)),
          );
      if (clearable) yield* (yield* siteFor(folder)).cache.clear;
    }
  }, Effect.uninterruptible);

  const externalDeduperAvailable =
    mode === "probed" && deduperCommand !== null
      ? resolveExternalWorktreeDeduper(deduperCommand).pipe(
          Effect.map((commandPath) => commandPath !== null),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        )
      : Effect.succeed(false);

  const resolve = Effect.fn("WorktreeCheckoutSites.resolve")(function* (
    setting: string,
    external?: boolean,
  ): Effect.fn.Return<State> {
    if (external ?? (yield* externalDeduperAvailable)) {
      return { _tag: "External", setting };
    }
    const observed = yield* siteProbe.observe(setting, { ensureLocation: true });
    if (observed === undefined) return { _tag: "Off" };
    const { root, usable } = observed;
    for (const refused of observed.refused) {
      yield* Effect.logInfo("Not using this checkout cache folder", { ...refused, root });
    }
    if (mode === "anyLocation") {
      const folder = usable[0] && (yield* ledger.record({ home: usable[0].folder }));
      return folder ? { _tag: "AnyLocation", site: yield* siteFor(folder) } : { _tag: "Off" };
    }
    // Every probe clones into the location's reserved folder, so it is recorded first.
    const inRoot = usable.length === 0 ? undefined : yield* ledger.record({ root });
    let winner: RecordedFolder | undefined;
    for (const candidate of inRoot === undefined ? [] : usable) {
      const folder =
        candidate.kind === "inRoot" ? inRoot : yield* ledger.record({ home: candidate.folder });
      if (folder === undefined) break;
      const result = yield* siteProbe.probe(folder, root);
      if (result._tag === "Clones") {
        winner = folder;
        break;
      }
      // A refusal is the drive's answer; a failure, such as `cp` failing to start, needs a look.
      yield* (result._tag === "Refused" ? Effect.logInfo : Effect.logWarning)(
        "Checkout cache folder did not clone copy-on-write to the worktree location",
        { folder, root, cause: result.cause },
      );
    }
    return winner === undefined
      ? { _tag: "Unusable", observed }
      : { _tag: "OnRoot", site: yield* siteFor(winner), observed };
  });

  /** The setting to probe again: pending, external tool state changed, or the location differs. */
  const staleSetting = Effect.fn("WorktreeCheckoutSites.staleSetting")(function* (
    current: State,
    requested: string,
  ): Effect.fn.Return<{ readonly setting: string; readonly external?: boolean } | undefined> {
    if (current._tag === "Off" || current._tag === "AnyLocation") return undefined;
    if (current._tag === "Pending") return { setting: current.setting ?? requested };
    const external = yield* externalDeduperAvailable;
    if (external) {
      return current._tag === "External"
        ? undefined
        : { setting: current.observed.setting, external };
    }
    if (current._tag === "External") return { setting: current.setting, external };
    const now = yield* siteProbe.observe(current.observed.setting);
    return now?.fingerprint === current.observed.fingerprint
      ? undefined
      : { setting: current.observed.setting, external };
  });

  // Resolves again only what is still stale once this fiber holds the lock.
  const settle = Effect.fn("WorktreeCheckoutSites.settle")(
    function* (requested: string) {
      const current = yield* Ref.get(state);
      const stale = yield* staleSetting(current, requested);
      if (stale === undefined) return current;
      const next = yield* resolve(stale.setting, stale.external);
      yield* transition(next);
      return next;
    },
    (effect) => lock.withPermits(1)(effect),
  );

  const currentState = Effect.fn("WorktreeCheckoutSites.currentState")(function* (
    requested: string,
  ) {
    const current = yield* Ref.get(state);
    return (yield* staleSetting(current, requested)) === undefined
      ? current
      : yield* settle(requested);
  });

  const apply = Effect.fn("WorktreeCheckoutSites.apply")(
    function* (retention: CheckoutCacheRetention) {
      const external = retention.enabled && (yield* externalDeduperAvailable);
      const observed =
        retention.enabled && !external ? yield* siteProbe.observe(retention.current) : undefined;
      const next: State = external
        ? { _tag: "External", setting: retention.current }
        : observed === undefined
          ? { _tag: "Off" }
          : {
              _tag: "Pending",
              setting: retention.current,
              keep: new Set(observed.usable.map(({ folder }) => folder)),
            };
      const homeCacheDir = yield* homeFolder;
      // Recorded while kept, so turning the setting off later deletes it, even upstream's macOS cache.
      if (kept(next).has(homeCacheDir)) yield* ledger.record({ home: homeCacheDir });
      if (mode === "anyLocation") return yield* transition(next);
      const { folders, roots } = yield* ledger.entries(homeCacheDir);
      // Listed before any probe starts, so the removal below never takes a later probe's folders.
      const leftovers = (yield* Effect.forEach(folders, siteProbe.leftoversOf)).flat();
      yield* transition(next);
      // Deleting a whole cache takes seconds, and the next `select` must not wait on it.
      const reserved = new Set(observed === undefined ? roots : [...roots, observed.root]);
      yield* Effect.forEach(
        leftovers,
        (leftover) => fileSystem.remove(leftover, { recursive: true }).pipe(Effect.ignore),
        { discard: true },
      ).pipe(
        Effect.andThen(Effect.forEach(reserved, siteProbe.ageOutOtherHomes, { discard: true })),
        Effect.forkIn(scope),
      );
    },
    (effect) => lock.withPermits(1)(effect),
  );

  /** The cache to clone from for a worktree in this location, if it is the one in use. */
  const select = Effect.fn("WorktreeCheckoutSites.select")(function* (
    worktreesDirectorySetting: string,
  ) {
    const current = yield* currentState(worktreesDirectorySetting);
    if (current._tag === "AnyLocation") return current.site.lease;
    if (current._tag !== "OnRoot") return undefined;
    return (yield* siteProbe.rootOf(worktreesDirectorySetting)) === current.observed.root
      ? current.site.lease
      : undefined;
  });

  const prepare: CheckoutCache["prepare"] = Effect.fn("WorktreeCheckoutSites.prepare")(
    function* (cwd, refName) {
      const current = yield* currentState("");
      return current._tag === "AnyLocation" || current._tag === "OnRoot"
        ? yield* current.site.cache.prepare(cwd, refName)
        : Effect.succeed(null);
    },
  );

  const retireIfExternal = Effect.fn("WorktreeCheckoutSites.retireIfExternal")(function* () {
    if (settingToRetire(yield* Ref.get(state)) === undefined) return;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const setting = settingToRetire(yield* Ref.get(state));
        if (setting !== undefined) yield* transition({ _tag: "External", setting });
      }),
    );
  });

  const deduper = yield* makeWorktreeDeduper({ onExternalDetected: retireIfExternal() });

  return { apply, select, prepare, scheduleDedupe: deduper.schedule };
});
