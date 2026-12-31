import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveVoiceDuplexFastModel } from "@t3tools/shared/fork/voiceDuplexSettings";
import { canRecordRawAudioForModel } from "@t3tools/shared/fork/voiceTranscription";
import * as Schema from "effect/Schema";

export const ComposerVoiceMode = Schema.Literals([
  "dictation",
  "live-voice",
  "live-voice-fast",
  "voice-call",
]);
export type ComposerVoiceMode = typeof ComposerVoiceMode.Type;

export type ActiveLiveVoiceMode = Exclude<ComposerVoiceMode, "dictation">;

export const isComposerVoiceMode = (value: string): value is ComposerVoiceMode =>
  value === "dictation" ||
  value === "live-voice" ||
  value === "live-voice-fast" ||
  value === "voice-call";

export const activeLiveVoiceModeOf = (session: {
  readonly mode: LiveVoiceReplyMode;
  readonly fastAgent: boolean;
}): ActiveLiveVoiceMode =>
  session.mode === "spoken" ? "voice-call" : session.fastAgent ? "live-voice-fast" : "live-voice";

export const liveVoiceStartOptionsForMode = (
  mode: ActiveLiveVoiceMode,
): { readonly mode: LiveVoiceReplyMode; readonly fastAgent: boolean } =>
  mode === "voice-call"
    ? { mode: "spoken", fastAgent: false }
    : { mode: "text", fastAgent: mode === "live-voice-fast" };

export type ComposerAudioSupport = "supported" | "unsupported-model" | "unavailable";

export type LiveVoiceFastSupport =
  | "supported"
  | "side-chat"
  | "subagent"
  | "no-fast-model"
  | "unsupported-server"
  | "unavailable";

export function resolveLiveVoiceFastSupport(input: {
  readonly isSideChat?: boolean | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly serverSupported?: boolean | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | null | undefined;
  readonly settings:
    | Pick<
        ServerSettings,
        "voiceDuplexFastModelSelection" | "providerInstances" | "projectSettingsOverrides"
      >
    | null
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): LiveVoiceFastSupport {
  if (input.isSideChat === true) return "side-chat";
  if (input.isSubagent === true) return "subagent";
  if (input.serverSupported === false) return "unsupported-server";
  if (input.providers == null || input.settings == null) return "unavailable";
  return resolveVoiceDuplexFastModel(input.settings, input.providers, input.projectId) !== null
    ? "supported"
    : "no-fast-model";
}

export function resolveComposerAudioSupport(input: {
  readonly maxAudioBytes: number | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | null | undefined;
  readonly selection:
    | { readonly instanceId: ProviderInstanceId; readonly model: string }
    | null
    | undefined;
  readonly settings?:
    | Pick<
        ServerSettings,
        "voiceTranscriptionModelSelection" | "providerInstances" | "projectSettingsOverrides"
      >
    | null
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): ComposerAudioSupport {
  const { maxAudioBytes, providers, selection } = input;
  if (maxAudioBytes == null || providers == null || selection == null) {
    return "unavailable";
  }
  if (
    canRecordRawAudioForModel(providers, selection, {
      settings: input.settings,
      projectId: input.projectId,
    })
  ) {
    return "supported";
  }
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined) {
    return "unavailable";
  }
  const modelKnown = provider.models.some(
    (candidate) =>
      candidate.slug === selection.model || candidate.aliases?.includes(selection.model) === true,
  );
  return modelKnown ? "unsupported-model" : "unavailable";
}

interface ComposerVoiceModeResolutionInput {
  readonly preferredMode: ComposerVoiceMode;
  readonly dictationShown: boolean;
  readonly dictationCanStart: boolean;
  readonly dictationActive: boolean;
  readonly liveVoiceAllowed: boolean;
  readonly liveVoiceAvailable: boolean;
  readonly liveVoiceFastAvailable?: boolean | undefined;
  readonly activeLiveMode: ActiveLiveVoiceMode | null;
}

interface ComposerVoiceModeResolution {
  readonly effectiveMode: ComposerVoiceMode | null;
  readonly showSwitcher: boolean;
}

export function resolveComposerVoiceMode(
  input: ComposerVoiceModeResolutionInput,
): ComposerVoiceModeResolution {
  const showSwitcher = input.liveVoiceAllowed;

  if (input.dictationActive) {
    return {
      effectiveMode: "dictation",
      showSwitcher,
    };
  }
  if (!input.liveVoiceAllowed) {
    if (input.dictationShown) {
      return {
        effectiveMode: "dictation",
        showSwitcher: false,
      };
    }
    if (input.activeLiveMode !== null) {
      return {
        effectiveMode: input.activeLiveMode,
        showSwitcher: false,
      };
    }
    return {
      effectiveMode: null,
      showSwitcher: false,
    };
  }
  if (input.preferredMode === "dictation") {
    if (!input.dictationShown) {
      return {
        effectiveMode: input.activeLiveMode ?? "live-voice",
        showSwitcher: true,
      };
    }
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
    };
  }
  if (input.activeLiveMode === input.preferredMode) {
    return {
      effectiveMode: input.preferredMode,
      showSwitcher: true,
    };
  }
  const fastAvailable = input.liveVoiceFastAvailable ?? input.liveVoiceAvailable;
  if (input.preferredMode === "live-voice-fast" && !fastAvailable && input.liveVoiceAvailable) {
    return {
      effectiveMode: "live-voice",
      showSwitcher: true,
    };
  }
  if (!input.liveVoiceAvailable && input.dictationCanStart) {
    return {
      effectiveMode: "dictation",
      showSwitcher: true,
    };
  }
  return {
    effectiveMode: input.preferredMode,
    showSwitcher: true,
  };
}
