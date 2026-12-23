import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  LiveVoiceStateMachine,
  type LiveVoiceSegmenterAction,
  type LiveVoiceSegmenterConfig,
} from "@t3tools/client-runtime/fork/live-voice-state-machine";
import {
  detectEnvironmentVoiceTurnEndpoint,
  fetchEnvironmentVoiceVadModel,
  prepareEnvironmentVoiceTurnEndpoint,
} from "@t3tools/client-runtime/fork/voice-turn-endpoint";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  createLiveVoiceContextRecord,
  normalizeLiveVoiceSelectedText,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import {
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { createComposerFileAttachment } from "../../components/chat/composerAttachmentFiles";
import { recordingFile } from "../../components/files/voiceWaveform";
import { toastManager } from "../../components/ui/toast";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { fileContextReference } from "../../lib/composerContextRecords";
import { newMessageId } from "../../lib/utils";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import {
  prepareBrowserPcmStream,
  type BrowserPcmStream,
  type PrepareBrowserPcmStreamInput,
} from "../../speech/browserPcmCapture";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import {
  claimVoiceMicrophone,
  getPresentedVoiceOwnerWindow,
  isVoiceOwnerPresented,
  type VoiceMicrophoneOwner,
} from "../../speech/voiceInputSession";
import { readPreparedConnection } from "../../state/session";
import {
  environmentThreadDetails,
  startComposerTurn,
  threadEnvironment,
} from "../../state/threads";
import {
  createSileroVadClient,
  type CreateSileroVadClientOptions,
  type SileroVadClient,
} from "./sileroVadClient";

const VOICE_LEVEL_HISTORY = 512;

export type LiveVoiceSessionPhase =
  | "idle"
  | "preparing"
  | "listening"
  | "speaking"
  | "checking_pause"
  | "sending"
  | "muted"
  | "error";

export interface LiveVoiceSendOptions {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly titleSeed?: string | undefined;
  readonly bootstrap?: Parameters<typeof startComposerTurn.run>[1]["input"]["bootstrap"];
  readonly onDispatched?: () => void;
}

export interface LiveVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly ownerKey: string;
  readonly label: string;
  readonly draftTarget: ComposerThreadTarget;
  readonly open: () => void;
  readonly readSendOptions: () => LiveVoiceSendOptions | null;
}

export interface LiveVoiceSessionSnapshot {
  readonly phase: LiveVoiceSessionPhase;
  readonly target: LiveVoiceTarget | null;
  readonly hasBufferedSpeech: boolean;
  readonly pendingSends: number;
  readonly error: string | null;
}

