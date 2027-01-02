import {
  VoiceTranscriptionError,
  keepUnlessRefused,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { translatableMessage } from "@t3tools/client-runtime/errors";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

const choiceChangedError = () =>
  new VoiceTranscriptionError({
    code: "cancelled",
    ...translatableMessage(msg("Your transcription choice changed.")),
  });

export function createGrantedRouteTranscriber<Grant, Route>(input: {
  readonly grant: Grant;
  readonly route: Route;
  readonly createTranscriber: (route: Route) => VoiceTranscriber | null;
  readonly readGrant: () => Grant | null;
  readonly readRoute: () => Route | null;
}): VoiceTranscriber | null {
  const initial = input.createTranscriber(input.route);
  if (!initial) return null;
  const mapDisconnect = (error: unknown, signal: AbortSignal): never => {
    if (
      !signal.aborted &&
      isVoiceTranscriptionError(error) &&
      error.code === "cancelled" &&
      input.readGrant() === input.grant
    ) {
      throw new Error("Voice transcription connection lost.", { cause: error });
    }
    throw error;
  };
  return {
    async prepare({ signal }) {
      let activeRoute = input.route;
      let active = await initial.prepare({ signal }).catch((e) => mapDisconnect(e, signal));
      const start = active.start;
      return {
        get locale() {
          return active.locale;
        },
        ...(start
          ? { start: (uri, opts) => start(uri, opts).catch((e) => mapDisconnect(e, opts.signal)) }
          : {}),
        async transcribe(uri, opts) {
          try {
            let current = active;
            const nextRoute = input.readRoute();
            if (nextRoute !== activeRoute) {
              if (input.readGrant() !== input.grant) throw choiceChangedError();
              const fresh = nextRoute ? input.createTranscriber(nextRoute) : null;
              if (!fresh || !nextRoute) throw new Error("Voice transcription unavailable.");
              current = await fresh.prepare(opts);
            }
            const text = await current.transcribe(uri, opts);
            active = current;
            if (nextRoute) activeRoute = nextRoute;
            return text;
          } catch (error) {
            return mapDisconnect(error, opts.signal);
          }
        },
      };
    },
  };
}

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly checkReady?: (() => void) | undefined;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (path: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) throw choiceChangedError();
  }
  return {
    async prepare({ signal }) {
      check(signal);
      input.checkReady?.();
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
      }, keepUnlessRefused);
      void ready.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(_path, { signal: startSignal }) {
          await ready;
          check(startSignal);
          return null;
        },
        async transcribe(path, { signal: transcribeSignal }) {
          await ready;
          check(transcribeSignal);
          const m4a = path.endsWith(".m4a") ? input.readM4a : undefined;
          const decoded = await (m4a ?? input.decode)(path);
          check(transcribeSignal);
          if (!decoded.length || (!m4a && decoded.length % 2)) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload(
            m4a ? { m4a: decoded } : { s16le: decoded },
            transcribeSignal,
          );
          check(transcribeSignal);
          return text;
        },
      };
    },
  };
}
