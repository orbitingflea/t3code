import { liveVoiceTurnContent } from "@t3tools/client-runtime/fork/live-voice-environment";
import type {
  LiveVoiceSessionDeps,
  LiveVoiceTarget,
} from "@t3tools/client-runtime/fork/live-voice-session";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import {
  addRecordingToDraft,
  saveRecording,
  trackDraftImport,
  uploadAttachmentsForSend,
} from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  releaseSavedModelPick,
  threadEnvironment,
} from "../../state/threads.ts";

function readThread(target: LiveVoiceTarget) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(target));
  if (thread === null) {
    throw new Error(mNow(msg("This thread is not ready to send voice messages.")));
  }
  return thread;
}

async function uploadRecording(target: LiveVoiceTarget, wav: Uint8Array<ArrayBuffer>) {
  const recording = await saveRecording(wav);
  try {
    const uploaded = await uploadAttachmentsForSend(target.environmentId, [recording]);
    if (uploaded._tag === "Failed") throw new Error(uploaded.message);
    return uploaded.references;
  } finally {
    discardAttachmentFiles([recording]);
  }
}

/** Sends one spoken message with the composer's picks; a running turn hears it at once. */
export const sendVoiceTurn: LiveVoiceSessionDeps["dispatchVoiceTurn"] = async ({
  target,
  messageId,
  wav,
  ...content
}) => {
  readThread(target);
  const attachments = wav === null ? [] : await uploadRecording(target, wav);
  const { runs, thread } = readThread(target).projection;
  const settings = appAtomRegistry.get(composerSettingsAtom(target));
  const pick = settings.modelSelection;
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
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
  });
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  if (pick) releaseSavedModelPick(target, pick);
};

/** Keeps an unsent utterance as a voice attachment in the thread's draft. */
export const saveUtteranceToDraft: LiveVoiceSessionDeps["attachUtteranceToDraft"] = (target, wav) =>
  trackDraftImport(target.ownerKey, () =>
    addRecordingToDraft(target.ownerKey, target.environmentId, wav),
  );
