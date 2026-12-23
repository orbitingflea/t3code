import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import { AudioLinesIcon, PhoneIcon } from "lucide-react";
import { useSyncExternalStore, type PointerEvent } from "react";

import { resolveCompatibleRuntimeMode } from "../../components/chat/runtimeModeConfig";
import { resolveComposerProviderModel } from "../../components/chat/useComposerProviderModel";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { readEnvironmentSettings } from "../../hooks/useSettings";
import { draftModelSelectionApplies, threadHasStarted } from "../../lib/chatThreadActions";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProject, readThreadShell } from "../../state/entities";
import { readEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  liveVoiceSession,
  matchesLiveVoiceTarget,
  type LiveVoiceSendOptions,
  type LiveVoiceSessionController,
} from "./liveVoiceSession";
import type { LiveVoiceReplyMode } from "./spokenCallPromptCompat";

const keepFocus = (event: PointerEvent) => event.preventDefault();

export interface LiveVoiceDraftSeed {
  readonly projectId: ProjectId | null;
  readonly isLocalDraft: boolean;
  readonly title: string | null | undefined;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly createdAt: string;
}

export interface LiveVoiceToggleButtonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly ownerKey: string;
  readonly label: string | null | undefined;
  readonly draftTarget: ComposerThreadTarget;
  readonly disabled: boolean;
  readonly pendingNewWorktree?: boolean | undefined;
  readonly modelSelection: ModelSelection;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly draftSeed: LiveVoiceDraftSeed;
  readonly openDraftRoute: () => void;
  readonly openServerThread?: (params: ReturnType<typeof buildThreadRouteParams>) => void;
  readonly controller?: LiveVoiceSessionController;
  readonly mode?: LiveVoiceReplyMode;
}

