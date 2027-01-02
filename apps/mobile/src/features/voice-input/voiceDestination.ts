import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
} from "@t3tools/contracts/speech";
import {
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  prewarmEnvironmentSpeech,
  requireCloudSpeechKey,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  transcribeServerModelPcm,
  VoiceTranscriptionError,
  voiceConnectionLost,
  voiceDestinationDisconnected,
} from "@t3tools/client-runtime/voice-input";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  resolveServerModelDictationStatus,
  scopeServerModelDictationContext,
} from "@t3tools/shared/fork/voiceTranscription";
import { effectiveSpeechLanguage, voiceM4aMode } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { requireOptionalNativeModule } from "expo";
import { File } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { launchFreshAtom } from "../../state/launch-fresh";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { readVoiceGrant, type VoiceGrant, writeVoiceGrant } from "./voiceGrantStorage";
import type { ServerModelDictationContext } from "@t3tools/contracts/fork/voiceTranscription";

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

let choiceRevision = 0;

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
/** OpenRouter has no default model, so a cloud choice without one is no choice at all. */
function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudDestination | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  return { kind: "cloud", environmentId, provider };
}

export function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  mode?: CloudSpeechProvider | "server-model",
  model?: CloudSpeechModelId,
) {
  choiceRevision++;
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : mode === "server-model"
        ? { kind: "server-model", environmentId }
        : mode
          ? cloudVoiceDestination(environmentId, mode, model)
          : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: uuidv4(), destination };
  writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  const revision = ++choiceRevision;
  return () => {
    if (revision === choiceRevision) chooseVoiceDestination(id, provider, model);
  };
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

export function decodeRecording(uri: string) {
  if (!native?.decodeRecording)
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Update T3 Code to transcribe on an environment.")),
    });
  return native.decodeRecording(uri);
}

const voiceConnections = (
  capability: "voiceTranscription" | "cloudVoiceTranscription" | "serverModelVoiceTranscription",
) =>
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const environment = get(environmentPresentations.presentationAtom(id));
      const sessionState = get(environmentSession.sessionStateAtom(id));
      if (
        !hasEnvironmentVoiceCapture ||
        environment?.connection.phase !== "connected" ||
        !environment.serverConfig?.environment.capabilities[capability] ||
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
        !sessionHasScope(sessionState, AuthOrchestrationOperateScope) ||
        (capability === "serverModelVoiceTranscription" &&
          !sessionHasScope(sessionState, AuthOrchestrationReadScope))
=======
        !get(launchFreshAtom) ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        )
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
      )
        return null;
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    }),
  );
export const voiceConnectionAtom = voiceConnections("voiceTranscription");
export const cloudVoiceConnectionAtom = voiceConnections("cloudVoiceTranscription");
export const serverModelVoiceConnectionAtom = voiceConnections("serverModelVoiceTranscription");

// React Native's XMLHttpRequest fetch follows redirects. Expo's native transport honors redirect: "error".
export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend())
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            return expoFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
});

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection, canStart: () => boolean) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

function environmentTranscriber(
  connection: () => PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudDestination,
  serverModel?: {
    readonly context?: ServerModelDictationContext | undefined;
    readonly checkReady: () => string | null;
  },
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
  const mode = voiceM4aMode(prepared.descriptor?.capabilities);
  const useM4a =
    mode === "decode" ||
    (mode === "passthrough" && (provider !== undefined || serverModel !== undefined));
=======
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
  return createEnvironmentTranscriber({
    canSend,
    checkReady: serverModel
      ? () => {
          const unavailableReason = serverModel.checkReady();
          if (unavailableReason) {
            throw new VoiceTranscriptionError({ code: "unavailable", message: unavailableReason });
          }
        }
      : undefined,
    prepare: async (signal) => {
      if (serverModel) return "auto";
      if (provider) {
        await runSpeech(requireCloudSpeechKey(connection(), provider), signal, canSend);
        return "auto";
      }
      const status = await runSpeech(getEnvironmentSpeechStatus(connection()), signal, canSend);
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model")
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      return status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            "auto",
          )
        : "auto";
    },
    // Read per upload: a restarted host may no longer decode M4A.
    get readM4a() {
      const mode = voiceM4aMode(connection().descriptor?.capabilities);
      return mode === "decode" || (mode === "passthrough" && provider !== undefined)
        ? (uri: string) => new File(uri).bytes()
        : undefined;
    },
    decode: decodeRecording,
    upload: async (pcm, signal) =>
      (
        await runSpeech(
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
          serverModel
            ? transcribeServerModelPcm(
                prepared,
=======
          provider
            ? transcribeCloudPcm(
                connection(),
                provider,
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
                serverModel.context,
              )
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
            : provider
              ? transcribeCloudPcm(
                  prepared,
                  provider,
                  pcm,
                  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                  canSend,
                  model,
                )
              : transcribeEnvironmentPcm(
                  prepared,
                  pcm,
                  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                  canSend,
                ),
=======
            : transcribeEnvironmentPcm(
                connection(),
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
              ),
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
          signal,
          canSend,
        )
      ).text,
  });
}

