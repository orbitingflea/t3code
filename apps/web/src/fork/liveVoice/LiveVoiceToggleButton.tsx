import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AudioLinesIcon } from "lucide-react";
import { useSyncExternalStore, type PointerEvent } from "react";

import { resolveCompatibleRuntimeMode } from "../../components/chat/runtimeModeConfig";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { draftModelSelectionApplies, threadHasStarted } from "../../lib/chatThreadActions";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { readEnvironmentProviders } from "../../state/environments";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  liveVoiceSession,
  matchesLiveVoiceTarget,
  type LiveVoiceSendOptions,
  type LiveVoiceSessionController,
} from "./liveVoiceSession";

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
  readonly runtimeMode: RuntimeMode;
  readonly draftSeed: LiveVoiceDraftSeed;
  readonly openDraftRoute: () => void;
  readonly openServerThread?: (params: ReturnType<typeof buildThreadRouteParams>) => void;
  readonly controller?: LiveVoiceSessionController;
}

export function LiveVoiceToggleButton(props: LiveVoiceToggleButtonProps) {
  const controller = props.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const pendingNewWorktree = props.pendingNewWorktree === true;

  const isActiveHere =
    snapshot.phase !== "idle" &&
    snapshot.phase !== "error" &&
    matchesLiveVoiceTarget(snapshot.target, props.environmentId, props.threadId);
  const isDisabled =
    !isActiveHere && (props.disabled || props.threadId === null || pendingNewWorktree);
  const label = isActiveHere
    ? "End live voice"
    : pendingNewWorktree
      ? "Send a first message to create the worktree before starting live voice"
      : "Start live voice";

  const handleClick = () => {
    if (isActiveHere) {
      void controller.hangUp();
      return;
    }
    const { environmentId, threadId, ownerKey, draftTarget, draftSeed } = props;
    if (isDisabled || threadId === null) return;

    const initialSelection = props.modelSelection;
    const initialRuntimeMode = props.runtimeMode;
    const threadLabel = props.label?.trim() || "Untitled thread";
    const openServerThread = props.openServerThread;
    const openDraftRoute = props.openDraftRoute;
    let threadCreated = !draftSeed.isLocalDraft;

    const readSendOptions = (): LiveVoiceSendOptions | null => {
      const store = useComposerDraftStore.getState();
      const composerDraft = store.getComposerDraft(draftTarget);
      const draftSession = store.getDraftThread(draftTarget);
      const threadRef = scopeThreadRef(environmentId, threadId);
      const details = appAtomRegistry.get(
        environmentThreadDetails.stateAtom({ environmentId, threadId }),
      );
      const serverThread = Option.getOrUndefined(details.data)?.thread;
      if (
        !serverThread &&
        !threadCreated &&
        draftSession &&
        draftSession.environmentId !== environmentId
      ) {
        return null;
      }

      const threadStarted = threadHasStarted(readThreadShell(threadRef));
      const draftModelSelection =
        draftModelSelectionApplies(composerDraft, threadStarted) && composerDraft?.activeProvider
          ? (composerDraft.modelSelectionByProvider[composerDraft.activeProvider] ?? null)
          : null;
      const modelSelection =
        draftModelSelection ?? serverThread?.modelSelection ?? initialSelection;
      const rawRuntimeMode =
        composerDraft?.runtimeMode ??
        serverThread?.runtimeMode ??
        draftSession?.runtimeMode ??
        initialRuntimeMode;
      const supportedRuntimeModes = readEnvironmentProviders(environmentId)?.find(
        (provider) => provider.instanceId === modelSelection.instanceId,
      )?.supportedRuntimeModes;
      const runtimeMode = resolveCompatibleRuntimeMode(rawRuntimeMode, supportedRuntimeModes).mode;
      const interactionMode =
        composerDraft?.interactionMode ??
        serverThread?.interactionMode ??
        draftSession?.interactionMode ??
        "default";

      if (serverThread || threadCreated) {
        return {
          modelSelection,
          runtimeMode,
          interactionMode,
        };
      }
      const activeProjectId = draftSession?.projectId ?? draftSeed.projectId;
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
        const details = appAtomRegistry.get(
          environmentThreadDetails.stateAtom({ environmentId, threadId }),
        );
        if (Option.isSome(details.data) || threadCreated) {
          openServerThread(buildThreadRouteParams(scopeThreadRef(environmentId, threadId)));
          return;
        }
      }
      openDraftRoute();
    };

    void controller.start({
      environmentId,
      threadId,
      ownerKey,
      label: threadLabel,
      draftTarget,
      open,
      readSendOptions,
    });
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={isActiveHere ? "secondary" : "ghost"}
          aria-label={isActiveHere ? "End live voice" : "Start live voice"}
          aria-pressed={isActiveHere}
          disabled={isDisabled}
          onPointerDown={keepFocus}
          onClick={handleClick}
          className="shrink-0"
        />
      }
      label={label}
    >
      <AudioLinesIcon />
    </SharedTooltipTrigger>
  );
}
