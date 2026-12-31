import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { resolveSpokenCallSpeechSettings } from "@t3tools/client-runtime/fork/spoken-call-speech";
import {
  createLiveVoiceEnvironmentDeps,
  liveVoiceTurnContent,
} from "@t3tools/client-runtime/fork/live-voice-environment";
import type { LiveVoiceSessionDeps } from "@t3tools/client-runtime/fork/live-voice-session";
import { createSpokenCallBridge } from "@t3tools/client-runtime/fork/spoken-call-bridge";
import { SpokenCallPlaybackController } from "@t3tools/client-runtime/fork/spoken-call-playback";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeLiveVoiceSelectedText } from "@t3tools/shared/fork/liveVoicePrompt";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import { createComposerFileAttachment } from "../../components/chat/composerAttachmentFiles";
import { recordingFile } from "../../components/files/voiceWaveform";
import { toastManager } from "../../components/ui/toast";
import { resolveLiveComposerDraftTarget, useComposerDraftStore } from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { getClientSettings } from "../../hooks/useSettings";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { fileContextReference } from "../../lib/composerContextRecords";
import { isWindowsPlatform, randomUUID } from "../../lib/utils";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { prepareBrowserPcmStream } from "../../speech/browserPcmCapture";
import { readAloudController } from "../../speech/readAloud";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import {
  getPresentedVoiceOwnerWindow,
  isVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { readThreadShell } from "../../state/entities";
import { readPreparedConnection } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
  threadEnvironment,
} from "../../state/threads";
import { readServerDefaultSpeechSynthesis } from "../speechSynthesis/useEffectiveReadAloud";
import { claimVoiceMicrophone } from "../voiceMicrophone";
import { createBrowserSpokenCallPlaybackDeps } from "./browserSpokenCallPlayback";
import type { LiveVoiceTarget } from "./liveVoiceSession";
import { createSileroVadClient } from "./sileroVadClient";

// "all" also cancels other apps' sound. Windows 10 and other browsers treat it as true.
// macOS ends the microphone when "all" lacks the system audio permission.
const liveVoiceAudioConstraints = (): MediaTrackConstraints => ({
  echoCancellation: isWindowsPlatform(navigator.platform) ? "all" : true,
  noiseSuppression: true,
  autoGainControl: true,
});

const connectSpokenCallBridge = createSpokenCallBridge({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  randomUUID,
});

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

function isEditableSelectionNode(node: Node | null): boolean {
  const element = node && node.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
  if (!element) return false;
  if (element.closest("textarea, input") !== null) return true;
  if ((element as HTMLElement).isContentEditable === true) return true;
  const editable = element.closest("[contenteditable]");
  if (!editable) return false;
  const value = editable.getAttribute("contenteditable")?.toLowerCase();
  return value === "" || value === "true" || value === "plaintext-only";
}

function resolveLiveVoicePresentationOwnerKey(
  target: LiveVoiceTarget,
  draft: { readonly environmentId: EnvironmentId } | null,
): string | null {
  if (typeof target.draftTarget !== "string") return target.ownerKey;
  if (draft !== null) {
    return draft.environmentId === target.environmentId ? target.ownerKey : null;
  }
  return scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
}

function resolvePresentedWindow(ownerOrTarget: string | LiveVoiceTarget): Window | null {
  const ownerKey =
    typeof ownerOrTarget === "string"
      ? ownerOrTarget
      : resolveLiveVoicePresentationOwnerKey(
          ownerOrTarget,
          typeof ownerOrTarget.draftTarget === "string"
            ? useComposerDraftStore.getState().getDraftThread(ownerOrTarget.draftTarget)
            : null,
        );
  if (!ownerKey || !isVoiceOwnerPresented(ownerKey)) return null;
  return getPresentedVoiceOwnerWindow(ownerKey) ?? (typeof window === "undefined" ? null : window);
}

export function readBoundThreadSelectedText(
  ownerOrTarget: string | LiveVoiceTarget,
): string | undefined {
  const ownerWindow = resolvePresentedWindow(ownerOrTarget);
  if (!ownerWindow) return undefined;
  const selection = ownerWindow.getSelection();
  if (!selection || selection.isCollapsed) return undefined;
  if (
    isEditableSelectionNode(selection.anchorNode) ||
    isEditableSelectionNode(selection.focusNode)
  ) {
    return undefined;
  }
  return normalizeLiveVoiceSelectedText(selection.toString());
}

