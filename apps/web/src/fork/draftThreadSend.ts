import {
  parseScopedProjectKey,
  scopedProjectKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TreeChatCreateThreadInput } from "@t3tools/contracts/fork/treeChat";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { recallCheckoutIsRepo } from "../components/ChatView.logic";
import { resolveCompatibleRuntimeMode } from "../components/chat/runtimeModeConfig";
import { resolveComposerProviderModel } from "../components/chat/useComposerProviderModel";
import {
  checkoutPullRequestUrlToLink,
  DraftId,
  type ComposerThreadDraftState,
  type DraftThreadState,
} from "../composerDraftStore";
import { readEnvironmentSettings } from "../hooks/useSettings";
import { draftModelSelectionApplies } from "../lib/chatThreadActions";
import { draftSendGroup } from "../lib/draftThreadGroup";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";
import { readEnvironmentProviders } from "../state/environments";
import { filesystemEnvironment } from "../state/filesystem";
import { environmentProjects } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { chatGitStatusAtom, vcsEnvironment } from "../state/vcs";
import { DEFAULT_INTERACTION_MODE } from "../types";

export interface ForkComposerSendConfig {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export function findLocalDraftThreadId(
  draftThreadsByThreadKey: Record<string, DraftThreadState>,
  threadRef: ScopedThreadRef,
): DraftId | null {
  for (const [draftId, draftThread] of Object.entries(draftThreadsByThreadKey)) {
    if (
      draftThread.environmentId === threadRef.environmentId &&
      draftThread.threadId === threadRef.threadId
    ) {
      return DraftId.make(draftId);
    }
  }
  return null;
}

const projectHasRepositoryAtom = Atom.family((projectKey: string) =>
  Atom.make((get) => {
    const projectRef = parseScopedProjectKey(projectKey);
    const project = projectRef ? get(environmentProjects.projectAtom(projectRef)) : null;
    if (project === null) return true;
    const { environmentId, workspaceRoot } = project;
    const gitStatus = get(
      chatGitStatusAtom(vcsEnvironment.status({ environmentId, input: { cwd: workspaceRoot } })),
    );
    const isGitRepo =
      gitStatus?.isRepo ?? recallCheckoutIsRepo(environmentId, workspaceRoot) ?? true;
    if (isGitRepo || !project.trackedFolders?.length) return isGitRepo;
    const tracked = AsyncResult.getOrElse(
      get(filesystemEnvironment.listFolders({ environmentId, input: { projectId: project.id } })),
      () => null,
    );
    return tracked === null || tracked.folders.some((folder) => folder.state === "git");
  }),
);

const NO_NEW_WORKTREE_ATOM = Atom.make(false);

/** Whether the main composer would create a worktree for this draft; a project without a repository runs locally. */
export function draftCreatesWorktreeAtom(
  draftSession: DraftThreadState | null,
): Atom.Atom<boolean> {
  return draftSession?.envMode === "worktree" && !draftSession.worktreePath
    ? projectHasRepositoryAtom(
        scopedProjectKey(scopeProjectRef(draftSession.environmentId, draftSession.projectId)),
      )
    : NO_NEW_WORKTREE_ATOM;
}

export function getForkDraftCreateBlockReason(
  draftSession: DraftThreadState | null,
  createsWorktree: boolean,
): string | null {
  if (createsWorktree) {
    return "Send a first message from the composer to create the worktree first.";
  }
  if (checkoutPullRequestUrlToLink(draftSession) !== null) {
    return "Send a first message from the composer to link the checked-out pull request.";
  }
  return null;
}

export function resolveForkWorkspaceProviders(input: {
  readonly providers: ReadonlyArray<ServerProvider> | null | undefined;
  readonly workspaceRoot: string | null | undefined;
  readonly worktreePath: string | null | undefined;
}): ReadonlyArray<ServerProvider> | undefined {
  if (!input.providers) {
    return undefined;
  }
  const cwd = input.workspaceRoot
    ? projectScriptCwd({
        project: { cwd: input.workspaceRoot },
        worktreePath: input.worktreePath ?? null,
      })
    : null;
  return resolveProvidersForCwd(input.providers, cwd);
}

export function resolveForkProviderModelSelection(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly projectId: ProjectId | null;
  readonly project: Parameters<typeof resolveProjectSettings>[2];
  readonly draftModelState:
    | Pick<
        ComposerThreadDraftState,
        "modelSelectionByProvider" | "activeProvider" | "modelSelectionExplicit"
      >
    | null
    | undefined;
  readonly threadModelSelection?: ModelSelection | null | undefined;
  readonly threadProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly fallbackModelSelection?: ModelSelection | null | undefined;
  readonly threadStarted: boolean;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
}) {
  const projectSettings = resolveProjectSettings(
    input.settings,
    input.projectId,
    input.project,
  ).settings;
  const fallbackModelSelection =
    input.fallbackModelSelection &&
    input.fallbackModelSelection.instanceId !== NO_PROVIDER_MODEL_SELECTION.instanceId
      ? input.fallbackModelSelection
      : null;
  const threadModelSelection =
    input.threadModelSelection && !input.threadStarted
      ? resolveUnstartedThreadModelSelection(
          {
            modelSelection: input.threadModelSelection,
            latestRun: null,
            itemCount: 0,
            runtime: null,
          },
          input.providers,
          () =>
            resolveProjectDefaultProviderModelSelection(
              input.providers.filter((provider) => provider.installed),
              input.settings,
              input.projectId,
            ),
        )
      : (input.threadModelSelection ?? fallbackModelSelection);
  const resolved = resolveComposerProviderModel({
    providerStatuses: input.providers,
    settings: input.settings,
    activeProjectId: input.projectId,
    draftModelState: input.draftModelState,
    threadModelSelection,
    projectModelSelection: projectSettings.defaultModelSelection,
    threadStarted: input.threadStarted,
    candidateInstanceIds: [
      threadModelSelection?.instanceId,
      input.threadProviderInstanceId,
      projectSettings.defaultModelSelection?.instanceId,
    ],
    lockedProvider: input.lockedProvider ?? null,
    lockedInstanceId: threadModelSelection?.instanceId ?? input.threadProviderInstanceId,
  });
  return {
    resolved,
    modelSelection: resolved.selectedProviderEntry
      ? createModelSelection(
          resolved.selectedInstanceId,
          resolved.selectedModel,
          resolved.composerProviderState.modelOptionsForDispatch,
        )
      : null,
  };
}

