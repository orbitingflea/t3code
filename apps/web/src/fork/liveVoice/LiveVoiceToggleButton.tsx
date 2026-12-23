import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AudioLinesIcon } from "lucide-react";
import { useLayoutEffect, useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  liveVoiceSession,
  matchesLiveVoiceTarget,
  type LiveVoiceSendOptions,
  type LiveVoiceSessionController,
} from "./liveVoiceSession";

const keepFocus = (event: PointerEvent) => event.preventDefault();

interface MountedComposerChoice {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}

// Tracks the latest model/runtime selection of whichever composer is currently mounted for each
// (environmentId, threadId) pair, surviving composer unmounts and remounts across thread switches.
const liveComposerChoices = new Map<string, MountedComposerChoice>();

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
  const draftThread = useComposerDraftStore((store) =>
    props.draftSeed.isLocalDraft ? store.getDraftThread(props.draftTarget) : null,
  );

  const threadKey =
    props.threadId === null
      ? null
      : scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the currently mounted thread's model and runtime selection across composer remounts
  useLayoutEffect(() => {
    if (threadKey === null) return;
    const entry: MountedComposerChoice = {
      modelSelection: props.modelSelection,
      runtimeMode: props.runtimeMode,
    };
    liveComposerChoices.set(threadKey, entry);
    return () => {
      if (liveComposerChoices.get(threadKey) === entry) {
        liveComposerChoices.delete(threadKey);
      }
    };
  }, [threadKey, props.modelSelection, props.runtimeMode]);

  const isActiveHere =
    snapshot.phase !== "idle" &&
    snapshot.phase !== "error" &&
    matchesLiveVoiceTarget(snapshot.target, props.environmentId, props.threadId);
  const pendingNewWorktree =
    props.draftSeed.isLocalDraft &&
    draftThread?.envMode === "worktree" &&
    !draftThread.worktreePath;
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
    if (isDisabled || threadId === null || threadKey === null) return;

    const initialSelection = props.modelSelection;
    const initialRuntimeMode = props.runtimeMode;
    const threadLabel = props.label?.trim() || "Untitled thread";
    const draftTitle = draftSeed.title?.trim() || "New thread";
    const initialDraftGroup = draftThread?.group;
    const openServerThread = props.openServerThread;
    const openDraftRoute = props.openDraftRoute;
    let threadCreated = !draftSeed.isLocalDraft;

    const readSendOptions = (): LiveVoiceSendOptions | null => {
      const mountedChoice = liveComposerChoices.get(threadKey);
      const details = appAtomRegistry.get(
        environmentThreadDetails.stateAtom({ environmentId, threadId }),
      );
      const serverThread = Option.getOrUndefined(details.data)?.thread;
      const modelSelection =
        mountedChoice?.modelSelection ?? serverThread?.modelSelection ?? initialSelection;
      const runtimeMode =
        mountedChoice?.runtimeMode ?? serverThread?.runtimeMode ?? initialRuntimeMode;
      const interactionMode = serverThread?.interactionMode ?? "default";

      if (serverThread || threadCreated) {
        return {
          modelSelection,
          runtimeMode,
          interactionMode,
        };
      }
      if (!draftSeed.projectId) return null;
      const sendGroup = draftSendGroup(initialDraftGroup, environmentId);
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
            projectId: draftSeed.projectId,
            title: draftTitle,
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: draftSeed.branch,
            worktreePath: draftSeed.worktreePath,
            createdAt: draftSeed.createdAt,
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
