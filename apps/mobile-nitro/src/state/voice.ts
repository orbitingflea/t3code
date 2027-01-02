import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  cancelEnvironmentSpeechModelDownload,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getSpeechSynthesisModels,
  installEnvironmentSpeechModel,
  prewarmEnvironmentSpeech,
  removeEnvironmentSpeechModel,
  requireCloudSpeechKey,
  selectEnvironmentSpeechModel,
  setCloudSpeechKey,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  transcribeServerModelPcm,
  unloadEnvironmentSpeechModel,
  VoiceTranscriptionError,
  voiceConnectionLost,
  voiceDestinationDisconnected,
} from "@t3tools/client-runtime/voice-input";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
} from "@t3tools/contracts/speech";
import { effectiveSpeechLanguage, voiceM4aMode } from "@t3tools/shared/speech";
import { T3Voice } from "app-t3voice";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { createEnvironmentTranscriber } from "../features/voice/environmentTranscriber.ts";
import {
  readVoiceGrant,
  type VoiceGrant,
  writeVoiceGrant,
} from "../features/voice/voiceGrantStorage.ts";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentPresentations } from "./environments.ts";
import { preferencesAtom } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { resolveReplyVoiceCatalog } from "./replyVoices.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";
import type { ServerModelDictationContext } from "@t3tools/contracts/fork/voiceTranscription";
import {
  resolveServerModelDictationStatus,
  scopeServerModelDictationContext,
} from "@t3tools/shared/fork/voiceTranscription";

let nativeVoice: T3Voice | undefined;
export const getNativeVoice = (): T3Voice => (nativeVoice ??= new T3Voice());

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:voice-stored-grant"),
);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:voice-choice"),
);

export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
}).pipe(Atom.withLabel("nitro:voice-grant"));

let choiceRevision = 0;

export type CloudVoiceDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;

function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudVoiceDestination | null {
  if (provider === "openrouter") {
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  }
  return { kind: "cloud", environmentId, provider };
}

export async function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  mode?: CloudSpeechProvider | "server-model",
  model?: CloudSpeechModelId,
): Promise<void> {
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
  const grant: VoiceGrant | null = destination && { id: randomUUID(), destination };
  await writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): () => Promise<void> {
  const revision = ++choiceRevision;
  return async () => {
    if (revision === choiceRevision) await chooseVoiceDestination(id, provider, model);
  };
}

const makeVoiceConnections = (
  capability?: "voiceTranscription" | "cloudVoiceTranscription" | "serverModelVoiceTranscription",
) =>
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PreparedConnection | null => {
      const presentation = get(environmentPresentations.presentationAtom(environmentId));
      const sessionState = get(environmentSession.sessionStateAtom(environmentId));
      if (
        presentation?.connection.phase !== "connected" ||
        (capability !== undefined &&
          presentation.serverConfig?.environment.capabilities[capability] !== true) ||
        !sessionHasScope(sessionState, AuthOrchestrationOperateScope) ||
        (capability === "serverModelVoiceTranscription" &&
          !sessionHasScope(sessionState, AuthOrchestrationReadScope))
      ) {
        return null;
      }
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)));
    }).pipe(Atom.withLabel(`nitro:${capability ?? "liveVoice"}-connection:${environmentId}`)),
  );

/** The environment's prepared connection while it can run local speech models for this session. */
export const voiceConnectionAtom = makeVoiceConnections("voiceTranscription");

/** The environment's prepared connection while it can proxy cloud speech transcription. */
export const cloudVoiceConnectionAtom = makeVoiceConnections("cloudVoiceTranscription");

/** The environment's prepared connection while it can run server-model dictation. */
export const serverModelVoiceConnectionAtom = makeVoiceConnections("serverModelVoiceTranscription");

/** The environment's prepared connection while it can hold a live voice conversation. */
export const liveVoiceConnectionAtom = makeVoiceConnections();

export const readLiveVoiceConnection = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(liveVoiceConnectionAtom(environmentId));

function refreshOnActive(refresh: () => void) {
  return onAppStateChange((state) => {
    if (state === "active") refresh();
  });
}

export const dictationEnabledAtom = Atom.make((get) => {
  if (!get(preferencesAtom).dictationEnabled) return false;
  const destination = get(voiceGrantAtom)?.destination;
  if (!destination) return true;
  if (destination.kind === "server-model") return true;
  if (destination.kind === "cloud") {
    const keysAtom = cloudVoiceKeysAtom(destination.environmentId);
    const keys = get(keysAtom);
    // Null while disconnected, when the keys cannot be read.
    if (!AsyncResult.isSuccess(keys) || !keys.value || keys.value[destination.provider])
      return true;
    if (!keys.waiting) get.addFinalizer(refreshOnActive(() => get.refresh(keysAtom)));
    return false;
  }
  const statusAtom = voiceStatusAtom(destination.environmentId);
  const result = get(statusAtom);
  const status = AsyncResult.getOrElse(result, () => null);
  if (!status?.supported || status.state !== "missing-model") return status?.supported ?? true;
  if (!result.waiting) get.addFinalizer(refreshOnActive(() => get.refresh(statusAtom)));
  return false;
});

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  if (!get(dictationEnabledAtom)) return null;
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
}).pipe(Atom.withLabel("nitro:voice-prewarm-connection"));

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
): Promise<A> {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend()) {
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            }
            return platformFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    signal ? { signal } : undefined,
  );
}