function attachLiveVoiceWavToDraft(target: LiveVoiceTarget, wav: Uint8Array<ArrayBuffer>): void {
  const store = useComposerDraftStore.getState();
  const live = resolveLiveComposerDraftTarget(target.draftTarget);
  if (live === null) throw new Error("Bound thread draft is no longer available.");
  if (typeof live !== "string") {
    if (live.environmentId !== target.environmentId || live.threadId !== target.threadId) {
      throw new Error("Bound thread draft moved to another environment.");
    }
  } else {
    const draftSession = store.getDraftThread(live);
    if (
      draftSession !== null &&
      (draftSession.environmentId !== target.environmentId ||
        draftSession.threadId !== target.threadId)
    ) {
      throw new Error("Bound thread draft moved to another environment.");
    }
  }
  const file = recordingFile(wav);
  saveVoiceRecording(file);
  const attachment = createComposerFileAttachment(file);
  const { committedIds } = store.addFiles(live, [attachment], { allowDuplicates: true });
  const draft = store.getComposerDraft(live);
  if (committedIds.length === 0 || !draft) {
    throw new Error("Could not attach voice recording to the composer draft.");
  }
  store.setPrompt(
    live,
    insertInlineContextReference(
      draft.prompt,
      draft.prompt.length,
      fileContextReference(attachment),
    ).prompt,
  );
  startAttachmentUpload({
    environmentId: target.environmentId,
    image: attachment,
    draftTarget: live,
  });
}

function isBoundThreadBusy(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  const state = appAtomRegistry.get(
    environmentThreadDetails.stateAtom({ environmentId, threadId }),
  );
  return Option.exists(state.data, (thread) => thread.runs.some((run) => run.completedAt === null));
}

/** Settles once no typed first message is still creating the target's thread, or on abort. */
function threadCreationSettled(target: LiveVoiceTarget, signal: AbortSignal): Promise<void> {
  const { draftTarget } = target;
  if (typeof draftTarget !== "string") return Promise.resolve();
  const shellAtom = environmentThreadShells.threadShellAtom(
    scopeThreadRef(target.environmentId, target.threadId),
  );
  const stops: Array<() => void> = [];
  return new Promise<void>((resolve) => {
    const check = () => {
      const creating =
        useComposerDraftStore.getState().getDraftThread(draftTarget)?.promotedTo != null &&
        appAtomRegistry.get(shellAtom) === null;
      if (!creating || signal.aborted) resolve();
    };
    signal.addEventListener("abort", check, { once: true });
    stops.push(useComposerDraftStore.subscribe(check), appAtomRegistry.subscribe(shellAtom, check));
    check();
  }).finally(() => stops.forEach((stop) => stop()));
}

