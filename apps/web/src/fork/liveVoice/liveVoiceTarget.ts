import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";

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
import type { LiveVoiceSendOptions, LiveVoiceTarget } from "./liveVoiceSession";

export interface LiveVoiceDraftSeed {
  readonly projectId: ProjectId | null;
  readonly isLocalDraft: boolean;
  readonly title: string | null | undefined;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly createdAt: string;
}

export interface LiveVoiceTargetInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly ownerKey: string;
  readonly label: string | null | undefined;
  readonly draftTarget: ComposerThreadTarget;
  readonly createBlockReason?: string | null | undefined;
  readonly modelSelection: ModelSelection;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly draftSeed: LiveVoiceDraftSeed;
  readonly openDraftRoute: () => void;
  readonly openServerThread?: (params: ReturnType<typeof buildThreadRouteParams>) => void;
}

export const createBlocks = new Set<{ readonly key: string }>();

/** What live voice needs to send to and reopen a composer's thread, also once it is off screen. */
export function createLiveVoiceTarget(input: LiveVoiceTargetInput): LiveVoiceTarget | null {
  const { environmentId, threadId, ownerKey, draftTarget, draftSeed } = input;
  if (threadId === null) return null;

  const initialSelection = input.modelSelection;
  const lockedProvider = input.lockedProvider ?? null;
  const initialRuntimeMode = input.runtimeMode;
  const threadLabel = input.label?.trim() || "Untitled thread";
  const openServerThread = input.openServerThread;
  const openDraftRoute = input.openDraftRoute;
  let threadCreated = !draftSeed.isLocalDraft;

  const readSendOptions = (): LiveVoiceSendOptions | null => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(environmentId, threadId);
    if (input.createBlockReason) return null;
    for (const entry of createBlocks) if (entry.key === scopedThreadKey(threadRef)) return null;
    const details = appAtomRegistry.get(
      environmentThreadDetails.stateAtom({ environmentId, threadId }),
    );
    const serverProjection = Option.getOrUndefined(details.data);
    const serverThread = serverProjection?.thread;
    const threadShell = readThreadShell(threadRef);
    const draftSession = store.getDraftThread(draftTarget);
    const liveTarget = resolveLiveComposerDraftTarget(draftTarget);
    if (draftSeed.isLocalDraft) {
      const liveThread = draftSession ?? (typeof liveTarget === "string" ? null : liveTarget);
      if (liveThread?.environmentId !== environmentId || liveThread.threadId !== threadId) {
        return null;
      }
    }
    const isServerBound = Boolean(
      serverThread || threadShell || threadCreated || typeof liveTarget !== "string",
    );
    const composerDraft = store.getComposerDraft(
      draftSeed.isLocalDraft && isServerBound ? threadRef : (liveTarget ?? threadRef),
    );
    const activeProjectId =
      serverThread?.projectId ??
      threadShell?.projectId ??
      draftSession?.projectId ??
      draftSeed.projectId;
    const worktreePath =
      (serverThread
        ? serverThread.worktreePath
        : threadShell
          ? threadShell.worktreePath
          : draftSession
            ? draftSession.worktreePath
            : draftSeed.worktreePath) ?? null;
    const sameWorkspaceAsStart =
      activeProjectId === draftSeed.projectId && worktreePath === (draftSeed.worktreePath ?? null);
    const projectionRuntime =
      serverProjection && (threadShell === null || threadShell.runtime === null)
        ? deriveThreadStructureRuntime(serverProjection)
        : null;
    const threadStarted =
      threadHasStarted(threadShell) ||
      (serverProjection !== undefined &&
        (serverProjection.turnItems.length > 0 || projectionRuntime !== null));
    const sendConfig = resolveForkComposerSendConfig({
      environmentId,
      projectId: activeProjectId,
      worktreePath,
      draft: composerDraft,
      draftSession,
      threadModelSelection: serverThread?.modelSelection ?? threadShell?.modelSelection,
      threadProviderInstanceId:
        threadShell?.runtime?.providerInstanceId ?? projectionRuntime?.providerInstanceId,
      threadRuntimeMode: serverThread?.runtimeMode ?? threadShell?.runtimeMode,
      threadInteractionMode: serverThread?.interactionMode ?? threadShell?.interactionMode,
      threadStarted,
      fallbackModelSelection: sameWorkspaceAsStart ? initialSelection : null,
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

  return {
    environmentId,
    threadId,
    ownerKey,
    label: threadLabel,
    draftTarget,
    isLocalDraft: draftSeed.isLocalDraft,
    open,
    readSendOptions,
  };
}