export function LiveVoiceToggleButton(props: LiveVoiceToggleButtonProps) {
  const controller = props.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const pendingNewWorktree = props.pendingNewWorktree === true;
  const mode: LiveVoiceReplyMode = props.mode ?? "text";
  const isSpoken = mode === "spoken";

  const isActiveHere =
    snapshot.phase !== "idle" &&
    snapshot.phase !== "error" &&
    snapshot.mode === mode &&
    matchesLiveVoiceTarget(snapshot.target, props.environmentId, props.threadId);
  const isDisabled =
    !isActiveHere && (props.disabled || props.threadId === null || pendingNewWorktree);
  const startLabel = isSpoken ? "Start voice call" : "Start live voice";
  const endLabel = isSpoken ? "End voice call" : "End live voice";
  const label = isActiveHere
    ? endLabel
    : pendingNewWorktree
      ? isSpoken
        ? "Send a first message to create the worktree before starting a voice call"
        : "Send a first message to create the worktree before starting live voice"
      : startLabel;

  const handleClick = () => {
    if (isActiveHere) {
      void controller.hangUp();
      return;
    }
    const { environmentId, threadId, ownerKey, draftTarget, draftSeed } = props;
    if (isDisabled || threadId === null) return;

    const initialSelection = props.modelSelection;
    const lockedProvider = props.lockedProvider ?? null;
    const initialRuntimeMode = props.runtimeMode;
    const threadLabel = props.label?.trim() || "Untitled thread";
    const openServerThread = props.openServerThread;
    const openDraftRoute = props.openDraftRoute;
    let threadCreated = !draftSeed.isLocalDraft;

    const readSendOptions = (): LiveVoiceSendOptions | null => {
      const store = useComposerDraftStore.getState();
      const threadRef = scopeThreadRef(environmentId, threadId);
      const details = appAtomRegistry.get(
        environmentThreadDetails.stateAtom({ environmentId, threadId }),
      );
      const serverThread = Option.getOrUndefined(details.data)?.thread;
      const threadShell = readThreadShell(threadRef);
      const draftSession = store.getDraftThread(draftTarget);
      const promotedTarget =
        typeof draftTarget === "string" ? store.getPromotedDraftRedirect(draftTarget) : null;
      if (
        promotedTarget &&
        (promotedTarget.environmentId !== environmentId || promotedTarget.threadId !== threadId)
      ) {
        return null;
      }
      const isServerBound = Boolean(serverThread || threadShell || threadCreated || promotedTarget);
      if (
        !isServerBound &&
        draftSession &&
        (draftSession.environmentId !== environmentId || draftSession.threadId !== threadId)
      ) {
        return null;
      }

      const liveTarget = resolveLiveComposerDraftTarget(draftTarget);
      const composerDraft = store.getComposerDraft(
        draftSeed.isLocalDraft && isServerBound
          ? threadRef
          : (liveTarget ?? (isServerBound ? threadRef : draftTarget)),
      );
      const threadStarted = threadHasStarted(threadShell);
      const threadModelSelection = serverThread?.modelSelection ?? threadShell?.modelSelection;
      const activeProjectId =
        serverThread?.projectId ??
        threadShell?.projectId ??
        draftSession?.projectId ??
        draftSeed.projectId;
      const project = activeProjectId
        ? readProject(scopeProjectRef(environmentId, activeProjectId))
        : null;
      const cwd = project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath:
              serverThread?.worktreePath ??
              threadShell?.worktreePath ??
              draftSession?.worktreePath ??
              draftSeed.worktreePath,
          })
        : null;
      const rawProviders =
        appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ??
        readEnvironmentProviders(environmentId);
      const providers = rawProviders ? resolveProvidersForCwd(rawProviders, cwd) : undefined;
      let modelSelection: ModelSelection;
      if (providers && providers.length > 0) {
        const settings = readEnvironmentSettings(environmentId);
        const projectDefaultModelSelection = resolveProjectSettings(
          settings,
          activeProjectId,
          project ?? undefined,
        ).settings.defaultModelSelection;
        const resolved = resolveComposerProviderModel({
          providerStatuses: providers,
          settings,
          activeProjectId,
          draftModelState: composerDraft,
          threadModelSelection,
          projectModelSelection: projectDefaultModelSelection,
          threadStarted,
          candidateInstanceIds: [
            threadModelSelection?.instanceId,
            threadShell?.providerInstanceId,
            projectDefaultModelSelection?.instanceId,
            initialSelection.instanceId,
          ],
          lockedProvider,
          lockedInstanceId: threadModelSelection?.instanceId ?? threadShell?.providerInstanceId,
        });
        if (!resolved.selectedProviderEntry) {
          return null;
        }
        modelSelection = createModelSelection(
          resolved.selectedInstanceId,
          resolved.selectedModel,
          resolved.composerProviderState.modelOptionsForDispatch,
        );
      } else {
        const draftModelSelection =
          draftModelSelectionApplies(composerDraft, threadStarted) && composerDraft?.activeProvider
            ? (composerDraft.modelSelectionByProvider[composerDraft.activeProvider] ?? null)
            : null;
        modelSelection = draftModelSelection ?? threadModelSelection ?? initialSelection;
      }
      const rawRuntimeMode =
        composerDraft?.runtimeMode ??
        serverThread?.runtimeMode ??
        threadShell?.runtimeMode ??
        draftSession?.runtimeMode ??
        initialRuntimeMode;
      const supportedRuntimeModes = providers?.find(
        (provider) => provider.instanceId === modelSelection.instanceId,
      )?.supportedRuntimeModes;
      const runtimeMode = resolveCompatibleRuntimeMode(rawRuntimeMode, supportedRuntimeModes).mode;
      const interactionMode =
        composerDraft?.interactionMode ??
        serverThread?.interactionMode ??
        threadShell?.interactionMode ??
        draftSession?.interactionMode ??
        "default";

      if (isServerBound) {
        return {
          modelSelection,
          runtimeMode,
          interactionMode,
        };
      }
      if (!activeProjectId) return null;
      if (draftSession?.envMode === "worktree" && !draftSession.worktreePath) {
        return null;
      }
      const activeDraftTitle = draftSeed.title?.trim() || "New thread";
      const sendGroup = draftSendGroup(draftSession?.group, environmentId);
      return {
        modelSelection,
        runtimeMode,
        interactionMode,
        titleSeed: threadLabel,
        onDispatched: () => {
          threadCreated = true;
        },
        bootstrap: {
          createThread: {
            projectId: activeProjectId,
            title: activeDraftTitle,
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: draftSession ? draftSession.branch : draftSeed.branch,
            worktreePath: draftSession ? draftSession.worktreePath : draftSeed.worktreePath,
            createdAt: draftSession?.createdAt ?? draftSeed.createdAt,
            ...(sendGroup ? { group: sendGroup } : {}),
          },
        },
      };
    };

    const open = () => {
      if (openServerThread) {
        const threadRef = scopeThreadRef(environmentId, threadId);
        const details = appAtomRegistry.get(
          environmentThreadDetails.stateAtom({ environmentId, threadId }),
        );
        const promotedTarget =
          typeof draftTarget === "string"
            ? useComposerDraftStore.getState().getPromotedDraftRedirect(draftTarget)
            : null;
        if (
          Option.isSome(details.data) ||
          readThreadShell(threadRef) !== null ||
          threadCreated ||
          (promotedTarget?.environmentId === environmentId && promotedTarget.threadId === threadId)
        ) {
          openServerThread(buildThreadRouteParams(threadRef));
          return;
        }
      }
      openDraftRoute();
    };

    void controller.start(
      {
        environmentId,
        threadId,
        ownerKey,
        label: threadLabel,
        draftTarget,
        isLocalDraft: draftSeed.isLocalDraft,
        open,
        readSendOptions,
      },
      { mode },
    );
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={isActiveHere ? "secondary" : "ghost"}
          aria-label={isActiveHere ? endLabel : startLabel}
          aria-pressed={isActiveHere}
          disabled={isDisabled}
          onPointerDown={keepFocus}
          onClick={handleClick}
          className="shrink-0"
        />
      }
      label={label}
    >
      {isSpoken ? <PhoneIcon /> : <AudioLinesIcon />}
    </SharedTooltipTrigger>
  );
}

export function SpokenCallToggleButton(props: Omit<LiveVoiceToggleButtonProps, "mode">) {
  return <LiveVoiceToggleButton {...props} mode="spoken" />;
}

export function LiveVoiceModeButtons(props: Omit<LiveVoiceToggleButtonProps, "mode">) {
  return (
    <>
      <LiveVoiceToggleButton {...props} mode="text" />
      <SpokenCallToggleButton {...props} />
    </>
  );
}
