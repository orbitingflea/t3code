import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { WORKSPACE_BASENAME_LOOKUP_LIMIT } from "@t3tools/client-runtime/workspace-basename-lookup";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { use, useContext, useEffect, useEffectEvent, useRef, type ReactNode } from "react";

import { WorkspaceMutationIdContext } from "../components/chat/ChatMarkdownMedia";
import { environmentCatalog } from "../connection/catalog";
import { FileMetadataThreadContext } from "../hooks/FileMetadataThreadProvider";
import { getFileMetadataQueryAtom } from "../hooks/useFileMetadata";
import type { MarkdownFileLinkMeta } from "../markdown-links";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  type FileLinkExistenceState,
  resolveFileLinkExistenceState,
  resolveLiteralMetadataPath,
  shouldRenderFileLinkChip,
  workspaceFallbackLookupQuery,
} from "./fileLinkExistence";

const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    return Option.exists(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      (state) => state.phase === "connected",
    );
  }).pipe(Atom.withLabel(`file-link-existence-connected:${environmentId}`)),
);

const EMPTY_ASYNC_RESULT_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("file-link-existence:empty"),
);

interface InvalidateBatch {
  readonly run: (paths: ReadonlyArray<string>) => void;
  readonly paths: Set<string>;
}

// Coalesce missing-path invalidations triggered in one commit so a workspace mutation
// issues one command per environment and lets RequestResolver batch the re-stats.
const pendingInvalidations = new Map<unknown, Map<EnvironmentId, InvalidateBatch>>();

function scheduleFileMetadataInvalidation(
  registry: unknown,
  environmentId: EnvironmentId,
  path: string,
  run: (paths: ReadonlyArray<string>) => void,
) {
  if (pendingInvalidations.size === 0) queueMicrotask(flushFileMetadataInvalidations);
  let byEnvironment = pendingInvalidations.get(registry);
  if (!byEnvironment) {
    byEnvironment = new Map();
    pendingInvalidations.set(registry, byEnvironment);
  }
  let batch = byEnvironment.get(environmentId);
  if (!batch) {
    batch = { run, paths: new Set() };
    byEnvironment.set(environmentId, batch);
  }
  batch.paths.add(path);
}

function flushFileMetadataInvalidations() {
  const groups = [...pendingInvalidations.values()];
  pendingInvalidations.clear();
  for (const byEnvironment of groups) {
    for (const batch of byEnvironment.values()) {
      batch.run([...batch.paths]);
    }
  }
}

function useFileLinkExistenceState(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd?: string | undefined;
  readonly filePath: string;
  readonly workspaceLookupPath: string | null;
  readonly workspaceMutationId?: string | null | undefined;
}): FileLinkExistenceState {
  const { environmentId, cwd, filePath, workspaceLookupPath } = input;
  const isConnected = useAtomValue(environmentConnectedAtom(environmentId));
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const metadataThreadRef = use(FileMetadataThreadContext);
  const threadWorkspaceMutationId = use(WorkspaceMutationIdContext);
  const effectiveWorkspaceMutationId =
    input.workspaceMutationId ?? threadWorkspaceMutationId ?? null;

  const canCheck = environmentId !== null && isConnected && canReadFilesystem;
  const metadataAtom =
    canCheck && environmentId !== null
      ? getFileMetadataQueryAtom(environmentId, filePath, cwd, metadataThreadRef, true)
      : null;
  const rawMetadataResult = useAtomValue(metadataAtom ?? EMPTY_ASYNC_RESULT_ATOM);
  const metadataResult = metadataAtom !== null ? rawMetadataResult : null;

  const literalMissed =
    metadataResult !== null && metadataResult._tag === "Success" && metadataResult.value === null;
  const lookupQuery = literalMissed ? workspaceFallbackLookupQuery(workspaceLookupPath, cwd) : null;
  const fallbackSearchAtom =
    literalMissed && lookupQuery !== null && environmentId !== null && cwd !== undefined
      ? projectEnvironment.searchEntries({
          environmentId,
          input: {
            cwd,
            query: lookupQuery,
            limit: WORKSPACE_BASENAME_LOOKUP_LIMIT,
            kind: "file",
          },
        })
      : null;
  const rawFallbackSearchResult = useAtomValue(fallbackSearchAtom ?? EMPTY_ASYNC_RESULT_ATOM);
  const fallbackSearchResult = fallbackSearchAtom !== null ? rawFallbackSearchResult : null;

  const state = resolveFileLinkExistenceState({
    canCheck,
    metadataResult,
    workspaceLookupPath,
    cwd,
    fallbackSearchResult,
  });

  const registry = useContext(RegistryContext);
  const invalidateMetadata = useAtomCommand(projectEnvironment.invalidateFileMetadata, {
    reportFailure: false,
  });
  const refreshFallbackSearch = useAtomRefresh(fallbackSearchAtom ?? EMPTY_ASYNC_RESULT_ATOM);

  const invalidationPath =
    canCheck && environmentId !== null && metadataAtom !== null
      ? resolveLiteralMetadataPath(filePath, cwd)
      : null;
  const mutationScopeKey =
    environmentId !== null && invalidationPath !== null
      ? `${environmentId}\u0000${invalidationPath}`
      : null;
  const previousMutationRef = useRef<{
    readonly scopeKey: string | null;
    readonly mutationId: string | null;
  }>({
    scopeKey: mutationScopeKey,
    mutationId: effectiveWorkspaceMutationId,
  });

  const recheckMissingOnMutation = useEffectEvent(() => {
    if (
      environmentId === null ||
      invalidationPath === null ||
      (state !== "missing" && state !== "checking")
    ) {
      return;
    }
    scheduleFileMetadataInvalidation(registry, environmentId, invalidationPath, (paths) => {
      void invalidateMetadata({ environmentId, input: { paths } });
    });
    if (fallbackSearchAtom !== null) {
      refreshFallbackSearch();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rechecks missing file link targets when workspace files change
  useEffect(() => {
    const previous = previousMutationRef.current;
    previousMutationRef.current = {
      scopeKey: mutationScopeKey,
      mutationId: effectiveWorkspaceMutationId,
    };
    if (
      mutationScopeKey === null ||
      previous.scopeKey !== mutationScopeKey ||
      effectiveWorkspaceMutationId === null ||
      previous.mutationId === effectiveWorkspaceMutationId
    ) {
      return;
    }
    recheckMissingOnMutation();
  }, [mutationScopeKey, effectiveWorkspaceMutationId]);

  return state;
}

export function VerifiedFileLink(props: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd?: string | undefined;
  readonly fileLinkMeta: Pick<MarkdownFileLinkMeta, "filePath" | "workspaceLookupPath">;
  readonly workspaceMutationId?: string | null | undefined;
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}) {
  const state = useFileLinkExistenceState({
    environmentId: props.environmentId,
    cwd: props.cwd,
    filePath: props.fileLinkMeta.filePath,
    workspaceLookupPath: props.fileLinkMeta.workspaceLookupPath,
    workspaceMutationId: props.workspaceMutationId,
  });
  return shouldRenderFileLinkChip(state) ? props.children : props.fallback;
}

export function markdownFileLinkFallback(
  source: string,
  label: string,
  children: ReactNode,
  fallbackText: string,
): ReactNode {
  return (
    <span data-markdown-copy={source.startsWith("[") && source.includes("](") ? source : undefined}>
      {label ? children : fallbackText}
    </span>
  );
}
