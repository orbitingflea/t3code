import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import {
  ALLOWED_SSH_KEY_TYPES,
  type SshIdentityEntry,
  type SshIdentityStoreFile,
  type SshPublicKeyRecord,
} from "./schema.ts";

export const MANAGED_BLOCK_START = "# >>> t3code managed ssh identities (do not edit) >>>";
export const MANAGED_BLOCK_END = "# <<< t3code managed ssh identities <<<";

const ALLOWED_KEY_TYPE_SET: ReadonlySet<string> = new Set(ALLOWED_SSH_KEY_TYPES);
const SAFE_BASE64_KEY_DATA = /^[A-Za-z0-9+/]+={0,2}$/;

const isUnsupportedSync = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "ENOSYS";
};

function sanitizeCommentTag(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._:@/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "key";
}

function commentTagForEntry(entry: SshIdentityEntry): string {
  if (entry.kind === "github") {
    return `t3code:github:${sanitizeCommentTag(entry.username)}`;
  }
  const source = entry.label ?? entry.key.comment ?? entry.id.slice(0, 12);
  return `t3code:key:${sanitizeCommentTag(source)}`;
}

function collectManagedLines(store: SshIdentityStoreFile): ReadonlyArray<string> {
  const lines: Array<string> = [];
  const seenKeys = new Set<string>();

  const ownerKeys = Object.keys(store.owners).toSorted();
  for (const ownerKey of ownerKeys) {
    const entries = store.owners[ownerKey] ?? [];
    for (const entry of entries) {
      const commentTag = commentTagForEntry(entry);
      const keys: ReadonlyArray<SshPublicKeyRecord> =
        entry.kind === "github" ? entry.keys : [entry.key];

      for (const key of keys) {
        if (!ALLOWED_KEY_TYPE_SET.has(key.keyType) || !SAFE_BASE64_KEY_DATA.test(key.keyData)) {
          continue;
        }
        const dedupeKey = `${key.keyType} ${key.keyData}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        // Zero authorized_keys options: line always begins directly with keyType + keyData.
        lines.push(`${key.keyType} ${key.keyData} ${commentTag}`);
      }
    }
  }

  return lines;
}

interface ParsedUnmanagedSections {
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
}

function extractUnmanagedSections(existingContent: string): ParsedUnmanagedSections {
  if (existingContent.length === 0) {
    return { before: [], after: [] };
  }

  const normalized = existingContent.replace(/\r\n?/g, "\n");
  const allLines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  const startIndex = allLines.findIndex((line) => line.trim() === MANAGED_BLOCK_START);
  if (startIndex === -1) {
    return { before: allLines, after: [] };
  }

  const endOffset = allLines
    .slice(startIndex + 1)
    .findIndex((line) => line.trim() === MANAGED_BLOCK_END);
  if (endOffset === -1) {
    // Orphan start marker without closing delimiter: never delete unmanaged lines below it.
    return {
      before: [...allLines.slice(0, startIndex), ...allLines.slice(startIndex + 1)],
      after: [],
    };
  }

  const endIndex = startIndex + 1 + endOffset;
  const before = allLines.slice(0, startIndex);
  const after = allLines.slice(endIndex + 1);
  return { before, after };
}

function trimTrailingEmptyLines(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  let end = lines.length;
  while (end > 0 && lines[end - 1]?.trim() === "") {
    end -= 1;
  }
  return lines.slice(0, end);
}

function trimLeadingEmptyLines(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  let start = 0;
  while (start < lines.length && lines[start]?.trim() === "") {
    start += 1;
  }
  return lines.slice(start);
}

export function renderAuthorizedKeys(existingContent: string, store: SshIdentityStoreFile): string {
  const { before, after } = extractUnmanagedSections(existingContent);
  const managedLines = collectManagedLines(store);

  const cleanBefore = trimTrailingEmptyLines(before);
  const cleanAfter = trimLeadingEmptyLines(after);

  if (managedLines.length === 0) {
    if (cleanBefore.length === 0 && cleanAfter.length === 0) {
      return "";
    }
    if (cleanBefore.length === 0) {
      return `${cleanAfter.join("\n")}\n`;
    }
    if (cleanAfter.length === 0) {
      return `${cleanBefore.join("\n")}\n`;
    }
    return `${cleanBefore.join("\n")}\n${cleanAfter.join("\n")}\n`;
  }

  const managedBlock = [MANAGED_BLOCK_START, ...managedLines, MANAGED_BLOCK_END];
  const sections: Array<string> = [];

  if (cleanBefore.length > 0) {
    sections.push(...cleanBefore, "");
  }
  sections.push(...managedBlock);
  if (cleanAfter.length > 0) {
    sections.push("", ...cleanAfter);
  }

  return `${sections.join("\n")}\n`;
}

export const writeFileAtomicallyWithMode = (input: {
  readonly filePath: string;
  readonly contents: string;
  readonly fileMode: number;
  readonly parentDirMode?: number;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const targetPath = yield* resolveSymlinkTarget(input.filePath);
      const targetDirectory = path.dirname(targetPath);

      yield* fs.makeDirectory(targetDirectory, { recursive: true });
      if (platform !== "win32" && input.parentDirMode !== undefined) {
        yield* fs.chmod(targetDirectory, input.parentDirMode);
      }

      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({
          directory: targetDirectory,
          prefix: "t3-ssh-write-",
        }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      const tempPath = path.join(tempDirectory, "contents.tmp");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "w", mode: input.fileMode });
          if (platform !== "win32") {
            yield* fs.chmod(tempPath, input.fileMode);
          }
          yield* file.writeAll(new TextEncoder().encode(input.contents));
          yield* file.sync;
        }),
      );

      yield* fs.rename(tempPath, targetPath);

      if (platform !== "win32") {
        yield* fs.open(targetDirectory, { flag: "r" }).pipe(
          Effect.flatMap((directory) => directory.sync),
          Effect.scoped,
          Effect.catchIf(
            (error) => error.reason._tag === "PermissionDenied" || isUnsupportedSync(error),
            () => Effect.void,
          ),
        );
      }
    }),
  );

export const syncAuthorizedKeys = Effect.fn("ForkSshIdentities.syncAuthorizedKeys")(function* (
  authorizedKeysPath: string,
  store: SshIdentityStoreFile,
) {
  const fs = yield* FileSystem.FileSystem;
  const existing = yield* fs.readFileString(authorizedKeysPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
  const rendered = renderAuthorizedKeys(existing, store);
  yield* writeFileAtomicallyWithMode({
    filePath: authorizedKeysPath,
    contents: rendered,
    fileMode: 0o600,
    parentDirMode: 0o700,
  });
});