export interface LiveVoiceSessionDeps {
  readonly prepareEndpoint: (environmentId: EnvironmentId, signal: AbortSignal) => Promise<void>;
  readonly fetchVadModel: (
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly detectTurnEndpoint: (
    environmentId: EnvironmentId,
    wav: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ) => Promise<{ readonly complete: boolean }>;
  readonly createVadClient: (options: CreateSileroVadClientOptions) => Promise<SileroVadClient>;
  readonly startCapture: (
    input: Omit<PrepareBrowserPcmStreamInput, "getMicrophoneId">,
  ) => Promise<BrowserPcmStream>;
  readonly dispatchVoiceTurn: (input: {
    readonly target: LiveVoiceTarget;
    readonly wav: Uint8Array<ArrayBuffer>;
    readonly selectedText: string | undefined;
  }) => Promise<void>;
  readonly attachUtteranceToDraft: (target: LiveVoiceTarget, wav: Uint8Array<ArrayBuffer>) => void;
  readonly readSelectedText: (ownerKey: string, target?: LiveVoiceTarget) => string | undefined;
  readonly claimMicrophone: (
    owner: VoiceMicrophoneOwner,
  ) => (() => void) | Promise<(() => void) | null>;
  readonly notifyError: (message: string) => void;
  readonly segmenterConfig?: Partial<LiveVoiceSegmenterConfig> | undefined;
}

const IDLE_SNAPSHOT: LiveVoiceSessionSnapshot = {
  phase: "idle",
  target: null,
  hasBufferedSpeech: false,
  pendingSends: 0,
  error: null,
};

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

function isEditableSelectionNode(node: Node | null): boolean {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  if (!element) return false;
  if (element.closest("textarea, input") !== null) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  const editable = element.closest("[contenteditable]");
  if (!editable) return false;
  const value = editable.getAttribute("contenteditable")?.toLowerCase();
  return value === "" || value === "true" || value === "plaintext-only";
}

export function matchesLiveVoiceTarget(
  target: LiveVoiceTarget | null,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): boolean {
  return (
    target !== null &&
    threadId !== null &&
    target.environmentId === environmentId &&
    target.threadId === threadId
  );
}

function isDraftOwnerOnTargetEnvironment(target: LiveVoiceTarget): boolean {
  if (typeof target.draftTarget !== "string") return true;
  const draft = useComposerDraftStore.getState().getDraftThread(target.draftTarget);
  return draft !== null && draft.environmentId === target.environmentId;
}

function resolvePresentedWindow(ownerOrTarget: string | LiveVoiceTarget): Window | null {
  const ownerKey = typeof ownerOrTarget === "string" ? ownerOrTarget : ownerOrTarget.ownerKey;
  if (typeof ownerOrTarget !== "string" && !isDraftOwnerOnTargetEnvironment(ownerOrTarget)) {
    return null;
  }
  if (!isVoiceOwnerPresented(ownerKey)) return null;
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

function createDefaultLiveVoiceSessionDeps(): LiveVoiceSessionDeps {
  const vadModelCache = new Map<EnvironmentId, Uint8Array>();
  const requirePrepared = (environmentId: EnvironmentId) => {
    const prepared = readPreparedConnection(environmentId);
    if (!prepared) throw new Error("Environment connection is not ready.");
    return prepared;
  };

  return {
    prepareEndpoint: async (environmentId, signal) => {
      await runEnvironmentSpeech(
        prepareEnvironmentVoiceTurnEndpoint(requirePrepared(environmentId)),
        { signal },
      );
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
    dispatchVoiceTurn: async ({ target, wav, selectedText }) => {
      if (!target.readSendOptions()) {
        throw new Error("This thread is not ready to send voice messages.");
      }
      const file = recordingFile(wav);
      const attachment = createComposerFileAttachment(file);
      startAttachmentUpload({ environmentId: target.environmentId, image: attachment });
      try {
        await awaitAttachmentUploads([attachment.id]);
        const uploaded = getUploadedAttachments({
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
          const serverRuntimeMode = Option.getOrUndefined(details.data)?.thread.runtimeMode;
          if (serverRuntimeMode !== undefined && serverRuntimeMode !== sendOptions.runtimeMode) {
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
              messageId: newMessageId(),
              role: "user",
              text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
              attachments: uploaded,
              context: {
                version: 1,
                records: [
                  createLiveVoiceContextRecord(
                    selectedText === undefined ? undefined : { selectedText },
                  ),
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
        releaseAttachmentUpload(attachment.id);
      }
    },
    attachUtteranceToDraft: attachLiveVoiceWavToDraft,
    readSelectedText: (ownerKey, target) => readBoundThreadSelectedText(target ?? ownerKey),
    claimMicrophone: claimVoiceMicrophone,
    notifyError: (message) => {
      toastManager.add({ type: "error", title: "Live voice", description: message });
    },
  };
}

export class LiveVoiceSessionController {
  private readonly deps: LiveVoiceSessionDeps;
  private readonly listeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly micOwner: VoiceMicrophoneOwner = { stop: () => this.hangUp() };

  private snapshot: LiveVoiceSessionSnapshot = IDLE_SNAPSHOT;
  private target: LiveVoiceTarget | null = null;
  private fsm: LiveVoiceStateMachine | null = null;
  private vadClient: SileroVadClient | null = null;
  private capture: BrowserPcmStream | null = null;
  private releaseMicrophone: (() => void) | null = null;
  private sessionAbort: AbortController | null = null;
  private pauseCheckAbort: AbortController | null = null;
  private pendingHangUp: Promise<void> | null = null;
  private sessionGeneration = 0;
  private pendingSends = 0;
  private readonly sendChains = new Map<string, Promise<void>>();

  constructor(deps?: Partial<LiveVoiceSessionDeps>) {
    this.deps = { ...createDefaultLiveVoiceSessionDeps(), ...deps };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): LiveVoiceSessionSnapshot => this.snapshot;

  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  async start(target: LiveVoiceTarget): Promise<void> {
    if (this.pendingHangUp) {
      await this.pendingHangUp;
    }
    if (this.snapshot.phase !== "idle") {
      await this.hangUp();
    }

    const generation = ++this.sessionGeneration;
    const release = await this.deps.claimMicrophone(this.micOwner);
    if (!release) return;
    if (generation !== this.sessionGeneration) {
      release();
      return;
    }
    this.releaseMicrophone?.();
    this.releaseMicrophone = release;

    const abort = new AbortController();
    this.sessionAbort = abort;
    this.target = target;
    this.resetLevels();
    this.publish({
      phase: "preparing",
      target,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
      error: null,
    });

    try {
      const [, modelBytes] = await Promise.all([
        this.deps.prepareEndpoint(target.environmentId, abort.signal),
        this.deps.fetchVadModel(target.environmentId, abort.signal),
      ]);
      abort.signal.throwIfAborted();

      const fsm = new LiveVoiceStateMachine(this.deps.segmenterConfig);
      const vadClient = await this.deps.createVadClient({
        modelBytes,
        onFrames: (frames) => {
          if (generation !== this.sessionGeneration || this.fsm !== fsm) return;
          for (const frame of frames) {
            this.handleActions(fsm.pushFrame(frame.pcm, frame.speechProbability), generation);
          }
          this.syncActiveSnapshot(generation);
        },
        onError: (message) => {
          if (generation === this.sessionGeneration) this.failSession(message, generation);
        },
      });
      if (generation !== this.sessionGeneration || abort.signal.aborted) {
        vadClient.dispose();
        return;
      }

      this.fsm = fsm;
      this.vadClient = vadClient;

      const capture = await this.deps.startCapture({
        signal: abort.signal,
        onPcm: (pcm) => {
          if (generation !== this.sessionGeneration || this.fsm?.getSnapshot().phase === "muted") {
            return;
          }
          vadClient.feedPcm(pcm);
        },
        onLevel: (level) => {
          if (generation !== this.sessionGeneration) return;
          this.pushLevel(this.fsm?.getSnapshot().phase === "muted" ? 0 : level);
        },
        onError: (failure) => {
          if (generation === this.sessionGeneration) {
            this.failSession(failure.message || "Microphone processing failed.", generation);
          }
        },
      });
      if (generation !== this.sessionGeneration || abort.signal.aborted) {
        capture.dispose();
        vadClient.dispose();
        return;
      }

      this.capture = capture;
      this.syncActiveSnapshot(generation);
    } catch (error) {
      if (generation !== this.sessionGeneration || abort.signal.aborted) return;
      this.teardownResources();
      this.publish({
        phase: "error",
        target,
        hasBufferedSpeech: false,
        pendingSends: this.pendingSends,
        error: errorText(error, "Could not start live voice."),
      });
    }
  }

  toggleMute(): void {
    const fsm = this.fsm;
    if (!fsm || !this.target || this.pendingHangUp) return;
    const generation = this.sessionGeneration;
    const nextMuted = fsm.getSnapshot().phase !== "muted";
    this.abortPauseCheck();
    if (!nextMuted) {
      const actions = fsm.setMuted(false);
      this.vadClient?.reset();
      this.capture?.start();
      this.handleActions(actions, generation);
      this.syncActiveSnapshot(generation);
      return;
    }

    this.capture?.pause();
    this.resetLevels();
    fsm.beginMute();
    this.syncActiveSnapshot(generation);

    const finalizeMute = () => {
      if (generation !== this.sessionGeneration || this.pendingHangUp || this.fsm !== fsm) {
        return;
      }
      const actions = fsm.finishMute();
      if (fsm.getSnapshot().phase === "muted") {
        this.vadClient?.reset();
      }
      this.handleActions(actions, generation);
      this.syncActiveSnapshot(generation);
    };

    const vadClient = this.vadClient;
    if (!vadClient) {
      finalizeMute();
      return;
    }
    void vadClient
      .flush()
      .catch(() => undefined)
      .then(finalizeMute);
  }

  cancelUtteranceToDraft(): boolean {
    const fsm = this.fsm;
    const target = this.target;
    if (!fsm || !target || this.pendingHangUp) return false;
    const phase = fsm.getSnapshot().phase;
    if (phase !== "speaking" && phase !== "checking_pause") return false;
    const generation = this.sessionGeneration;
    this.abortPauseCheck();
    const actions = fsm.cancelToDraft();
    this.capture?.pause();
    this.capture?.start();
    this.vadClient?.reset();
    this.syncActiveSnapshot(generation);
    for (const action of actions) {
      if (action.type !== "draft") continue;
      try {
        this.deps.attachUtteranceToDraft(target, encodeSpeechWav(action.pcm));
      } catch (error) {
        const message = errorText(error, "Could not save draft voice recording.");
        this.publish({ ...this.snapshot, error: message });
        this.deps.notifyError(message);
      }
    }
    return true;
  }

  async hangUp(): Promise<void> {
    if (this.pendingHangUp) {
      await this.pendingHangUp;
      return;
    }
    const runHangUp = async () => {
      const generation = this.sessionGeneration;
      const fsm = this.fsm;
      const target = this.target;
      const capture = this.capture;
      const vadClient = this.vadClient;

      this.abortPauseCheck();
      try {
        if (
          capture &&
          vadClient &&
          fsm &&
          target &&
          (fsm.getSnapshot().phase !== "muted" || fsm.isPendingMute())
        ) {
          await capture.stop().catch(() => undefined);
          if (generation === this.sessionGeneration) {
            await vadClient.flush().catch(() => undefined);
          }
        }
      } finally {
        if (generation === this.sessionGeneration) {
          this.sessionGeneration += 1;
          if (fsm && target) {
            this.handleActions(fsm.hangUp(), generation);
          }
          this.teardownResources();
          this.target = null;
          this.resetLevels();
          this.publish({
            phase: "idle",
            target: null,
            hasBufferedSpeech: false,
            pendingSends: this.pendingSends,
            error: null,
          });
        }
      }
    };

    const pending = runHangUp().finally(() => {
      if (this.pendingHangUp === pending) this.pendingHangUp = null;
    });
    this.pendingHangUp = pending;
    await pending;
  }

  dismissError(): void {
    if (this.snapshot.phase === "error") {
      this.target = null;
      this.publish({ ...IDLE_SNAPSHOT, pendingSends: this.pendingSends });
    } else if (this.snapshot.error !== null) {
      this.publish({ ...this.snapshot, error: null });
    }
  }

  private handleActions(
    actions: ReadonlyArray<LiveVoiceSegmenterAction>,
    generation: number,
  ): void {
    const target = this.target;
    if (!target) return;
    for (const action of actions) {
      if (action.type === "check_turn_endpoint") {
        if (!this.pendingHangUp) {
          this.runPauseCheck(target.environmentId, action.checkId, action.trailingPcm, generation);
        }
      } else if (action.type === "send") {
        this.enqueueSend(target, action.pcm);
      } else if (action.type === "draft") {
        try {
          this.deps.attachUtteranceToDraft(target, encodeSpeechWav(action.pcm));
        } catch (error) {
          const message = errorText(error, "Could not save draft voice recording.");
          this.publish({ ...this.snapshot, error: message });
          this.deps.notifyError(message);
        }
      }
    }
  }

  private runPauseCheck(
    environmentId: EnvironmentId,
    checkId: number,
    trailingPcm: Float32Array,
    generation: number,
  ): void {
    this.abortPauseCheck();
    const abort = new AbortController();
    this.pauseCheckAbort = abort;

    void this.deps
      .detectTurnEndpoint(environmentId, encodeSpeechWav(trailingPcm), abort.signal)
      .then(
        (result) => {
          if (generation !== this.sessionGeneration || abort.signal.aborted || !this.fsm) return;
          const actions = this.fsm.resolvePauseCheck(checkId, {
            kind: "result",
            complete: result.complete,
          });
          this.handleActions(actions, generation);
          this.syncActiveSnapshot(generation);
        },
        () => {
          if (generation !== this.sessionGeneration || abort.signal.aborted || !this.fsm) return;
          const actions = this.fsm.resolvePauseCheck(checkId, { kind: "error" });
          this.handleActions(actions, generation);
          this.syncActiveSnapshot(generation);
        },
      );
  }

  private enqueueSend(target: LiveVoiceTarget, pcm: Float32Array): void {
    const wav = encodeSpeechWav(pcm);
    const selectedText = this.deps.readSelectedText(target.ownerKey, target);
    this.pendingSends += 1;
    this.publish({
      ...this.snapshot,
      pendingSends: this.pendingSends,
      phase:
        this.snapshot.phase === "listening" || this.snapshot.phase === "checking_pause"
          ? "sending"
          : this.snapshot.phase,
    });

    const queueKey = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
    const prevChain = this.sendChains.get(queueKey) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        try {
          await this.deps.dispatchVoiceTurn({ target, wav, selectedText });
        } catch (error) {
          let message = errorText(error, "Could not send live voice message.");
          try {
            this.deps.attachUtteranceToDraft(target, wav);
            message = `${message} Saved recording as a draft attachment.`;
          } catch (draftError) {
            const draftReason = errorText(draftError, "Could not save draft voice recording.");
            message = `${message} ${draftReason}`;
          }
          if (matchesLiveVoiceTarget(this.target, target.environmentId, target.threadId)) {
            this.publish({ ...this.snapshot, error: message });
          }
          this.deps.notifyError(message);
        }
      })
      .finally(() => {
        if (this.sendChains.get(queueKey) === nextChain) {
          this.sendChains.delete(queueKey);
        }
        this.pendingSends = Math.max(0, this.pendingSends - 1);
        if (this.fsm && this.target) {
          this.syncActiveSnapshot(this.sessionGeneration);
        } else {
          this.publish({ ...this.snapshot, pendingSends: this.pendingSends });
        }
      });
    this.sendChains.set(queueKey, nextChain);
  }

  private failSession(message: string, generation: number): void {
    if (generation !== this.sessionGeneration || this.pendingHangUp) return;
    const target = this.target;
    const fsm = this.fsm;
    this.sessionGeneration += 1;
    this.abortPauseCheck();
    if (fsm && target) {
      this.handleActions(fsm.hangUp(), generation);
    }
    this.teardownResources();
    this.resetLevels();
    this.publish({
      phase: "error",
      target,
      hasBufferedSpeech: false,
      pendingSends: this.pendingSends,
      error: message,
    });
  }

  private abortPauseCheck(): void {
    this.pauseCheckAbort?.abort();
    this.pauseCheckAbort = null;
  }

  private teardownResources(disposeCapture = true): void {
    this.sessionAbort?.abort();
    this.sessionAbort = null;
    this.abortPauseCheck();
    this.vadClient?.dispose();
    this.vadClient = null;
    if (disposeCapture) this.capture?.dispose();
    this.capture = null;
    this.fsm = null;
    this.releaseMicrophone?.();
    this.releaseMicrophone = null;
  }

  private syncActiveSnapshot(generation: number): void {
    if (generation !== this.sessionGeneration || !this.fsm || !this.target) return;
    const seg = this.fsm.getSnapshot();
    const phase: LiveVoiceSessionPhase =
      seg.phase === "muted"
        ? "muted"
        : seg.phase === "speaking"
          ? "speaking"
          : seg.phase === "checking_pause"
            ? "checking_pause"
            : this.pendingSends > 0
              ? "sending"
              : "listening";
    this.publish({
      phase,
      target: this.target,
      hasBufferedSpeech: seg.hasBufferedSpeech,
      pendingSends: this.pendingSends,
      error: this.snapshot.error,
    });
  }

  private pushLevel(level: number): void {
    this.levelHistory.copyWithin(0, 1);
    this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
    for (const listener of this.levelListeners) listener();
  }

  private resetLevels(): void {
    this.levelHistory.fill(0);
    for (const listener of this.levelListeners) listener();
  }

  private publish(next: LiveVoiceSessionSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

export const liveVoiceSession = new LiveVoiceSessionController();
