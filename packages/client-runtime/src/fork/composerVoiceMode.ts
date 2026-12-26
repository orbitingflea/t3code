import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { canRecordRawAudioForModel } from "@t3tools/shared/fork/voiceTranscription";
import * as Schema from "effect/Schema";

export const ComposerVoiceMode = Schema.Literals(["dictation", "live-voice", "voice-call"]);
export type ComposerVoiceMode = typeof ComposerVoiceMode.Type;

export type ComposerAudioSupport = "supported" | "unsupported-model" | "unavailable";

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
  readonly activeLiveMode: "live-voice" | "voice-call" | null;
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
