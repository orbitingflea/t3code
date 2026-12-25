import {
  postProcessEnvironmentTranscript,
  resolveVoiceInputState,
  type VoiceDraftSnapshot,
  voiceInputBlocksSubmission,
  VoiceInputController,
  type VoiceInputControllerDependencies,
  type VoiceInputFailure,
  type VoiceInputState,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import type { ServerModelDictationContext } from "@t3tools/contracts/fork/voiceTranscription";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  EnvironmentSpeechStatus,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { encodeSpeechWav, resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";
import { toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { bindAudioGrant, readCleanupGrant, readRawAudioChoice } from "./voiceConsent";
import { getMessages, msg, useMessages } from "gt-react";
import { translatableError, translatableMessage } from "@t3tools/client-runtime/errors";
import { isSilentVoiceSamples } from "@t3tools/shared/fork/voiceTranscription";

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export const IDLE_VOICE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

/** What a recording needs from its editor, read once when it starts. */
export type VoiceRecordingContext = {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
  readonly projectWords: SpeechCustomWords;
  readonly clientSettings: ClientSettings;
  readonly cleanup: boolean;
  readonly cleanupPrepared: PreparedConnection | null;
  /** False when the editor shows no live transcript, so the stream skips partial text. */
  readonly partialText: boolean;
  readonly dictationContext?: ServerModelDictationContext | undefined;
  readonly checkServerModelReady?: (() => string | null) | undefined;
};

export type VoiceInputTarget = {
  readonly attachOnCancel?: boolean | undefined;
  readonly retryFailedRecording?: boolean | undefined;
  readonly attachRecording?:
    | ((wav: Uint8Array<ArrayBuffer>, signal: AbortSignal) => Promise<void>)
    | null;
  readonly ownerKey: string;
  /** Names the draft in the indicator shown while its editor is off screen. */
  readonly label: string | null;
  /** A target that can outlive its editor (a thread draft) keeps recording when the owner changes. */
  readonly persistent: boolean;
  readonly open: (() => void) | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  readonly waitForSubmission?: VoiceInputControllerDependencies["waitForDraft"];
  readonly readDraft: () => DraftInput | null;
  readonly commitDraft: (text: string, selection: DraftInput["selection"]) => void;
  readonly readContext: () => VoiceRecordingContext;
};

export type VoiceInputSessionSnapshot = {
  readonly state: VoiceInputState;
  readonly target: VoiceInputTarget | null;
  /** Wall-clock start of the current recording, so every view shows the same elapsed time. */
  readonly recordingStartedAt: number | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly sendPending: boolean;
};

export type VoiceInputSessionActivity = {
  readonly level: number;
  /** Counts levels received, so a meter redraws its scrolling history even when the level repeats. */
  readonly levels: number;
  readonly preview: SpeechStreamText | null;
};

type SessionKey = {
  /** Apple Speech and attachment-only sessions don't need an environment. */
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly serverModel: boolean | undefined;
  readonly cloudProvider: CloudSpeechProvider | undefined;
  readonly cloudModel: CloudSpeechModelId | undefined;
};

const SILENT_ACTIVITY: VoiceInputSessionActivity = { level: 0, levels: 0, preview: null };
/** More levels than any meter draws at once, newest last. */
const VOICE_LEVEL_HISTORY = 512;
export const SILENT_LEVEL_HISTORY: Float32Array = new Float32Array(VOICE_LEVEL_HISTORY);

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/**
 * The browser has one microphone, so every editor shares one dictation per destination. The
 * recording belongs to the target that started it, not to whichever editor is mounted now.
 */
export class VoiceInputSession {
  readonly key: SessionKey;
  private readonly controller: VoiceInputController;
  private target: VoiceInputTarget | null = null;
  private pendingAction:
    | "attach-draft"
    | {
        readonly ownerKey: string;
        readonly submit: (text: string) => void;
        text?: string;
      }
    | null = null;
  private snapshot: VoiceInputSessionSnapshot = {
    state: IDLE_VOICE_STATE,
    target: null,
    recordingStartedAt: null,
    draftHadText: false,
    sendPending: false,
  };
  private activity = SILENT_ACTIVITY;
  // Kept here, not in a meter, so a meter that remounts (a thread switch) draws the same recording.
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly listeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private disposed = false;
  private onSpeechStatus: ((status: EnvironmentSpeechStatus) => void) | undefined;
  private releaseMicrophone: (() => void) | null = null;
  private startSerial = 0;
  private pendingStartTarget: VoiceInputTarget | null = null;
  private readonly micOwner: VoiceMicrophoneOwner = {
    stop: () => {
      if (this.state.phase === "recording") return this.stop();
      if (this.state.phase === "preparing") this.abandon();
    },
  };

  constructor(key: SessionKey) {
    this.key = key;
    const hasAudioConsent = key.grantId ? bindAudioGrant(key.grantId) : () => false;
    let recordingPreferences:
      | {
          readonly cleanup: SpeechPostProcessingOptions | null;
          readonly cleanupGrant: string | null;
          readonly cleanupPrepared: PreparedConnection | null;
        }
      | undefined;
    const platformInput = {
      hasAudioConsent,
      getStatusListener: () => this.onSpeechStatus,
      getStreamingEnabled: () =>
        this.target?.readContext().clientSettings.speechStreaming ??
        DEFAULT_CLIENT_SETTINGS.speechStreaming,
      getPartialText: () => this.target?.readContext().partialText ?? true,
      getTranscriptionOptions: (): SpeechTranscriptionOptions => {
        const context = this.target?.readContext();
        if (!context) throw translatableError(msg("Voice input has no draft to record into."));
        const settings = context.clientSettings;
        const cleanupGrant = context.cleanup ? readCleanupGrant() : null;
        const cleanupEnabled = cleanupGrant !== null;
        const cue = cleanupEnabled && context.cleanupPrepared ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: context.projectWords,
          hints: [cue, context.projectName ?? ""],
        });
        recordingPreferences = {
          cleanupGrant,
          cleanupPrepared: context.cleanupPrepared,
          cleanup: cleanupEnabled
            ? {
                speechCustomWords,
                speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
                ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
              }
            : null,
        };
        return {
          speechLanguage: settings.speechLanguage,
          speechTranslateToEnglish: settings.speechTranslateToEnglish,
          speechCustomWords,
          ...(speechHints.length > 0 ? { speechHints } : {}),
          speechRemoveFillerWords: settings.speechRemoveFillerWords,
          ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
          speechSilenceFiltering: settings.speechSilenceFiltering,
        };
      },
      getMicrophoneId: chooseRecordingMicrophone,
      onLevel: (level: number) => {
        this.levelHistory.copyWithin(0, 1);
        this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
        for (const listener of this.levelListeners) listener();
        this.publishActivity({ ...this.activity, level, levels: this.activity.levels + 1 });
      },
      onError: (failure: VoiceInputFailure) => {
        if (!this.disposed) void this.controller.interruptRecording(failure);
      },
    };
    const platform = key.prepared
      ? createBrowserVoiceInputPlatform({
          ...platformInput,
          prepared: key.prepared,
          serverModel: key.serverModel,
          getDictationContext: () => this.target?.readContext().dictationContext,
          checkServerModelReady: () => this.target?.readContext().checkServerModelReady?.() ?? null,
          cloudProvider: key.cloudProvider,
          cloudModel: key.cloudModel,
          onText: (preview) => {
            if (!this.disposed) this.publishActivity({ ...this.activity, preview });
          },
        })
      : createAppleSpeechVoiceInputPlatform(platformInput);
    const postProcess: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
      transcript,
      options,
    ) => {
      const preferences = recordingPreferences;
      if (
        !preferences?.cleanup ||
        !hasAudioConsent() ||
        preferences.cleanupGrant !== readCleanupGrant() ||
        this.target?.ownerKey !== options.draft.ownerKey
      )
        return null;
      if (!preferences.cleanupPrepared)
        return Promise.reject(
          translatableError(msg("The draft's environment is unavailable for transcript cleanup.")),
        );
      return runEnvironmentSpeech(
        postProcessEnvironmentTranscript(
          preferences.cleanupPrepared,
          transcript,
          cleanupContext(options.draft),
          preferences.cleanup,
          () => hasAudioConsent() && preferences.cleanupGrant === readCleanupGrant(),
        ),
        options,
      ).then((result) => result.text);
    };
    const recorder = {
      get uri() {
        return platform.recorder.uri;
      },
      prepareToRecordAsync: (signal?: AbortSignal) =>
        platform.recorder.prepareToRecordAsync(signal),
      record: () => platform.recorder.record(),
      stop: () =>
        platform.recorder.stop().finally(() => {
          this.releaseMicrophone?.();
          this.releaseMicrophone = null;
        }),
    };
    this.controller = new VoiceInputController({
      retryFailedRecording: true,
      retryFailedRecordingHandler: () => this.target?.retryFailedRecording === true,
      recorder,
      canStart: () => !this.target?.attachRecording || readRawAudioChoice() === true,
      getRecordingHandler: () => {
        if (!this.target?.attachRecording) return null;
        return async (uri, options) => {
          const response = await fetch(uri, { signal: options.signal });
          const samples = new Float32Array(await response.arrayBuffer());
          options.signal.throwIfAborted();
          if (isSilentVoiceSamples(samples)) {
            throw new VoiceTranscriptionError({
              code: "no-speech",
              ...translatableMessage(msg("No speech was detected.")),
            });
          }
          const wav = encodeSpeechWav(samples);
          const target = this.target;
          if (!target?.attachRecording) throw new Error();
          await target.attachRecording(wav, options.signal);
          const waiting =
            this.pendingSubmission && this.target?.waitForSubmission?.(options.signal);
          if (waiting) await waiting;
          if (!options.signal.aborted && this.pendingSubmission?.ownerKey === target.ownerKey) {
            const draft = this.target?.readDraft();
            if (draft) this.pendingSubmission.text = draft.text;
          }
        };
      },
      getTranscriber: () => (key.grantId ? platform.transcriber : null),
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => undefined,
      releaseRecording: async () => platform.cancelRecording(),
      deleteRecording: platform.deleteRecording,
      postProcess,
      onPostProcessingError: async (error) => {
        const m = await getMessages();
        const added = m(msg("The original transcript was added."));
        const detail = isEnvironmentInternalError(error) ? error.detail : undefined;
        toastManager.add({
          type: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: detail ? `${detail} ${added}` : added,
        });
      },
      waitForDraft: (signal) => {
        const target = this.target;
        const waiting = this.pendingSubmission && target?.waitForSubmission?.(signal);
        if (!waiting) return target?.waitForDraft?.(signal);
        return waiting.then(() =>
          signal.aborted ? undefined : this.target?.waitForDraft?.(signal),
        );
      },
      readDraft: (): VoiceDraftSnapshot | null => {
        const target = this.target;
        const draft = target?.readDraft();
        return target && draft ? { ownerKey: target.ownerKey, ...draft } : null;
      },
      commitDraft: (text, selection) => {
        const ownerKey = this.target?.ownerKey ?? null;
        this.target?.commitDraft(text, selection);
        if (ownerKey !== null && this.pendingSubmission?.ownerKey === ownerKey) {
          this.pendingSubmission.text = text;
        }
      },
      onStateChange: (state) => {
        if (this.disposed) return;
        const recordingStartedAt =
          state.phase !== "recording" ? null : (this.snapshot.recordingStartedAt ?? Date.now());
        this.publish({
          ...this.snapshot,
          state,
          recordingStartedAt,
          sendPending: voiceInputBlocksSubmission(state) && this.pendingSubmission !== null,
        });
        if (this.target) {
          for (const listener of registryListeners) listener();
        }
        if (state.phase !== "recording" && state.phase !== "transcribing")
          this.publishActivity(SILENT_ACTIVITY);
        if (state.phase === "idle" || state.phase === "error") {
          this.releaseMicrophone?.();
          this.releaseMicrophone = null;
        }
        if (state.phase === "error") {
          this.pendingAction = null;
          return;
        }
        if (state.phase === "idle") {
          const pending = this.pendingSubmission;
          this.pendingAction = null;
          if (pending?.text !== undefined) pending.submit(pending.text);
        }
      },
    });
  }

  private get pendingSubmission() {
    return this.pendingAction === "attach-draft" ? null : this.pendingAction;
  }

  get state(): VoiceInputState {
    return this.controller.currentState;
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSessionSnapshot => this.snapshot;

  readonly subscribeActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  /** Notifies as each level joins the history, so a meter can draw it without a React render. */
  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getActivity = (): VoiceInputSessionActivity => this.activity;

  /** The recording's levels so far, mutated in place as each one arrives. */
  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  /** Starts recording into `target`, or does nothing while another draft holds the microphone. */
  start(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const isBusyElsewhere = () =>
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (isBusyElsewhere()) return Promise.resolve();

    const serial = ++this.startSerial;
    this.pendingStartTarget = target;
    const beginStart = (release: () => void): Promise<void> => {
      if (this.pendingStartTarget === target) this.pendingStartTarget = null;
      if (this.disposed || serial !== this.startSerial || isBusyElsewhere()) {
        release();
        return Promise.resolve();
      }
      this.releaseMicrophone?.();
      this.releaseMicrophone = release;
      this.pendingAction = null;
      this.target = target;
      this.onSpeechStatus = onSpeechStatus;
      this.levelHistory.fill(0);
      for (const listener of this.levelListeners) listener();
      this.publishActivity(SILENT_ACTIVITY);
      const draftHadText = (target.readDraft()?.text.trim().length ?? 0) > 0;
      this.publish({ ...this.snapshot, target, draftHadText });
      return this.controller.start();
    };

    const claim = claimVoiceMicrophone(this.micOwner);
    if (typeof claim === "function") return beginStart(claim);
    this.publish({ ...this.snapshot, target });
    return claim.then((release) => {
      if (release) return beginStart(release);
      if (this.pendingStartTarget === target) {
        this.pendingStartTarget = null;
        if (this.snapshot.target === target && this.target !== target) {
          this.publish({ ...this.snapshot, target: this.target });
        }
      }
      return undefined;
    });
  }

  /** A newly mounted editor for the recording's draft replaces the target that started it. */
  adopt(target: VoiceInputTarget): void {
    if (this.disposed || this.target?.ownerKey !== target.ownerKey) return;
    this.target = target;
    this.publish({ ...this.snapshot, target });
  }

  /** Only a successful transcript or recording attachment releases the queued send. */
  queueSubmission(
    ownerKey: string,
    submit: (text: string) => void,
    options?: { readonly chain?: boolean },
  ): boolean {
    if (
      this.disposed ||
      this.pendingAction === "attach-draft" ||
      this.target?.ownerKey !== ownerKey ||
      !voiceInputBlocksSubmission(this.controller.currentState)
    ) {
      return false;
    }
    const existing = this.pendingAction;
    this.pendingAction =
      options?.chain && existing !== null
        ? {
            ownerKey,
            submit: (text) => {
              existing.submit(text);
              submit(text);
            },
          }
        : { ownerKey, submit };
    this.publish({ ...this.snapshot, sendPending: true });
    if (this.controller.currentState.phase === "recording") {
      void this.controller.stop();
    }
    return true;
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    if (this.pendingAction === "attach-draft") return;
    if (
      this.target?.attachOnCancel &&
      this.target.attachRecording &&
      this.state.phase === "recording"
    ) {
      this.pendingAction = "attach-draft";
      void this.controller.stop();
    } else {
      this.abandon();
    }
  }

  abandon(): void {
    const pendingTarget = this.pendingStartTarget;
    this.startSerial += 1;
    this.pendingStartTarget = null;
    this.pendingAction = null;
    if (pendingTarget && this.snapshot.target === pendingTarget && this.target !== pendingTarget) {
      this.publish({ ...this.snapshot, target: this.target });
    }
    this.controller.cancel();
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  /** The editor for `ownerKey` now shows another draft; only a persistent target whose stored draft still exists keeps going. */
  ownerChanged(ownerKey: string): void {
    const pendingTarget = this.pendingStartTarget;
    if (pendingTarget?.ownerKey === ownerKey) {
      if (!pendingTarget.persistent || pendingTarget.readDraft() === null) {
        this.startSerial += 1;
        this.pendingStartTarget = null;
        if (this.snapshot.target === pendingTarget && this.target !== pendingTarget) {
          this.publish({ ...this.snapshot, target: this.target });
        }
      }
    }
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.target.persistent && this.target.readDraft() !== null) return;
    this.pendingAction = null;
    this.controller.ownerChanged();
  }

  dispose(): void {
    this.disposed = true;
    this.startSerial += 1;
    this.pendingStartTarget = null;
    this.pendingAction = null;
    this.releaseMicrophone?.();
    this.releaseMicrophone = null;
    this.controller.dispose();
    this.listeners.clear();
    this.activityListeners.clear();
  }

  private publish(snapshot: VoiceInputSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private publishActivity(activity: VoiceInputSessionActivity): void {
    if (
      activity.level === this.activity.level &&
      activity.levels === this.activity.levels &&
      activity.preview === this.activity.preview
    )
      return;
    this.activity = activity;
    for (const listener of this.activityListeners) listener();
  }
}

const sessions = new Map<VoiceInputSession, number>();
const registryListeners = new Set<() => void>();

export function hasActiveVoiceInput(ownerKey: string): boolean {
  for (const session of sessions.keys()) {
    if (session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.state)) return true;
  }
  return false;
}

export function findActiveVoiceInputSession(
  predicate: (ownerKey: string) => boolean,
): VoiceInputSession | null {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      voiceInputBlocksSubmission(session.state) &&
      predicate(session.ownerKey)
    ) {
      return session;
    }
  }
  return null;
}

