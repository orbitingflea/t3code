import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  resolveSpokenCallSpeechSettings,
  type SpokenCallProviderAvailability,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import {
  detectEnvironmentVoiceTurnEndpoint,
  fetchEnvironmentVoiceVadModel,
  prepareEnvironmentVoiceTurnEndpoint,
} from "@t3tools/client-runtime/fork/voice-turn-endpoint";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  LIVE_VOICE_FINALIZE_ONLY_TEXT,
  normalizeLiveVoiceSelectedText,
} from "@t3tools/shared/fork/liveVoicePrompt";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import { createComposerFileAttachment } from "../../components/chat/composerAttachmentFiles";
import { recordingFile } from "../../components/files/voiceWaveform";
import { toastManager } from "../../components/ui/toast";
import { resolveLiveComposerDraftTarget, useComposerDraftStore } from "../../composerDraftStore";
import { getClientSettings } from "../../hooks/useSettings";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { fileContextReference } from "../../lib/composerContextRecords";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { prepareBrowserPcmStream } from "../../speech/browserPcmCapture";
import { readAloudController } from "../../speech/readAloud";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import {
  claimVoiceMicrophone,
  getPresentedVoiceOwnerWindow,
  isVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { readThreadShell } from "../../state/entities";
import { readPreparedConnection } from "../../state/session";
import {
  environmentThreadDetails,
  startComposerTurn,
  threadEnvironment,
} from "../../state/threads";
import type { LiveVoiceSessionDeps, LiveVoiceTarget } from "./liveVoiceSession";
import { createSileroVadClient } from "./sileroVadClient";
import {
  createBrowserSpokenCallPlaybackDeps,
  SpokenCallPlaybackController,
} from "./spokenCallPlayback";
import { createVoiceCallContextRecord } from "./spokenCallPromptCompat";
import { observeBoundThreadAssistantSpeech } from "./spokenCallThreadObserver";

export function errorText(error: unknown, fallback: string): string {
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

export function resolveLiveVoicePresentationOwnerKey(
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

export function createDefaultLiveVoiceSessionDeps(): LiveVoiceSessionDeps {
  const vadModelCache = new Map<EnvironmentId, Uint8Array>();
  const providerAvailabilityCache = new Map<EnvironmentId, SpokenCallProviderAvailability>();

  const requirePrepared = (environmentId: EnvironmentId) => {
    const prepared = readPreparedConnection(environmentId);
    if (!prepared) throw new Error("Environment connection is not ready.");
    return prepared;
  };

  const getEffectiveSpokenCallSettings = (environmentId: EnvironmentId) =>
    resolveSpokenCallSpeechSettings({
      settings: getClientSettings().readAloud,
      boundEnvironmentId: environmentId,
      availability: providerAvailabilityCache.get(environmentId),
    });

  return {
    prepareEndpoint: async (environmentId, signal) => {
      const result = await runEnvironmentSpeech(
        prepareEnvironmentVoiceTurnEndpoint(requirePrepared(environmentId)),
        { signal },
      );
      return { earlyChunkSupported: result.earlyChunkSupported === true };
    },
    fetchVadModel: async (environmentId, signal) => {
      const cached = vadModelCache.get(environmentId);
      if (cached) return cached;
      const bytes = await runEnvironmentSpeech(
        fetchEnvironmentVoiceVadModel(requirePrepared(environmentId)),
        { signal },
      );
      vadModelCache.set(environmentId, bytes);
      return bytes;
    },
    detectTurnEndpoint: async (environmentId, wav, signal) => {
      const result = await runEnvironmentSpeech(
        detectEnvironmentVoiceTurnEndpoint(
          requirePrepared(environmentId),
          wav,
          "audio/wav",
          () => !signal.aborted,
        ),
        { signal },
      );
      return { complete: result.complete };
    },
    createVadClient: createSileroVadClient,
    startCapture: async (input) => {
      const stream = await prepareBrowserPcmStream({
        ...input,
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
      chunkRole,
      utteranceId,
      precedingMessageIds,
    }) => {
      if (!target.readSendOptions()) {
        throw new Error("This thread is not ready to send voice messages.");
      }
      const attachment = wav === null ? null : createComposerFileAttachment(recordingFile(wav));
      if (attachment !== null) {
        startAttachmentUpload({ environmentId: target.environmentId, image: attachment });
      }
      try {
        let uploaded: ReturnType<typeof getUploadedAttachments> = [];
        if (attachment !== null) {
          await awaitAttachmentUploads([attachment.id]);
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
            );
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
        const result = await runAtomCommand(appAtomRegistry, startComposerTurn, {
          environmentId: target.environmentId,
          input: {
            threadId: target.threadId,
            message: {
              messageId,
              role: "user",
              text: wav === null ? LIVE_VOICE_FINALIZE_ONLY_TEXT : ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
              attachments: uploaded,
              context: {
                version: 1,
                records: [
                  createVoiceCallContextRecord({
                    ...(replyMode === undefined ? {} : { replyMode }),
                    ...(selectedText === undefined ? {} : { selectedText }),
                    ...(chunkRole === undefined ? {} : { chunkRole }),
                    ...(utteranceId === undefined ? {} : { utteranceId }),
                    ...(precedingMessageIds === undefined ? {} : { precedingMessageIds }),
                  }),
                ],
              },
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
        });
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
    resolveSpokenCallSettings: async (environmentId, signal) => {
      const current = getClientSettings().readAloud;
      if (current.provider !== "off") {
        return getEffectiveSpokenCallSettings(environmentId);
      }
      const prepared = readPreparedConnection(environmentId);
      if (prepared) {
        const [openAiCatalog, chirpCatalog, cloudKeys] = await Promise.all([
          runEnvironmentSpeech(getSpeechSynthesisModels(prepared, "openai-realtime"), {
            signal,
          }).catch(() => null),
          runEnvironmentSpeech(getSpeechSynthesisModels(prepared, "google-chirp"), {
            signal,
          }).catch(() => null),
          runEnvironmentSpeech(getCloudSpeechKeys(prepared), { signal }).catch(() => null),
        ]);
        signal.throwIfAborted();
        providerAvailabilityCache.set(environmentId, {
          openAiRealtimeAvailable:
            Boolean(openAiCatalog && !openAiCatalog.error) &&
            (Boolean(openAiCatalog?.hostAuthAvailable) || Boolean(cloudKeys?.openai)),
          googleChirpAvailable: Boolean(
            chirpCatalog && !chirpCatalog.error && chirpCatalog.hostAuthAvailable,
          ),
        });
      }
      return getEffectiveSpokenCallSettings(environmentId);
    },
    createSpokenPlayback: ({ environmentId, onStateChange, onError }) =>
      new SpokenCallPlaybackController(
        createBrowserSpokenCallPlaybackDeps({
          getSettings: () => getEffectiveSpokenCallSettings(environmentId),
          onStateChange,
          onError,
        }),
      ),
    observeThreadSpeech: ({ target, onSentences }) =>
      observeBoundThreadAssistantSpeech({
        environmentId: target.environmentId,
        threadId: target.threadId,
        isLocalDraft: target.isLocalDraft,
        onSentences,
      }),
  };
}
