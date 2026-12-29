import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { liveVoiceTurnContent } from "@t3tools/client-runtime/fork/live-voice-environment";
import type {
  LiveVoiceSessionDeps,
  LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import {
  addRecordingToDraft,
  type DraftAttachment,
  saveRecording,
  trackDraftImport,
  uploadAttachmentsForSend,
} from "../../state/composerAttachments.ts";
import { newChatSent, newChatStarted } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentReadyAtom, threadPendingMessageAtom } from "../../state/threadOutbox.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  releaseSavedModelPick,
  threadEnvironment,
  undeliveredThreadKeysAtom,
} from "../../state/threads.ts";
import { liveVoiceConnectionAtom } from "../../state/voice.ts";
import { createThreadOpeningAtom, waitForThreadOpened } from "./liveVoiceOpening.ts";

export interface ComposerVoiceTarget extends LiveVoiceTarget {
  /** Creates a new chat's thread from its first message; resolves why it could not, or null. */
  readonly startThread?:
    | ((
        recording: DraftAttachment,
        context: OrchestrationMessageContext,
        messageId: MessageId,
      ) => Promise<string | null>)
    | undefined;
  /** Lists this unstarted new chat as Unsent so an attached failed recording stays reachable. */
  readonly persistUnsentTarget?: (() => void) | undefined;
}

/** Whether a thread that was just created is still on its way here. */
const threadOpeningAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key)!;
  return createThreadOpeningAtom({
    hasThread: (get) => get(environmentThreadDetails.threadAtom(ref)) !== null,
    hasError: (get) => get(environmentThreadDetails.errorAtom(ref)) !== null,
    deleted: (get) => get(environmentThreadDetails.statusAtom(ref)) === "deleted",
    connected: (get) => get(liveVoiceConnectionAtom(ref.environmentId)) !== null,
    hasShell: (get) => get(environmentThreadShells.threadShellAtom(ref)) !== null,
    pendingMessage: (get) => get(threadPendingMessageAtom(key)),
    undelivered: (get) => get(undeliveredThreadKeysAtom).has(key),
    outboxReady: (get) => get(environmentReadyAtom(ref.environmentId)),
  });
});

function threadOpened(target: LiveVoiceTarget, signal: AbortSignal): Promise<void> {
  return waitForThreadOpened(appAtomRegistry, threadOpeningAtom(scopedThreadKey(target)), signal);
}

function readThread(target: LiveVoiceTarget) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(target));
  if (thread === null) {
    throw new Error(mNow(msg("This thread is not ready to send voice messages.")));
  }
  return thread;
}

async function uploadRecording(
  target: LiveVoiceTarget,
  wav: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  const recording = await saveRecording(wav);
  try {
    const uploaded = await uploadAttachmentsForSend(target.environmentId, [recording], signal);
    if (uploaded._tag === "Failed") throw new Error(uploaded.message);
    return uploaded.references;
  } finally {
    discardAttachmentFiles([recording]);
  }
}

type VoiceTurn = Parameters<LiveVoiceSessionDeps<ComposerVoiceTarget>["dispatchVoiceTurn"]>[0];

/** Sends one spoken message with the composer's picks; the first one in a new chat creates it. */
export async function sendVoiceTurn(turn: VoiceTurn): Promise<void> {
  const { target, messageId, wav, signal, ...content } = turn;
  if (target.startThread && wav !== null && !newChatStarted(target)) {
    const recording = await saveRecording(wav);
    // A typed first message may be creating the thread right now.
    await newChatSent(target.threadId);
    let failure: string | null = null;
    if (!signal.aborted && !newChatStarted(target)) {
      const { context } = liveVoiceTurnContent({ hasAudio: true, ...content });
      failure = await target.startThread(recording, context, messageId);
      if (failure === null) return;
    }
    discardAttachmentFiles([recording]);
    if (failure !== null) throw new Error(failure);
    signal.throwIfAborted();
  }
  const release = appAtomRegistry.mount(environmentThreadDetails.threadAtom(target));
  try {
    await threadOpened(target, signal);
    signal.throwIfAborted();
    await sendToThread(turn);
  } finally {
    release();
  }
}

/** A running turn hears the message at once. */
async function sendToThread(turn: VoiceTurn): Promise<void> {
  const { target, messageId, wav, signal, ...content } = turn;
  readThread(target);
  const attachments = wav === null ? [] : await uploadRecording(target, wav, signal);
  signal.throwIfAborted();
  const { runs, thread } = readThread(target).projection;
  const settings = appAtomRegistry.get(composerSettingsAtom(target));
  const pick = settings.modelSelection;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        message: {
          messageId,
          role: "user",
          attachments,
          ...liveVoiceTurnContent({ hasAudio: wav !== null, ...content }),
        },
        ...(pick && !modelSelectionsEqual(pick, thread.modelSelection)
          ? { modelSelection: pick }
          : {}),
        runtimeMode: settings.runtimeMode ?? thread.runtimeMode,
        interactionMode: thread.interactionMode,
        dispatchMode: runs.some((run) => run.completedAt === null) ? "steer" : "auto",
        waitForSession: true,
      },
    },
    { signal },
  );
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  if (pick) releaseSavedModelPick(target, pick);
}

/** Keeps an unsent utterance as a voice attachment in the thread's draft. */
export const saveUtteranceToDraft: LiveVoiceSessionDeps<ComposerVoiceTarget>["attachUtteranceToDraft"] =
  (target, wav) =>
    trackDraftImport(target.ownerKey, async () => {
      await addRecordingToDraft(target.ownerKey, target.environmentId, wav);
      if (!newChatStarted(target)) target.persistUnsentTarget?.();
    });
