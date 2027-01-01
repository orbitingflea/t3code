import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceChunkRole,
  LiveVoiceReplyMode,
  LiveVoiceScreenView,
  LiveVoiceSelection,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  createLiveVoiceContextRecord,
  LIVE_VOICE_FINALIZE_ONLY_TEXT,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { msg } from "gt-i18n";

import type { PreparedConnection } from "../connection/index.ts";
import { translatableError } from "../errors/translatable.ts";
import type { RunEnvironmentSpeech } from "../readAloud.ts";
import type { LiveVoiceSessionDeps } from "./liveVoiceSession.ts";
import {
  detectEnvironmentVoiceTurnEndpoint,
  fetchEnvironmentVoiceVadModel,
  prepareEnvironmentVoiceTurnEndpoint,
} from "./voiceTurnEndpoint.ts";

/** The parts of a live session its environment serves: the speech model and the pause check. */
export function createLiveVoiceEnvironmentDeps(options: {
  readonly connection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly run: RunEnvironmentSpeech;
}): Pick<LiveVoiceSessionDeps, "prepareEndpoint" | "fetchVadModel" | "detectTurnEndpoint"> {
  const vadModels = new Map<EnvironmentId, Uint8Array>();
  const connected = (environmentId: EnvironmentId) => {
    const prepared = options.connection(environmentId);
    if (!prepared) throw translatableError(msg("The environment is not connected."));
    return prepared;
  };
  return {
    prepareEndpoint: async (environmentId, signal) => {
      const result = await options.run(
        prepareEnvironmentVoiceTurnEndpoint(connected(environmentId)),
        signal,
      );
      return { earlyChunkSupported: result.earlyChunkSupported === true };
    },
    fetchVadModel: async (environmentId, signal) => {
      const cached = vadModels.get(environmentId);
      if (cached) return cached;
      const bytes = await options.run(
        fetchEnvironmentVoiceVadModel(connected(environmentId)),
        signal,
      );
      vadModels.set(environmentId, bytes);
      return bytes;
    },
    detectTurnEndpoint: async (environmentId, wav, signal) => {
      const result = await options.run(
        detectEnvironmentVoiceTurnEndpoint(
          connected(environmentId),
          wav,
          "audio/wav",
          () => !signal.aborted,
        ),
        signal,
      );
      return { complete: result.complete };
    },
  };
}

/** The text and context of one spoken turn; a turn without audio only closes a split utterance. */
export function liveVoiceTurnContent(input: {
  readonly hasAudio: boolean;
  readonly replyMode?: LiveVoiceReplyMode | undefined;
  readonly fastAgent?: boolean | undefined;
  readonly selections?: ReadonlyArray<LiveVoiceSelection> | undefined;
  readonly screen?: ReadonlyArray<LiveVoiceScreenView> | undefined;
  readonly chunkRole?: LiveVoiceChunkRole | undefined;
  readonly utteranceId?: string | undefined;
  readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
}) {
  const {
    hasAudio,
    replyMode,
    fastAgent,
    selections = [],
    screen = [],
    chunkRole,
    utteranceId,
    precedingMessageIds,
  } = input;
  return {
    text: hasAudio ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT : LIVE_VOICE_FINALIZE_ONLY_TEXT,
    context: {
      version: 1 as const,
      records: [
        createLiveVoiceContextRecord({
          ...(replyMode === undefined ? {} : { replyMode }),
          ...(fastAgent === true ? { fastAgent: true } : {}),
          ...(selections.length === 0 ? {} : { selections }),
          ...(screen.length === 0 ? {} : { screen }),
          ...(chunkRole === undefined ? {} : { chunkRole }),
          ...(utteranceId === undefined ? {} : { utteranceId }),
          ...(precedingMessageIds === undefined ? {} : { precedingMessageIds }),
        }),
      ],
    },
  };
}