export function resolveForkComposerSendConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly worktreePath?: string | null | undefined;
  readonly draft: ComposerThreadDraftState | null;
  readonly draftSession: DraftThreadState | null;
  readonly threadModelSelection?: ModelSelection | null | undefined;
  readonly threadProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly threadRuntimeMode?: RuntimeMode | null | undefined;
  readonly threadInteractionMode?: ProviderInteractionMode | null | undefined;
  readonly threadStarted: boolean;
  readonly fallbackModelSelection?: ModelSelection | null | undefined;
  readonly fallbackRuntimeMode?: RuntimeMode | null | undefined;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
}): ForkComposerSendConfig | null {
  const project = input.projectId
    ? readProject(scopeProjectRef(input.environmentId, input.projectId))
    : null;
  const rawProviders =
    appAtomRegistry.get(serverEnvironment.providersValueAtom(input.environmentId)) ??
    readEnvironmentProviders(input.environmentId);
  const providers = resolveForkWorkspaceProviders({
    providers: rawProviders,
    workspaceRoot: project?.workspaceRoot,
    worktreePath:
      input.worktreePath !== undefined ? input.worktreePath : input.draftSession?.worktreePath,
  });
  const settings = readEnvironmentSettings(input.environmentId);

  let modelSelection: ModelSelection;
  let supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  if (providers !== undefined) {
    const { resolved, modelSelection: resolvedModel } = resolveForkProviderModelSelection({
      providers,
      settings,
      projectId: input.projectId,
      project: project ?? undefined,
      draftModelState: input.draft,
      threadModelSelection: input.threadModelSelection,
      threadProviderInstanceId: input.threadProviderInstanceId,
      fallbackModelSelection: input.fallbackModelSelection,
      threadStarted: input.threadStarted,
      lockedProvider: input.lockedProvider,
    });
    if (resolvedModel === null) {
      return null;
    }
    modelSelection = resolvedModel;
    supportedRuntimeModes = resolved.selectedProviderEntry?.snapshot.supportedRuntimeModes;
  } else {
    const draftModelSelection =
      draftModelSelectionApplies(input.draft, input.threadStarted) && input.draft?.activeProvider
        ? (input.draft.modelSelectionByProvider[input.draft.activeProvider] ?? null)
        : null;
    const fallback =
      draftModelSelection ?? input.threadModelSelection ?? input.fallbackModelSelection;
    if (!fallback || fallback.instanceId === NO_PROVIDER_MODEL_SELECTION.instanceId) {
      return null;
    }
    modelSelection = fallback;
  }

  const rawRuntimeMode =
    input.draft?.runtimeMode ??
    input.threadRuntimeMode ??
    input.fallbackRuntimeMode ??
    resolveProjectSettings(settings, input.projectId).settings.defaultRuntimeMode;
  const runtimeMode = resolveCompatibleRuntimeMode(rawRuntimeMode, supportedRuntimeModes).mode;
  const interactionMode =
    input.draft?.interactionMode ??
    input.threadInteractionMode ??
    input.draftSession?.interactionMode ??
    DEFAULT_INTERACTION_MODE;

  return {
    modelSelection,
    runtimeMode,
    interactionMode,
  };
}

export function buildForkDraftCreateThread(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly title: string | null | undefined;
  readonly draftSession: DraftThreadState | null;
  readonly fallbackBranch?: string | null | undefined;
  readonly fallbackWorktreePath?: string | null | undefined;
  readonly sendConfig: ForkComposerSendConfig;
}):
  | { readonly kind: "ready"; readonly createThread: TreeChatCreateThreadInput }
  | { readonly kind: "unavailable"; readonly reason: string } {
  if (!input.projectId) {
    return { kind: "unavailable", reason: "No project is selected for this draft thread." };
  }
  const blockReason = getForkDraftCreateBlockReason(
    input.draftSession,
    appAtomRegistry.get(draftCreatesWorktreeAtom(input.draftSession)),
  );
  if (blockReason !== null) {
    return {
      kind: "unavailable",
      reason: blockReason,
    };
  }
  const sendGroup = draftSendGroup(input.draftSession?.group, input.environmentId);
  return {
    kind: "ready",
    createThread: {
      projectId: input.projectId,
      title: input.title?.trim() || "New thread",
      modelSelection: input.sendConfig.modelSelection,
      runtimeMode: input.sendConfig.runtimeMode,
      interactionMode: input.sendConfig.interactionMode,
      branch: input.draftSession ? input.draftSession.branch : (input.fallbackBranch ?? null),
      worktreePath: input.draftSession
        ? input.draftSession.worktreePath
        : (input.fallbackWorktreePath ?? null),
      ...(sendGroup ? { group: sendGroup } : {}),
    },
  };
}