export function hasActiveVoiceInputMatching(predicate: (ownerKey: string) => boolean): boolean {
  return findActiveVoiceInputSession(predicate) !== null;
}

export function useActiveVoiceInputSession(
  predicate: (ownerKey: string) => boolean,
): VoiceInputSession | null {
  return useSyncExternalStore(subscribeRegistry, () => findActiveVoiceInputSession(predicate));
}

function sameKey(session: VoiceInputSession, key: SessionKey): boolean {
  return (
    session.key.prepared === key.prepared &&
    session.key.grantId === key.grantId &&
    Boolean(session.key.serverModel) === Boolean(key.serverModel) &&
    session.key.cloudProvider === key.cloudProvider &&
    session.key.cloudModel === key.cloudModel
  );
}

function findSession(key: SessionKey): VoiceInputSession | null {
  for (const session of sessions.keys()) if (sameKey(session, key)) return session;
  return null;
}

/** Every holder of a destination shares one session; the last release disposes it. */
function retainVoiceInputSession(key: SessionKey): () => void {
  const session = findSession(key) ?? new VoiceInputSession(key);
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  for (const listener of registryListeners) listener();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (sessions.get(session) ?? 1) - 1;
    if (count > 0) {
      sessions.set(session, count);
      return;
    }
    sessions.delete(session);
    session.dispose();
    for (const listener of registryListeners) listener();
  };
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

