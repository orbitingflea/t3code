import {
  pickWorkspaceLinkMatch,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import type { FilesystemEntryMetadata } from "@t3tools/contracts/filesystem";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import { joinPath, parseFileUrlHref, resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import {
  isAbsolutePath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

export type FileLinkExistenceState = "uncheckable" | "checking" | "exists" | "missing";

const PROJECT_SEARCH_ENTRIES_QUERY_MAX_LENGTH = 256;

export function resolveLiteralMetadataPath(path: string, cwd?: string): string {
  const uri = /^file:\/\//iu.test(path) ? parseFileUrlHref(path) : null;
  const target = uri
    ? safeDecodeURIComponent(uri.path)
    : path.startsWith("~/") || !cwd
      ? path
      : !isWindowsAbsolutePath(cwd)
        ? isAbsolutePath(path)
          ? path
          : joinPath(cwd, path.replace(/^(?:\.\/)+/, ""), "/")
        : resolvePathLinkTarget(path, cwd);
  return normalizeProjectPathForComparison(target);
}

export function workspaceFallbackLookupQuery(
  workspaceLookupPath: string | null,
  cwd: string | undefined,
): string | null {
  if (!workspaceLookupPath || !cwd || cwd.trim().length === 0) return null;
  const query = workspaceLinkLookupQuery(workspaceLookupPath, cwd);
  if (
    query === null ||
    query.length === 0 ||
    query.length > PROJECT_SEARCH_ENTRIES_QUERY_MAX_LENGTH
  ) {
    return null;
  }
  return query;
}

export function shouldRenderFileLinkChip(state: FileLinkExistenceState): boolean {
  return state === "exists" || state === "uncheckable";
}

export function resolveFileLinkExistenceState(input: {
  readonly canCheck: boolean;
  readonly metadataResult: AsyncResult.AsyncResult<FilesystemEntryMetadata | null, unknown> | null;
  readonly workspaceLookupPath: string | null;
  readonly cwd: string | undefined;
  readonly fallbackSearchResult: AsyncResult.AsyncResult<
    ProjectSearchEntriesResult,
    unknown
  > | null;
}): FileLinkExistenceState {
  if (!input.canCheck || input.metadataResult === null) return "uncheckable";

  const { metadataResult } = input;
  if (metadataResult._tag === "Initial") return "checking";
  if (metadataResult._tag === "Failure") {
    const previous = Option.getOrNull(metadataResult.previousSuccess);
    return previous !== null && previous.value !== null ? "exists" : "uncheckable";
  }
  if (metadataResult.value !== null) return "exists";

  const lookupQuery = workspaceFallbackLookupQuery(input.workspaceLookupPath, input.cwd);
  if (lookupQuery === null || input.cwd === undefined || input.workspaceLookupPath === null) {
    return "missing";
  }

  const { fallbackSearchResult } = input;
  if (fallbackSearchResult === null || fallbackSearchResult._tag === "Initial") {
    return "checking";
  }
  if (fallbackSearchResult._tag === "Failure") {
    const previous = Option.getOrNull(fallbackSearchResult.previousSuccess);
    if (
      previous !== null &&
      pickWorkspaceLinkMatch(input.workspaceLookupPath, input.cwd, previous.value.entries) !== null
    ) {
      return "exists";
    }
    return "uncheckable";
  }
  return pickWorkspaceLinkMatch(
    input.workspaceLookupPath,
    input.cwd,
    fallbackSearchResult.value.entries,
  ) !== null
    ? "exists"
    : "missing";
}
