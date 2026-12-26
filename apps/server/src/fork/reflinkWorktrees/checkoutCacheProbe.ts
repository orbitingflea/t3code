// oxlint-disable effecttsgo/node-builtin-import -- The probe compares nanosecond mtimes via bigint lstat and removes empty reserved folders via rmdir.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";

import * as ServerConfig from "../../config.ts";
import type * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import type { RecordedFolder } from "./checkoutCacheLedger.ts";
import { CHECKOUT_CACHE_FOLDER, inRootCacheDir, ownerOfCacheFolder } from "./checkoutCacheSites.ts";

/** What a location looked like, so a `select` can tell when it, a drive or a link in it changed. */
export interface Observed {
  readonly setting: string;
  readonly root: string;
  readonly usable: ReadonlyArray<{ readonly kind: "home" | "inRoot"; readonly folder: string }>;
  readonly refused: ReadonlyArray<{ readonly folder: string; readonly reason: string }>;
  readonly fingerprint: string;
}

type ProbeResult =
  | { readonly _tag: "Clones" }
  // The cloner ran and refused, as `cp --reflink=always` does on a drive that cannot share blocks.
  | { readonly _tag: "Refused"; readonly cause: unknown }
  | { readonly _tag: "Failed"; readonly cause: unknown };

const PROBE_BYTES = 64 * 1024;
// Upstream's age for discarding an unused repository's cached checkouts.
const UNUSED_CACHE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Filesystem inspection, copy-on-write clone probing, and leftover/abandoned cache cleanup for
 * checkout cache locations. Never follows a symlink into a cache or reserved folder.
 */
