import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { openMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as HostFiles from "./hostFiles/HostFiles.ts";

export const EXTRA_PREVIEW_ASSET_EXTENSIONS = [
  ".json",
  ".txt",
  ".csv",
  ".tsv",
  ".xml",
  ".wasm",
  ".map",
] as const;

export const NonWorkspaceHtmlFolderClaimsSchema = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("media-file-dir"),
  folder: Schema.String,
  device: Schema.String,
  inode: Schema.String,
  expiresAt: Schema.Number,
});

type NonWorkspaceHtmlFolderClaims = typeof NonWorkspaceHtmlFolderClaimsSchema.Type;

const HTML_FILE_PATTERN = /\.html?$/i;

const protectedRoots = Effect.fnUntraced(function* (
  canonicalPath: (
    filePath: string,
  ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>,
) {
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const hostFileRoots = yield* HostFiles.fileRoots;
  const candidates = [
    ...hostFileRoots.map((root) => root.directory),
    yield* HostProcess.HomeDirectory,
    environment.TMPDIR,
    environment.TMP,
    environment.TEMP,
    platform === "win32" ? undefined : "/tmp",
    config.stateDir,
    config.secretsDir,
  ].filter((value): value is string => Boolean(value));

  const resolved = yield* Effect.forEach(
    candidates,
    (candidate) => {
      const lexical = path.resolve(candidate);
      return canonicalPath(lexical).pipe(
        Effect.map((real) => [lexical, real]),
        Effect.orElseSucceed(() => [lexical]),
      );
    },
    { concurrency: "unbounded" },
  );
  return [...new Set(resolved.flat())];
});

const holdsPinnedFolder = Effect.fnUntraced(function* (
  claims: NonWorkspaceHtmlFolderClaims,
  canonicalPath: (
    filePath: string,
  ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const canonicalFolder = yield* canonicalPath(claims.folder).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (canonicalFolder !== claims.folder) return false;
  const info = yield* fileSystem.stat(claims.folder).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "Directory" || Option.isNone(info.value.ino)) {
    return false;
  }
  return String(info.value.dev) === claims.device && String(info.value.ino.value) === claims.inode;
});

/**
 * Mints a folder-pinned grant for a canonical non-workspace HTML file inside a dedicated
 * subdirectory, matching `HostFiles.mintGrant` by falling back to `null` (exact single-file grant)
 * whenever the folder is or contains a root directory or internal state path.
 */
export const tryMintNonWorkspaceHtmlFolderClaims = Effect.fn(
  "NonWorkspaceHtmlGrant.tryMintNonWorkspaceHtmlFolderClaims",
)(function* (input: {
  readonly canonicalFile: string;
  readonly expiresAt: number;
  readonly canonicalPath: (
    filePath: string,
  ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>;
}) {
  if (!HTML_FILE_PATTERN.test(input.canonicalFile)) return null;
  const path = yield* Path.Path;
  if (path.basename(input.canonicalFile).startsWith(".")) return null;
  const folder = path.dirname(input.canonicalFile);
  if (path.dirname(folder) === folder) return null;
  if (path.sep === "/" && path.dirname(folder) === "/") return null;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  if (yield* isServerInternalPath(folder)) return null;
  const roots = yield* protectedRoots(input.canonicalPath);
  if (roots.some((root) => isWithinRoot(path, root, folder))) return null;

  const canonicalFolder = yield* input.canonicalPath(folder).pipe(Effect.orElseSucceed(() => null));
  if (canonicalFolder !== folder) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(folder).pipe(Effect.option);
  if (
    Option.isNone(info) ||
    info.value.type !== "Directory" ||
    Option.isNone(info.value.ino) ||
    info.value.ino.value === 0n
  ) {
    return null;
  }
  return {
    version: 1 as const,
    kind: "media-file-dir" as const,
    folder,
    device: String(info.value.dev),
    inode: String(info.value.ino.value),
    expiresAt: input.expiresAt,
  } satisfies NonWorkspaceHtmlFolderClaims;
});

export const resolveNonWorkspaceHtmlFolderAsset = Effect.fn(
  "NonWorkspaceHtmlGrant.resolveNonWorkspaceHtmlFolderAsset",
)(function* (input: {
  readonly claims: NonWorkspaceHtmlFolderClaims;
  readonly decodedPath: string;
  readonly canonicalPath: (
    filePath: string,
  ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>;
  readonly resolveCanonicalFile: (
    filePath: string,
  ) => Effect.Effect<
    string | null,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >;
  readonly isPreviewDependencyPath: (filePath: string, path: Path.Path) => boolean;
}) {
  const path = yield* Path.Path;
  const { claims, decodedPath } = input;
  if (
    decodedPath.length === 0 ||
    decodedPath.includes("\0") ||
    decodedPath.includes("\\") ||
    path.isAbsolute(decodedPath)
  ) {
    return null;
  }
  const segments = decodedPath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment.startsWith("."))) {
    return null;
  }
  if (!input.isPreviewDependencyPath(decodedPath, path)) return null;
  if (!(yield* holdsPinnedFolder(claims, input.canonicalPath))) return null;

  const candidatePath = path.join(claims.folder, ...segments);
  if (candidatePath === claims.folder || !isWithinRoot(path, candidatePath, claims.folder)) {
    return null;
  }

  const canonicalFile = yield* input.resolveCanonicalFile(candidatePath).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to resolve canonical media folder asset path.", {
        folder: claims.folder,
        relativePath: decodedPath,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (canonicalFile === null) return null;

  if (canonicalFile === claims.folder || !isWithinRoot(path, canonicalFile, claims.folder)) {
    return null;
  }
  const relativeCanonical = path.relative(claims.folder, canonicalFile);
  if (
    relativeCanonical === "" ||
    relativeCanonical.startsWith("..") ||
    path.isAbsolute(relativeCanonical) ||
    !input.isPreviewDependencyPath(relativeCanonical, path)
  ) {
    return null;
  }

  const file = yield* openMediaFile(canonicalFile).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to open canonical media folder asset file.", {
        filePath: canonicalFile,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (file === null) return null;

  // Re-verify after opening the file so a folder swapped mid-request is rejected.
  if (!(yield* holdsPinnedFolder(claims, input.canonicalPath))) return null;

  const mimeType = hostPreviewMimeTypeFromExtension(path.extname(canonicalFile)) ?? undefined;
  return {
    kind: "file" as const,
    path: canonicalFile,
    ...(mimeType !== undefined ? { mimeType } : {}),
    file,
    renderIntent: "file-preview" as const,
    htmlPolicy: "file-page" as const,
  };
});