function makeEnvironmentTranscriber(
  connection: () => PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudVoiceDestination,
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
      if (!status.supported) {
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      }
      if (status.state === "missing-model") {
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      }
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
        ? async (path: string) => new Uint8Array(await getNativeVoice().readRecording(path))
        : undefined;
    },
    decode: async (path) => new Uint8Array(await getNativeVoice().decodeRecording(path)),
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

/** Names the granted environment while it is out of reach, so the mic stays and can say so. */
export const disconnectedVoiceDestinationAtom = Atom.make((get) => {
  if (!get(preferencesAtom).dictationEnabled) return null;
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const environment = get(
    environmentPresentations.presentationAtom(grant.destination.environmentId),
  );
  return environment && voiceDestinationDisconnected(environment.connection.phase)
    ? environment.entry.target.label
    : null;
}).pipe(Atom.withLabel("nitro:voice-disconnected-destination"));

// null selects on-device; a grant with no usable transcriber must never fall back silently.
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
        return makeEnvironmentTranscriber(
          connection,
          canSend,
          cloud,
          serverModel ? { context: scoped, checkReady: () => checkReady(scoped) } : undefined,
        );
      }),
=======
      makeEnvironmentTranscriber(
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
}).pipe(Atom.withLabel("nitro:voice-route"));

export const voiceStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechStatus(prepared);
    })
    .pipe(Atom.withLabel(`nitro:voice-status:${environmentId}`)),
);

export const voiceModelsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechModels(prepared);
    })
    .pipe(Atom.withLabel(`nitro:voice-models:${environmentId}`)),
);

interface ReplyVoicesKey {
  readonly provider: SpeechSynthesisProvider | null;
  readonly environmentId: EnvironmentId | null;
}

/**
 * The voices `provider` offers for replies on `environmentId`. With null, they come from the first
 * connected environment that has any.
 */
export const replyVoicesAtom = Atom.family(({ provider, environmentId: only }: ReplyVoicesKey) =>
  connectionAtomRuntime
    .atom((get) => {
      if (provider === null) return Effect.succeed(null);
      const connections = (only === null ? get(connectedEnvironmentIdsAtom) : [only])
        .map((environmentId) => get(liveVoiceConnectionAtom(environmentId)))
        .filter((prepared) => prepared !== null);
      return resolveReplyVoiceCatalog(connections, (prepared) =>
        getSpeechSynthesisModels(prepared, provider),
      );
    })
    .pipe(Atom.withLabel(`nitro:reply-voices:${provider ?? "none"}:${only ?? "any"}`)),
);

// Fetched only to recommend a model; download progress polls the lighter list above.
export const voiceBenchmarksAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(voiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getEnvironmentSpeechModels(prepared, true);
    })
    .pipe(Atom.withLabel(`nitro:voice-benchmarks:${environmentId}`)),
);

export const cloudVoiceKeysAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = get(cloudVoiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getCloudSpeechKeys(prepared);
    })
    .pipe(Atom.withLabel(`nitro:cloud-voice-keys:${environmentId}`)),
);

export const cloudVoiceModelsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  connectionAtomRuntime
    .atom((get) => {
      if (environmentId === null) return Effect.succeed(null);
      const prepared = get(cloudVoiceConnectionAtom(environmentId));
      return prepared === null ? Effect.succeed(null) : getCloudSpeechModels(prepared);
    })
    .pipe(Atom.withLabel(`nitro:cloud-voice-models:${environmentId ?? "none"}`)),
);

interface ModelTarget {
  readonly prepared: PreparedConnection;
  readonly modelId: string;
}

export const installVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:install-model",
  execute: ({ prepared, modelId }: ModelTarget) => installEnvironmentSpeechModel(prepared, modelId),
});

export const selectVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:select-model",
  execute: ({ prepared, modelId }: ModelTarget) => selectEnvironmentSpeechModel(prepared, modelId),
});

export const removeVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:remove-model",
  execute: ({ prepared, modelId }: ModelTarget) => removeEnvironmentSpeechModel(prepared, modelId),
});

export const cancelVoiceModelDownload = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:cancel-download",
  execute: ({ prepared, modelId }: ModelTarget) =>
    cancelEnvironmentSpeechModelDownload(prepared, modelId),
});

export const unloadVoiceModel = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:unload-model",
  execute: (prepared: PreparedConnection) => unloadEnvironmentSpeechModel(prepared),
});

interface CloudKeyTarget {
  readonly prepared: PreparedConnection;
  readonly provider: CloudSpeechProvider;
  readonly value: SettingsSecretValue | null;
}

export const setCloudVoiceKey = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:voice:set-cloud-key",
  execute: ({ prepared, provider, value }: CloudKeyTarget, registry) =>
    setCloudSpeechKey(prepared, provider, value).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          const engine = provider === "openai" ? "openai-realtime" : provider;
          for (const environmentId of [null, prepared.environmentId])
            registry.refresh(replyVoicesAtom({ provider: engine, environmentId }));
        }),
      ),
    ),
});