export function createDefaultLiveVoiceSessionDeps(): LiveVoiceSessionDeps<LiveVoiceTarget> {
  const getEffectiveSpokenCallSettings = (environmentId: EnvironmentId) =>
    resolveSpokenCallSpeechSettings({
      settings: getClientSettings().readAloud,
      boundEnvironmentId: environmentId,
      serverDefault: readServerDefaultSpeechSynthesis(environmentId),
    });

  return {
    ...createLiveVoiceEnvironmentDeps({
      connection: readPreparedConnection,
      run: (effect, signal) => runEnvironmentSpeech(effect, signal ? { signal } : undefined),
    }),
    randomUUID,
    createVadClient: createSileroVadClient,
    startCapture: async (input) => {
      const stream = await prepareBrowserPcmStream({
        ...input,
        audioConstraints: liveVoiceAudioConstraints(),
        getMicrophoneId: chooseRecordingMicrophone,
      });
      stream.start();
      return stream;
    },
    dispatchVoiceTurn: async ({
      target,
      messageId,
      wav,
      selectedText,
      replyMode,
      fastAgent,
      chunkRole,
      utteranceId,
      precedingMessageIds,
      signal,
    }) => {
      if (!target.readSendOptions()) {
        throw new Error("This thread is not ready to send voice messages.");
      }
      const attachment = wav === null ? null : createComposerFileAttachment(recordingFile(wav));
      if (attachment !== null) {
        startAttachmentUpload({ environmentId: target.environmentId, image: attachment });
        signal.addEventListener("abort", () => releaseAttachmentUpload(attachment.id), {
          once: true,
        });
      }
      try {
        let uploaded: ReturnType<typeof getUploadedAttachments> = [];
        if (attachment !== null) {
          await awaitAttachmentUploads([attachment.id]);
          signal.throwIfAborted();
          uploaded = getUploadedAttachments({
            environmentId: target.environmentId,
            images: [attachment],
          });
          if (!uploaded) {
            const failed = readAttachmentUpload(attachment.id);
            throw new Error(
              failed?.status === "failed"
                ? failed.reason
                : "Could not upload voice recording to the server.",
            );
          }
        }

        await threadCreationSettled(target, signal);
        signal.throwIfAborted();
        const sendOptions = target.readSendOptions();
        if (!sendOptions) {
          throw new Error("This thread is not ready to send voice messages.");
        }

        const createdAt = new Date().toISOString();
        if (!sendOptions.bootstrap?.createThread) {
          const details = appAtomRegistry.get(
            environmentThreadDetails.stateAtom({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          );
          const serverRuntimeMode =
            Option.getOrUndefined(details.data)?.thread.runtimeMode ??
            readThreadShell(scopeThreadRef(target.environmentId, target.threadId))?.runtimeMode;
          if (serverRuntimeMode !== sendOptions.runtimeMode) {
            const modeResult = await runAtomCommand(
              appAtomRegistry,
              threadEnvironment.setRuntimeMode,
              {
                environmentId: target.environmentId,
                input: {
                  threadId: target.threadId,
                  runtimeMode: sendOptions.runtimeMode,
                  createdAt,
                },
              },
              { signal },
            );
            signal.throwIfAborted();
            if (modeResult._tag === "Failure") {
              throw new Error(
                errorText(Cause.squash(modeResult.cause), "Could not update thread permissions."),
              );
            }
          }
        }

        const dispatchMode = isBoundThreadBusy(target.environmentId, target.threadId)
          ? "steer"
          : "auto";
        const result = await runAtomCommand(
          appAtomRegistry,
          startComposerTurn,
          {
            environmentId: target.environmentId,
            input: {
              threadId: target.threadId,
              message: {
                messageId,
                role: "user",
                attachments: uploaded,
                ...liveVoiceTurnContent({
                  hasAudio: wav !== null,
                  replyMode,
                  fastAgent,
                  selectedText,
                  chunkRole,
                  utteranceId,
                  precedingMessageIds,
                }),
              },
              modelSelection: sendOptions.modelSelection,
              ...(sendOptions.titleSeed ? { titleSeed: sendOptions.titleSeed } : {}),
              runtimeMode: sendOptions.runtimeMode,
              interactionMode: sendOptions.interactionMode,
              dispatchMode,
              ...(sendOptions.bootstrap ? { bootstrap: sendOptions.bootstrap } : {}),
              createdAt,
              waitForSession: true,
            },
          },
          { signal },
        );
        if (result._tag === "Failure") {
          throw new Error(
            errorText(Cause.squash(result.cause), "Could not send live voice message."),
          );
        }
        sendOptions.onDispatched?.();
      } finally {
        if (attachment !== null) {
          releaseAttachmentUpload(attachment.id);
        }
      }
    },
    attachUtteranceToDraft: attachLiveVoiceWavToDraft,
    readSelectedText: (ownerKey, target) => readBoundThreadSelectedText(target ?? ownerKey),
    claimMicrophone: claimVoiceMicrophone,
    notifyError: (message) => {
      toastManager.add({ type: "error", title: "Live voice", description: message });
    },
    stopManualReadAloud: () => {
      readAloudController.stop();
    },
    readPauseMicWhileSpeaking: () => getClientSettings().voiceCallPauseMicWhileSpeaking,
    createSpokenPlayback: ({ environmentId, onStateChange, onError }) =>
      new SpokenCallPlaybackController(
        createBrowserSpokenCallPlaybackDeps({
          getSettings: () => getEffectiveSpokenCallSettings(environmentId),
          onStateChange,
          onError,
        }),
      ),
    connectSpokenCall: ({ target, onPlay, onCancel }) =>
      connectSpokenCallBridge({
        environmentId: target.environmentId,
        threadId: target.threadId,
        onPlay,
        onCancel,
      }),
  };
}