// A raw recording and its error belong to the draft until it finishes or is dismissed.
function activeRecording() {
  for (const session of sessions.keys()) {
    if (session.getSnapshot().target?.attachRecording && session.state.phase !== "idle")
      return session;
  }
  return null;
}

export function useRetainedVoiceInputSession(input: {
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly onDevice?: boolean | undefined;
  readonly serverModel?: boolean | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
  readonly rawAudio?: boolean | undefined;
}) {
  const recording = useSyncExternalStore(subscribeRegistry, activeRecording);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain raw capture independently of changes to the transcription destination
  useEffect(() => (recording ? retainVoiceInputSession(recording.key) : undefined), [recording]);
  const { serverModel, cloudProvider, cloudModel } = input;
  const prepared = input.onDevice ? null : input.prepared;
  const grantId = input.onDevice || prepared ? input.grantId : null;
  const ready = grantId !== null || input.rawAudio === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the shared recording session for this destination while mounted
  useEffect(() => {
    if (!ready || typeof navigator === "undefined") return;
    return retainVoiceInputSession({ prepared, grantId, serverModel, cloudProvider, cloudModel });
  }, [ready, prepared, grantId, serverModel, cloudProvider, cloudModel]);
  const destinationSession = useSyncExternalStore(subscribeRegistry, () =>
    ready ? findSession({ prepared, grantId, serverModel, cloudProvider, cloudModel }) : null,
  );
  return { session: recording ?? destinationSession, destinationSession };
}

