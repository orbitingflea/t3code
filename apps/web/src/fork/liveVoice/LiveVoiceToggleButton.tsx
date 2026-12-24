import { matchesLiveVoiceTarget } from "@t3tools/client-runtime/fork/live-voice-session";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import { AudioLinesIcon, PhoneIcon } from "lucide-react";
import { useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { threadHasStarted } from "../../lib/chatThreadActions";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { buildForkDraftCreateThread, resolveForkComposerSendConfig } from "../draftThreadSend";
import {
  liveVoiceSession,
  type LiveVoiceSendOptions,
  type WebLiveVoiceSession,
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
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly draftSeed: LiveVoiceDraftSeed;
  readonly openDraftRoute: () => void;
  readonly openServerThread?: (params: ReturnType<typeof buildThreadRouteParams>) => void;
  readonly controller?: WebLiveVoiceSession;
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
      const activeProjectId =
        serverThread?.projectId ??
        threadShell?.projectId ??
        draftSession?.projectId ??
        draftSeed.projectId;
      const sendConfig = resolveForkComposerSendConfig({
        environmentId,
        projectId: activeProjectId,
        worktreePath:
          serverThread?.worktreePath ??
          threadShell?.worktreePath ??
          draftSession?.worktreePath ??
          draftSeed.worktreePath,
        draft: composerDraft,
        draftSession,
        threadModelSelection: serverThread?.modelSelection ?? threadShell?.modelSelection,
        threadProviderInstanceId: threadShell?.providerInstanceId,
        threadRuntimeMode: serverThread?.runtimeMode ?? threadShell?.runtimeMode,
        threadInteractionMode: serverThread?.interactionMode ?? threadShell?.interactionMode,
        threadStarted: threadHasStarted(threadShell),
        fallbackModelSelection: initialSelection,
        fallbackRuntimeMode: initialRuntimeMode,
        lockedProvider,
      });
      if (sendConfig === null) {
        return null;
      }

      if (isServerBound) {
        return sendConfig;
      }
      const draftCreate = buildForkDraftCreateThread({
        environmentId,
        projectId: activeProjectId,
        title: draftSeed.title,
        draftSession,
        fallbackBranch: draftSeed.branch,
        fallbackWorktreePath: draftSeed.worktreePath,
        sendConfig,
      });
      if (draftCreate.kind !== "ready") {
        return null;
      }
      return {
        ...sendConfig,
        titleSeed: threadLabel,
        onDispatched: () => {
          threadCreated = true;
        },
        bootstrap: {
          createThread: {
            ...draftCreate.createThread,
            createdAt: draftSession?.createdAt ?? draftSeed.createdAt,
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
