import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { SshIdentityEntry, SshIdentityStoreFile } from "./schema.ts";

export const MANAGED_BLOCK_START = "# >>> t3code managed ssh identities (do not edit) >>>";
export const MANAGED_BLOCK_END = "# <<< t3code managed ssh identities <<<";

function commentTag(entry: SshIdentityEntry): string {
  const [kind, name] =
    entry.kind === "github"
      ? ["github", entry.username]
      : ["key", entry.label ?? entry.key.comment ?? entry.id];
  const tag = name.replace(/[^A-Za-z0-9._:@/]+/g, "-").replace(/^-|-$/g, "");
  return `t3code:${kind}:${tag.slice(0, 64) || "key"}`;
}

/** One line per distinct key, without authorized_keys options. */
function managedLines(store: SshIdentityStoreFile): ReadonlyArray<string> {
  const lines = new Map<string, string>();
  for (const owner of Object.keys(store.owners).toSorted()) {
    for (const entry of store.owners[owner] ?? []) {
      for (const key of entry.kind === "github" ? entry.keys : [entry.key]) {
        const line = `${key.keyType} ${key.keyData}`;
        if (!lines.has(line)) lines.set(line, `${line} ${commentTag(entry)}`);
      }
    }
  }
  return [...lines.values()];
}

/** Replaces the managed block and keeps every other line. */
export function renderAuthorizedKeys(existing: string, store: SshIdentityStoreFile): string {
  const lines = existing.split(/\r\n?|\n/);
  const start = lines.findIndex((line) => line.trim() === MANAGED_BLOCK_START);
  const end = lines.findIndex((line, index) => index > start && line.trim() === MANAGED_BLOCK_END);
  const managed = managedLines(store);
  const sections = [
    start === -1 ? lines : lines.slice(0, start),
    managed.length === 0 ? [] : [MANAGED_BLOCK_START, ...managed, MANAGED_BLOCK_END],
    // Without an end marker, the lines below the start marker are not ours to delete.
    start === -1 ? [] : lines.slice(Math.max(start, end) + 1),
  ]
    .map((section) => section.join("\n").trim())
    .filter((section) => section.length > 0);
  return sections.length === 0 ? "" : `${sections.join("\n\n")}\n`;
}

const ensureDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  const tryCreateLeaf = fs.makeDirectory(directory, { recursive: false, mode: 0o700 }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.succeed(false),
    ),
  );
  return yield* tryCreateLeaf.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" && path.dirname(directory) !== directory,
      () =>
        fs
          .makeDirectory(path.dirname(directory), { recursive: true })
          .pipe(Effect.andThen(tryCreateLeaf)),
    ),
  );
});

export const syncAuthorizedKeys = Effect.fn("ForkSshIdentities.syncAuthorizedKeys")(function* (
  authorizedKeysPath: string,
  store: SshIdentityStoreFile,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const filePath = yield* resolveSymlinkTarget(authorizedKeysPath);
  const directory = path.dirname(filePath);
  const createdDir = yield* ensureDirectory(fs, path, directory);
  const defaultSshDir = path.resolve(homeDirectory, ".ssh");
  const canonicalDir = yield* fs
    .realPath(directory)
    .pipe(Effect.orElseSucceed(() => path.resolve(directory)));
  const canonicalDefaultSshDir = yield* fs
    .realPath(defaultSshDir)
    .pipe(Effect.orElseSucceed(() => defaultSshDir));
  // Only tighten directories we create or standard ~/.ssh, never arbitrary parent dirs.
  if (createdDir || canonicalDir === canonicalDefaultSshDir) {
    yield* fs.chmod(directory, 0o700);
  }
  const existing = yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
  yield* writeFileStringAtomically({ filePath, contents: renderAuthorizedKeys(existing, store) });
  // sshd ignores keys that other users could change, and the write keeps an existing file's mode.
  // The keys already landed, so a failure here must not make the caller undo its store.
  yield* fs.chmod(filePath, 0o600).pipe(Effect.ignore({ log: true }));
});
