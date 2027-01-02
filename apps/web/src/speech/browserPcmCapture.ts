import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputFailure,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import * as Schema from "effect/Schema";
import { keepScreenAwake } from "./keepScreenAwake";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import {
  messageFromError,
  translatableError,
  translatableMessage,
} from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/** A track can mute for a moment (a device renegotiating) and recover with the take intact. */
const MUTE_GRACE_MS = 1_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;

export interface BrowserPcmStream {
  readonly start: () => void;
  readonly pause: () => void;
  readonly stop: () => Promise<void>;
  readonly dispose: () => void;
}

export interface PrepareBrowserPcmStreamInput {
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly signal: AbortSignal;
  readonly onPcm: (pcm: Float32Array<ArrayBuffer>) => void;
  readonly onLevel: (level: number) => void;
  readonly onError: (failure: VoiceInputFailure) => void;
  readonly stopTimeoutMs?: number;
  readonly audioConstraints?: MediaTrackConstraints | undefined;
}

/**
 * Opens the chosen microphone and runs the shared `t3-pcm-capture` AudioWorklet stream. The screen
 * stays on until the stream is disposed.
 */
export async function prepareBrowserPcmStream(
  input: PrepareBrowserPcmStreamInput,
): Promise<BrowserPcmStream> {
  const { signal } = input;
  signal.throwIfAborted();

  let stream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let muteTimeout: ReturnType<typeof setTimeout> | undefined;
  let checkingMute = false;
  let onRecord: (() => void) | undefined;
  let onPause: (() => void) | undefined;
  let releaseScreen: (() => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(muteTimeout);
    muteTimeout = undefined;
    checkingMute = false;
    onRecord = undefined;
    onPause = undefined;
    releaseScreen?.();
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void audioContext?.close();
    audioContext = undefined;
    stopped?.resolve();
    stopped = undefined;
    input.onLevel(0);
  };

  let onPrepareAbort: (() => void) | undefined;
  const prepareAborted = new Promise<never>((_, reject) => {
    onPrepareAbort = () => {
      dispose();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onPrepareAbort, { once: true });
  });
  void prepareAborted.catch(() => {});
  const awaitSetup = <T>(promise: Promise<T>): Promise<T> =>
    Promise.race([promise, prepareAborted]);

  try {
    const microphoneId = await awaitSetup(Promise.resolve(input.getMicrophoneId()));
    signal.throwIfAborted();
    const captured = await new Promise<MediaStream>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      const permission = requestMicrophone(microphoneId, signal, input.audioConstraints);
      signal.addEventListener("abort", onAbort, { once: true });
      void permission.then(
        (media) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) media.getTracks().forEach((track) => track.stop());
          else resolve(media);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
    if (signal.aborted) {
      captured.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    stream = captured;
    releaseScreen = keepScreenAwake();

    const onTrackSilenced = () => {
      clearTimeout(muteTimeout);
      muteTimeout = undefined;
      checkingMute = false;
      if (disposed || signal.aborted) return;
      input.onError({
        ...translatableMessage(msg("The microphone disconnected.")),
        code: "microphone-disconnected",
      });
    };
    let recording = false;
    const onTrackMuted = () => {
      // Until recording starts no samples arrive that could show the flag is wrong.
      if (!recording || muteTimeout !== undefined) return;
      muteTimeout = setTimeout(() => {
        muteTimeout = undefined;
        checkingMute = true;
        // Only the audio thread knows when sound was captured; a busy page gets chunks late.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        worklet?.port.postMessage("check-sound");
      }, MUTE_GRACE_MS);
    };
    onRecord = () => {
      recording = true;
      // No event fires for a state the track already had.
      if (captured.getTracks().some((track) => track.muted)) onTrackMuted();
    };
    onPause = () => {
      recording = false;
      clearTimeout(muteTimeout);
      muteTimeout = undefined;
      checkingMute = false;
    };
    for (const track of captured.getTracks()) {
      track.addEventListener("ended", onTrackSilenced, { once: true });
      // A muted track stays live and usually delivers only silence, but Windows can flag a
      // microphone that still delivers sound.
      track.addEventListener("mute", onTrackMuted);
      track.addEventListener("unmute", () => {
        clearTimeout(muteTimeout);
        muteTimeout = undefined;
        checkingMute = false;
      });
      if (track.readyState === "ended") onTrackSilenced();
    }

    const context = new AudioContext();
    audioContext = context;
    await awaitSetup(context.audioWorklet.addModule(workletUrl));
    signal.throwIfAborted();
    const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
    worklet = node;
    node.port.onmessage = ({
      data,
    }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "sound" | "silence">) => {
      if (disposed || signal.aborted) return;
      if (data === "sound" || data === "silence") {
        if (checkingMute && data === "silence") onTrackSilenced();
        checkingMute = false;
        return;
      }
      if (data === "stopped") {
        stopped?.resolve();
        return;
      }
      if (typeof data === "number") {
        input.onLevel(data);
        return;
      }
      input.onPcm(data);
    };
    node.onprocessorerror = () => {
      const error = translatableError(msg("Microphone processing failed."));
      stopped?.reject(error);
      input.onError({ ...messageFromError(error), code: "microphone-failed" });
    };
    context.createMediaStreamSource(captured).connect(node);
    // The processor emits silence, keeping the graph active without microphone playback.
    node.connect(context.destination);
    await awaitSetup(context.resume());
    signal.throwIfAborted();
    // Registered after resume so only a context that later leaves "running" is reported;
    // the identity check skips the "closed" change from our own cleanup.
    context.addEventListener("statechange", () => {
      if (disposed || audioContext !== context || context.state === "running") return;
      const error = translatableError(msg("Microphone processing failed."));
      stopped?.reject(error);
      input.onError({ ...messageFromError(error), code: "microphone-failed" });
    });
  } catch (error) {
    dispose();
    throw error;
  } finally {
    if (onPrepareAbort) signal.removeEventListener("abort", onPrepareAbort);
  }

  const stopTimeoutMs = input.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  return {
    start: () => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
      onRecord?.();
    },
    pause: () => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("pause");
      onPause?.();
    },
    stop: async () => {
      if (disposed || !worklet) {
        dispose();
        return;
      }
      if (signal.aborted) {
        dispose();
        return;
      }
      const pending = new Promise<void>((resolve, reject) => {
        stopped = { resolve, reject };
      });
      const timeout = setTimeout(
        () => stopped?.reject(translatableError(msg("Microphone capture did not stop."))),
        stopTimeoutMs,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
      } finally {
        clearTimeout(timeout);
        dispose();
      }
    },
    dispose,
  };
}

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onError: (failure: VoiceInputFailure) => void;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
    /** Settles once audio flows, or once it never will; `canStream` tells which. */
    recording: Promise<void>,
  ) => Promise<PreparedBrowserTranscription>,
) {
  let recordingUri: string | null = null;
  let chunks: Float32Array<ArrayBuffer>[] = [];
  let pcmStream: BrowserPcmStream | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let recordingStarted: (() => void) | undefined;

  const saveRecording = (recorded: Float32Array<ArrayBuffer>[]) => {
    if (!recorded.length) return;
    recordingUri = URL.createObjectURL(new Blob(recorded, { type: "application/octet-stream" }));
  };

  const cleanupCapture = () => {
    pcmStream?.dispose();
    pcmStream = undefined;
    chunks = [];
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    recordingStarted?.();
    recordingStarted = undefined;
    input.onLevel(0);
  };

  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async (captureSignal = signal) => {
      if (!captureSignal) throw translatableError(msg("Voice transcription is not prepared."));
      signal = captureSignal;
      captureSignal.throwIfAborted();
      if (recordingUri) URL.revokeObjectURL(recordingUri);
      recordingUri = null;
      chunks = [];
      try {
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
        pcmStream = await prepareBrowserPcmStream({
          getMicrophoneId: input.getMicrophoneId,
          signal: captureSignal,
          onPcm: (data) => {
            if (feed) feed(data);
            else chunks.push(data);
          },
          onLevel: input.onLevel,
          onError: input.onError,
=======
        const onTrackSilenced = () => {
          clearTimeout(muteTimeout);
          muteTimeout = undefined;
          checkingMute = false;
          if (captureSignal.aborted) return;
          input.onError({
            ...translatableMessage(msg("The microphone disconnected.")),
            code: "microphone-disconnected",
          });
        };
        let recording = false;
        const onTrackMuted = () => {
          // Until recording starts no samples arrive that could show the flag is wrong.
          if (!recording || muteTimeout !== undefined) return;
          muteTimeout = setTimeout(() => {
            muteTimeout = undefined;
            checkingMute = true;
            // Only the audio thread knows when sound was captured; a busy page gets chunks late.
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
            worklet?.port.postMessage("check-sound");
          }, MUTE_GRACE_MS);
        };
        onRecord = () => {
          recording = true;
          // No event fires for a state the track already had.
          if (captured.getTracks().some((track) => track.muted)) onTrackMuted();
        };
        for (const track of captured.getTracks()) {
          track.addEventListener("ended", onTrackSilenced, { once: true });
          // A muted track stays live and usually delivers only silence, but Windows can flag a
          // microphone that still delivers sound.
          track.addEventListener("mute", onTrackMuted);
          track.addEventListener("unmute", () => {
            clearTimeout(muteTimeout);
            muteTimeout = undefined;
            checkingMute = false;
          });
          if (track.readyState === "ended") onTrackSilenced();
        }
        const context = new AudioContext();
        audioContext = context;
        await context.audioWorklet.addModule(workletUrl);
        captureSignal.throwIfAborted();
        const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
        worklet = node;
        node.port.onmessage = ({
          data,
        }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "sound" | "silence">) => {
          if (captureSignal.aborted) return;
          if (data === "sound" || data === "silence") {
            if (checkingMute && data === "silence") onTrackSilenced();
            checkingMute = false;
            return;
          }
          if (data === "stopped") {
            stopped?.resolve();
            return;
          }
          if (typeof data === "number") {
            input.onLevel(data);
            return;
          }
          // Kept while streaming too, so a failed stream still leaves the recording to send.
          chunks.push(data);
          feed?.(data);
        };
        node.onprocessorerror = () => {
          const error = translatableError(msg("Microphone processing failed."));
          stopped?.reject(error);
          input.onError({ ...messageFromError(error), code: "microphone-failed" });
        };
        context.createMediaStreamSource(captured).connect(node);
        // The processor emits silence, keeping the graph active without microphone playback.
        node.connect(context.destination);
        await context.resume();
        captureSignal.throwIfAborted();
        // Registered after resume so only a context that later leaves "running" is reported;
        // the identity check skips the "closed" change from our own cleanup.
        context.addEventListener("statechange", () => {
          if (audioContext !== context || context.state === "running") return;
          const error = translatableError(msg("Microphone processing failed."));
          stopped?.reject(error);
          input.onError({ ...messageFromError(error), code: "microphone-failed" });
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
        });
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record: () => {
      pcmStream?.start();
      recordingStarted?.();
      recordingStarted = undefined;
    },
    stop: async () => {
      const activeStream = pcmStream;
      if (!activeStream) return;
      if (signal?.aborted) {
        cleanupCapture();
        return;
      }
      try {
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
        await activeStream.stop();
        if (!feed && chunks.length) {
          const blob = new Blob(chunks, { type: "application/octet-stream" });
          recordingUri = URL.createObjectURL(blob);
        }
=======
        await pending;
        if (!feed) saveRecording(chunks);
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
      } finally {
        cleanupCapture();
      }
    },
  };

  return {
    recorder,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      URL.revokeObjectURL(uri);
      if (recordingUri === uri) recordingUri = null;
    },
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions): Promise<PreparedVoiceTranscription> => {
        signal = options.signal;
        let acceptingAudio = true;
        stopAcceptingAudio = () => {
          acceptingAudio = false;
        };
        const canStream = () => acceptingAudio && !options.signal.aborted;
        const recording = Promise.withResolvers<void>();
        recordingStarted = recording.resolve;
        options.signal.addEventListener("abort", () => recording.resolve(), { once: true });
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        const pending = prepare(options, canStream, recording.promise)
          .then((prepared) => {
            destination = prepared;
            if (canStream() && prepared.streaming) {
              const recorded = chunks;
              const { finish } = prepared.streaming;
              streaming = {
                ...prepared.streaming,
                // Copying the whole recording would delay every Stop, so only a failure does it.
                finish: (finishOptions) =>
                  finish(finishOptions).catch((error: unknown) => {
                    if (!finishOptions.signal.aborted) saveRecording(recorded);
                    throw error;
                  }),
              };
              feed = prepared.streaming.feed;
              for (const chunk of recorded) feed(chunk);
            }
            return prepared;
          })
          .catch((cause: unknown) => {
            const error = new VoiceTranscriptionError({
              code: "preparation-failed",
              ...(isVoiceTranscriptionError(cause)
                ? messageFromError(cause)
                : translatableMessage(msg("Could not prepare voice transcription."))),
              cause,
            });
            if (canStream()) input.onError(messageFromError(error));
            throw error;
          });
        void pending.catch(() => {});
        return {
          get locale() {
            return destination?.locale ?? "auto";
          },
          get streaming() {
            return streaming;
          },
          async transcribe(uri, transcriptionOptions) {
            const prepared = await pending;
            return prepared.transcribe(uri, transcriptionOptions);
          },
        };
      },
    },
  };
}