export const makeCheckoutCacheProbe = Effect.fn("CheckoutCacheProbe.make")(function* (input: {
  readonly mode: "probed" | "anyLocation";
  readonly key: string;
  readonly clone: (
    source: string,
    destination: string,
  ) => Effect.Effect<void, CheckoutCloner.CheckoutCloneError>;
  readonly homeFolder: Effect.Effect<string>;
}) {
  const { mode, key, clone, homeFolder } = input;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;

  const realOr = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  const list = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const isLink = (target: string) =>
    Effect.map(Effect.option(fileSystem.readLink(target)), Option.isSome);
  const isLinkFree = (folder: string) =>
    fileSystem.realPath(folder).pipe(
      Effect.map((real) => real === folder),
      Effect.orElseSucceed(() => false),
    );

  const rootOf = (setting: string) => {
    const location = resolveWorktreesDirectory(setting, config.worktreesDir, path, home);
    return location === null ? Effect.succeed(null) : realOr(location);
  };

  /** Why the folder `names` lead to from `anchor` cannot hold a cache; never follows a link. */
  const refusal = Effect.fn("CheckoutCacheProbe.refusal")(function* (
    anchor: string,
    names: ReadonlyArray<string>,
    device: bigint | undefined,
  ) {
    const anchorInfo = yield* Effect.option(fileSystem.stat(anchor));
    if (Option.isNone(anchorInfo)) return "unreadable";
    if (device !== undefined && anchorInfo.value.dev !== device) return "other-drive";
    let target = anchor;
    for (const name of names) {
      target = path.join(target, name);
      if (yield* isLink(target)) return "link";
      const info = yield* Effect.result(fileSystem.stat(target));
      if (Result.isFailure(info)) {
        return info.failure.reason._tag === "NotFound" ? undefined : "unreadable";
      }
      if (info.success.type !== "Directory") return "not-a-folder";
      if (device !== undefined && info.success.dev !== device) return "other-drive";
    }
    return undefined;
  });

  const makeObserved = (
    setting: string,
    root: string,
    device: bigint | undefined,
    usable: Observed["usable"],
    refused: Observed["refused"],
  ): Observed => ({
    setting,
    root,
    usable,
    refused,
    fingerprint: [
      root,
      device,
      ...usable.map(({ folder }) => folder),
      ...refused.map(({ folder, reason }) => `${folder} ${reason}`),
    ].join("\0"),
  });

  /** Reads only unless `ensureLocation` is set: the location's real path, drive, and folder verdicts. */
  const observe = Effect.fn("CheckoutCacheProbe.observe")(function* (
    setting: string,
    options?: { readonly ensureLocation?: boolean },
  ): Effect.fn.Return<Observed | undefined> {
    const homeCacheDir = yield* homeFolder;
    if (mode === "anyLocation") {
      // macOS keeps upstream's one cache for every location, refused only as a link or a file.
      const root = path.dirname(homeCacheDir);
      const reason = yield* refusal(root, [path.basename(homeCacheDir)], undefined);
      return makeObserved(
        setting,
        root,
        undefined,
        reason === undefined ? [{ kind: "home", folder: homeCacheDir }] : [],
        reason === undefined ? [] : [{ folder: homeCacheDir, reason }],
      );
    }
    const location = resolveWorktreesDirectory(setting, config.worktreesDir, path, home);
    if (location === null) return undefined;
    if (options?.ensureLocation) {
      // The probe creates the location anyway; resolving it after keeps its real path stable.
      yield* fileSystem
        .makeDirectory(location, { recursive: true })
        .pipe(Effect.ignore, Effect.uninterruptible);
    }
    const root = yield* realOr(location);
    const device = Option.getOrUndefined(
      Option.map(yield* Effect.option(fileSystem.stat(root)), (info) => info.dev),
    );
    const reserved = path.join(root, CHECKOUT_CACHE_FOLDER);
    // Every probe clones into the location's reserved folder, so it gates the home cache too.
    const gate = yield* refusal(root, [CHECKOUT_CACHE_FOLDER], device);
    const usable: Array<Observed["usable"][number]> = [];
    const refused = gate === undefined ? [] : [{ folder: reserved, reason: gate }];
    if (gate === undefined) {
      const candidates: Array<Observed["usable"][number]> = [
        ...(root === (yield* realOr(config.worktreesDir))
          ? [{ kind: "home" as const, folder: homeCacheDir }]
          : []),
        { kind: "inRoot", folder: inRootCacheDir(root, key, path) },
      ];
      for (const candidate of candidates) {
        const isHome = candidate.kind === "home";
        const anchor = isHome ? path.dirname(homeCacheDir) : root;
        const names = isHome ? [path.basename(homeCacheDir)] : [CHECKOUT_CACHE_FOLDER, key];
        const reason = yield* refusal(anchor, names, device);
        if (reason === undefined) usable.push(candidate);
        else refused.push({ folder: candidate.folder, reason });
      }
    }
    return makeObserved(setting, root, device, usable, refused);
  });

  // Only names this home's probes and upstream's trash make; anything else may be a user's folder.
  const leftoversOf = Effect.fn("CheckoutCacheProbe.leftoversOf")(function* (folder: string) {
    const parent = path.dirname(folder);
    if (!(yield* isLinkFree(parent))) return [];
    const name = path.basename(folder);
    return (yield* list(parent))
      .filter(
        (entry) => entry.startsWith(`${name}.trash-`) || entry.startsWith(`${name}.probe-${key}-`),
      )
      .map((entry) => path.join(parent, entry));
  });

  // Another T3 home may be gone for good (moved, deleted), and only its own runs ever clear its cache.
  const ageOutOtherHomes = Effect.fn("CheckoutCacheProbe.ageOutOtherHomes")(function* (
    root: string,
  ) {
    const reserved = path.join(root, CHECKOUT_CACHE_FOLDER);
    if (!(yield* isLinkFree(reserved))) return;
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* list(reserved)) {
      const owner = ownerOfCacheFolder(name);
      const folder = path.join(reserved, name);
      if (owner === undefined || owner === key || (yield* isLink(folder))) continue;
      const buckets = (yield* list(folder)).map((bucket) => path.join(folder, bucket));
      const unused = yield* Effect.forEach([folder, ...buckets], (target) =>
        fileSystem.stat(target).pipe(
          Effect.map(({ mtime }) =>
            Option.exists(mtime, (at) => now - at.getTime() > UNUSED_CACHE_MS),
          ),
          Effect.orElseSucceed(() => false),
        ),
      );
      if (!unused.every(Boolean)) continue;
      // Renamed first like upstream's discard, so a home still using it never reads a half-deleted entry.
      const trashed = name === owner ? `${folder}.trash-${NodeCrypto.randomUUID()}` : folder;
      if (
        trashed !== folder &&
        Exit.isFailure(yield* Effect.exit(fileSystem.rename(folder, trashed)))
      ) {
        continue;
      }
      yield* fileSystem.remove(trashed, { recursive: true }).pipe(Effect.ignore);
    }
  });

  // Clones a small tree with the same cloner `create` uses, from the cache folder's drive to the
  // location's, and checks what the cache's index restat needs: type, mode, size and mtime.
  const probe = Effect.fn("CheckoutCacheProbe.probe")(function* (
    folder: RecordedFolder,
    root: string,
  ) {
    const id = NodeCrypto.randomUUID();
    // Keyed, so another state dir sharing the T3 home cache folder never sweeps a probe in progress.
    const source = `${folder}.probe-${key}-${id}`;
    const target = path.join(root, CHECKOUT_CACHE_FOLDER, `${key}.probe-${key}-${id}-clone`);
    const entries = ["", "tool", "folder", path.join("folder", "data"), "link"];
    const failed = (cause: unknown): ProbeResult => ({ _tag: "Failed", cause });
    const writeTree = Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(path.join(source, "folder"), { recursive: true });
        await NodeFSP.mkdir(path.dirname(target), { recursive: true });
        const bytes = () => NodeCrypto.randomBytes(PROBE_BYTES);
        await NodeFSP.writeFile(path.join(source, "tool"), bytes(), { mode: 0o755 });
        await NodeFSP.writeFile(path.join(source, "folder", "data"), bytes());
        await NodeFSP.symlink(path.join("folder", "data"), path.join(source, "link"));
      },
      catch: failed,
    });
    const sameStats = Effect.tryPromise({
      try: async () => {
        for (const entry of entries) {
          const [original, cloned] = await Promise.all([
            NodeFSP.lstat(path.join(source, entry), { bigint: true }),
            NodeFSP.lstat(path.join(target, entry), { bigint: true }),
          ]);
          if (
            original.mode !== cloned.mode ||
            original.mtimeNs !== cloned.mtimeNs ||
            (!original.isDirectory() && original.size !== cloned.size)
          ) {
            return `the clone's ${entry || "top folder"} differs in mode, size or mtime`;
          }
        }
        return undefined;
      },
      catch: failed,
    });
    const attempt = Effect.gen(function* () {
      // An interrupted promise keeps writing, so only the clone, a child process, stops early.
      yield* Effect.uninterruptible(writeTree);
      yield* clone(source, target).pipe(
        // The cloner never ran, such as `cp` failing to start.
        Effect.mapError((error): ProbeResult =>
          PlatformError.isPlatformError(error.cause)
            ? failed(error)
            : { _tag: "Refused", cause: error },
        ),
      );
      const differs = yield* sameStats;
      return differs === undefined ? { _tag: "Clones" as const } : failed(differs);
    });
    const cleanup = Effect.promise(async () => {
      await Promise.all([
        NodeFSP.rm(source, { recursive: true, force: true }).catch(() => undefined),
        NodeFSP.rm(target, { recursive: true, force: true }).catch(() => undefined),
      ]);
      // Removes the reserved folder only while it is empty; a cache inside it is recreated on demand.
      await NodeFSP.rmdir(path.dirname(target)).catch(() => undefined);
    });
    return yield* attempt.pipe(
      Effect.catch((result) => Effect.succeed(result)),
      Effect.ensuring(cleanup),
    );
  });

  return { rootOf, observe, probe, leftoversOf, ageOutOtherHomes };
});