const IDLE_SNAPSHOT: VoiceInputSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  recordingStartedAt: null,
  draftHadText: false,
  sendPending: false,
};
const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: VoiceInputSession | null,
): VoiceInputSessionSnapshot {
  const m = useMessages();
  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
  const state = resolveVoiceInputState(snapshot.state, m);
  return state === snapshot.state ? snapshot : { ...snapshot, state };
}

export function useVoiceInputSessionActivity<T>(
  session: VoiceInputSession | null,
  ownerKey: string | null,
  select: (activity: VoiceInputSessionActivity) => T,
): T {
  // Activity changes many times a second, so only the owning editor reads it, and only the part
  // it shows: a reader of the live text does not re-render for each level.
  const owns = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session !== null && ownerKey !== null && session.ownerKey === ownerKey,
  );
  return useSyncExternalStore(owns && session ? session.subscribeActivity : noSubscription, () =>
    select(owns && session ? session.getActivity() : SILENT_ACTIVITY),
  );
}

// Editors register the owner they show, so the indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, Array<Window | null>>();
const presentationListeners = new Set<() => void>();

export interface VoiceMicrophoneOwner {
  readonly stop: () => Promise<void> | void;
}

const VOICE_MICROPHONE_CHANNEL_NAME = "t3-voice-microphone";

