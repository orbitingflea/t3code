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
import { useLayoutEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import type { ComposerThreadTarget } from "../../composerDraftStore";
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

  // Keeps the latest model/runtime choice for whichever thread is currently mounted.
  const liveChoiceRef = useRef<{
    ownerKey: string;
    environmentId: EnvironmentId;
    threadId: ThreadId | null;
    modelSelection: ModelSelection;
    runtimeMode: RuntimeMode;
  }>({
    ownerKey: props.ownerKey,
    environmentId: props.environmentId,
    threadId: props.threadId,
    modelSelection: props.modelSelection,
    runtimeMode: props.runtimeMode,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the currently mounted thread's model and runtime selection for off-screen sends
  useLayoutEffect(() => {
    liveChoiceRef.current = {
      ownerKey: props.ownerKey,
      environmentId: props.environmentId,
      threadId: props.threadId,
      modelSelection: props.modelSelection,
      runtimeMode: props.runtimeMode,
    };
  });

  const isActiveHere =
    snapshot.phase !== "idle" &&
    snapshot.phase !== "error" &&
    matchesLiveVoiceTarget(snapshot.target, props.ownerKey, props.environmentId, props.threadId);
  const label = isActiveHere ? "End live voice" : "Start live voice";

  const handleClick = () => {
    if (isActiveHere) {
      void controller.hangUp();
      return;
    }
    const { environmentId, threadId, ownerKey, draftTarget, draftSeed } = props;
    if (props.disabled || threadId === null) return;

    const initialSelection = props.modelSelection;
    const initialRuntimeMode = props.runtimeMode;
    const threadLabel = props.label?.trim() || "Untitled thread";
    const draftTitle = draftSeed.title?.trim() || "New thread";
    const openServerThread = props.openServerThread;
    const openDraftRoute = props.openDraftRoute;

    const readSendOptions = (): LiveVoiceSendOptions | null => {
      const current = liveChoiceRef.current;
      const sameThreadMounted =
        current.ownerKey === ownerKey ||
        (current.environmentId === environmentId && current.threadId === threadId);
      const details = appAtomRegistry.get(
        environmentThreadDetails.stateAtom({ environmentId, threadId }),
      );
      const serverThread = Option.getOrUndefined(details.data)?.thread;
      const modelSelection = sameThreadMounted
        ? current.modelSelection
        : (serverThread?.modelSelection ?? initialSelection);
      const runtimeMode = sameThreadMounted
        ? current.runtimeMode
        : (serverThread?.runtimeMode ?? initialRuntimeMode);
      const interactionMode = serverThread?.interactionMode ?? "default";

      if (serverThread || !draftSeed.isLocalDraft) {
        return {
          modelSelection,
          runtimeMode,
          interactionMode,
        };
      }
      if (!draftSeed.projectId) return null;
      return {
        modelSelection,
        runtimeMode,
        interactionMode,
        titleSeed: threadLabel,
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
          },
        },
      };
    };

    const open = () => {
      if (openServerThread) {
        const details = appAtomRegistry.get(
          environmentThreadDetails.stateAtom({ environmentId, threadId }),
        );
        if (Option.isSome(details.data)) {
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
          aria-label={label}
          aria-pressed={isActiveHere}
          disabled={!isActiveHere && (props.disabled || props.threadId === null)}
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