const speechAtom = <A, E>(
  id: EnvironmentId,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  connectionAtom = voiceConnectionAtom,
) =>
  Atom.make((get) => {
    const prepared = get(connectionAtom(id));
    return prepared
      ? Effect.tryPromise({
          try: (signal) => runSpeech(read(prepared), signal),
          catch: (cause) =>
            new VoiceTranscriptionError({
              code: "unavailable",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        })
      : Effect.succeed(null);
  });

export const voiceSpeechStatusAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getEnvironmentSpeechStatus),
);
export const cloudVoiceKeysAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getCloudSpeechKeys, cloudVoiceConnectionAtom),
);
export const cloudVoiceModelsAtom = Atom.family((id: EnvironmentId | null) =>
  id === null
    ? Atom.make(Effect.succeed(null))
    : speechAtom(id, getCloudSpeechModels, cloudVoiceConnectionAtom),
);
export const voiceSpeechModelsAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared)),
);
// Fetched once for the model sheet; download progress polls the lighter list above.
export const voiceSpeechBenchmarksAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared, true)),
);

/** Names the granted environment while it is out of reach, so the mic stays and can say so. */
export const disconnectedVoiceDestinationAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return null;
  const grant = get(voiceGrantAtom);
  if (!grant || !hasEnvironmentVoiceCapture) return null;
  const environment = get(
    environmentPresentations.presentationAtom(grant.destination.environmentId),
  );
  return environment && voiceDestinationDisconnected(environment.connection.phase)
    ? environment.entry.target.label
    : null;
});

// null selects on-device; a grant with no usable transcriber must never fall back.
export const voiceRouteAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const serverModel = grant.destination.kind === "server-model";
  const cloud = grant.destination.kind === "cloud" ? grant.destination : undefined;
  const connectionAtom = (
    serverModel
      ? serverModelVoiceConnectionAtom
      : cloud
        ? cloudVoiceConnectionAtom
        : voiceConnectionAtom
  )(grant.destination.environmentId);
  const connection = get(connectionAtom);
  const registry = get.registry;
  const canSend = () =>
    registry.get(voiceGrantAtom) === grant && registry.get(connectionAtom) === connection;
  const checkReady = (context?: ServerModelDictationContext) => {
    const config = registry.get(
      environmentPresentations.presentationAtom(grant.destination.environmentId),
    )?.serverConfig;
    if (!config) return null;
    const providers = registry.get(
      serverEnvironment.providersValueAtom(grant.destination.environmentId),
    );
    const status = resolveServerModelDictationStatus(
      config.settings,
      providers,
      context?.projectId ?? null,
    );
    return status.available ? null : status.reason;
  };
  return {
    transcriber:
      connection &&
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
      ((draft?: {
        readonly environmentId: EnvironmentId;
        readonly context: ServerModelDictationContext;
      }) => {
        const scoped = draft
          ? scopeServerModelDictationContext({
              destinationEnvironmentId: grant.destination.environmentId,
              draftEnvironmentId: draft.environmentId,
              context: draft.context,
            })
          : undefined;
        return environmentTranscriber(
          connection,
          canSend,
          cloud,
          serverModel ? { context: scoped, checkReady: () => checkReady(scoped) } : undefined,
        );
      }),
=======
      environmentTranscriber(
        () => {
          const current = registry.get(connectionAtom);
          if (!current) throw voiceConnectionLost();
          return current;
        },
        () => registry.get(voiceGrantAtom) === grant,
        cloud,
      ),
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
  };
});