let activeVoiceMicrophoneClaim: {
  readonly id: number;
  readonly owner: VoiceMicrophoneOwner;
} | null = null;
let pendingMicrophoneRelease: Promise<void> | null = null;
let voiceMicrophoneClaimSerial = 0;
let voiceMicrophoneTabId: string | null = null;
let voiceMicrophoneChannel: BroadcastChannel | null = null;

function getVoiceMicrophoneTabId(): string {
  if (voiceMicrophoneTabId === null) {
    voiceMicrophoneTabId = randomUUID();
  }
  return voiceMicrophoneTabId;
}

function closeVoiceMicrophoneChannel(): void {
  if (voiceMicrophoneChannel === null) return;
  try {
    voiceMicrophoneChannel.close();
  } catch {
    // Ignore channel teardown errors.
  }
  voiceMicrophoneChannel = null;
}

function ensureVoiceMicrophoneChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (voiceMicrophoneChannel !== null) return voiceMicrophoneChannel;
  try {
    const channel = new BroadcastChannel(VOICE_MICROPHONE_CHANNEL_NAME);
    channel.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as { type?: unknown; tabId?: unknown } | null;
      if (!data || data.type !== "claim" || data.tabId === getVoiceMicrophoneTabId()) return;
      voiceMicrophoneClaimSerial += 1;
      const current = activeVoiceMicrophoneClaim;
      activeVoiceMicrophoneClaim = null;
      closeVoiceMicrophoneChannel();
      if (!current) return;
      const wait = (pendingMicrophoneRelease ?? Promise.resolve()).then(async () => {
        await Promise.resolve(current.owner.stop()).catch(() => undefined);
      });
      pendingMicrophoneRelease = wait;
      void wait.finally(() => {
        if (pendingMicrophoneRelease === wait) pendingMicrophoneRelease = null;
      });
    });
    voiceMicrophoneChannel = channel;
    return channel;
  } catch {
    return null;
  }
}

function broadcastVoiceMicrophoneClaim(): void {
  const channel = ensureVoiceMicrophoneChannel();
  if (!channel) return;
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
    channel.postMessage({ type: "claim", tabId: getVoiceMicrophoneTabId() });
  } catch {
    // Ignore cross-tab broadcast errors when channel delivery is unavailable.
  }
}

/**
 * Claims exclusive microphone access across voice modes and browser tabs, stopping any previous
 * owner first. Runs synchronously when no other local owner or pending release exists.
 */
export function claimVoiceMicrophone(
  owner: VoiceMicrophoneOwner,
): (() => void) | Promise<(() => void) | null> {
  const claimId = ++voiceMicrophoneClaimSerial;
  broadcastVoiceMicrophoneClaim();
  const previous = activeVoiceMicrophoneClaim?.owner ?? null;
  const releaseClaim = () => {
    if (activeVoiceMicrophoneClaim?.id !== claimId) return;
    activeVoiceMicrophoneClaim = null;
    closeVoiceMicrophoneChannel();
  };
  if (pendingMicrophoneRelease === null && (previous === null || previous === owner)) {
    activeVoiceMicrophoneClaim = { id: claimId, owner };
    return releaseClaim;
  }
  activeVoiceMicrophoneClaim = null;
  const wait = (pendingMicrophoneRelease ?? Promise.resolve()).then(async () => {
    if (previous !== null && previous !== owner) {
      await Promise.resolve(previous.stop()).catch(() => undefined);
    }
  });
  pendingMicrophoneRelease = wait;
  return wait.then(() => {
    if (pendingMicrophoneRelease === wait) pendingMicrophoneRelease = null;
    if (claimId !== voiceMicrophoneClaimSerial) return null;
    ensureVoiceMicrophoneChannel();
    activeVoiceMicrophoneClaim = { id: claimId, owner };
    return releaseClaim;
  });
}

export function isVoiceOwnerPresented(ownerKey: string | null): boolean {
  return ownerKey !== null && (presentedOwners.get(ownerKey)?.length ?? 0) > 0;
}

export function getPresentedVoiceOwnerWindow(ownerKey: string | null): Window | null {
  if (ownerKey === null) return null;
  const windows = presentedOwners.get(ownerKey);
  if (!windows) return null;
  for (let i = windows.length - 1; i >= 0; i -= 1) {
    const candidate = windows[i];
    if (candidate) return candidate;
  }
  return null;
}

export function presentVoiceOwner(ownerKey: string, ownerWindow: Window | null = null): () => void {
  const list = presentedOwners.get(ownerKey);
  if (list) list.push(ownerWindow);
  else presentedOwners.set(ownerKey, [ownerWindow]);
  for (const listener of presentationListeners) listener();
  return () => {
    const current = presentedOwners.get(ownerKey);
    if (current) {
      const idx = current.lastIndexOf(ownerWindow);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) presentedOwners.delete(ownerKey);
    }
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}

export function backgroundVoiceInput() {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      !presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    )
      return session;
  }
  return null;
}

export function hasPresentedActiveVoiceInput(): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    ) {
      return true;
    }
  }
  return false;
}
