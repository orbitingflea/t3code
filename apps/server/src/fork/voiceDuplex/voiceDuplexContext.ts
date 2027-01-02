import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { SpokenCallMessageResult } from "@t3tools/contracts/fork/spokenCall";
import {
  type VoiceDuplexContext,
  type VoiceDuplexUpdate,
  voiceFastMessageIdOf,
} from "@t3tools/contracts/fork/voiceDuplex";
import {
  LIVE_VOICE_CONTEXT_KIND,
  type LiveVoiceContextPayload,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import {
  createLiveVoiceContextRecord,
  defaultVoiceDuplexSpeakingPolicy,
  extractLiveVoiceContext,
} from "@t3tools/shared/fork/liveVoicePrompt";

// A context record holds 64,000 characters. The rest of what is unread goes with the next message.
const MAX_UPDATES_ENCODED_CHARS = 40_000;

export const encodedLength = (updates: ReadonlyArray<VoiceDuplexUpdate>) =>
  updates.reduce((length, update) => length + JSON.stringify(update).length, 0);

export function updatesThatFit<Update extends { readonly update: VoiceDuplexUpdate }>(
  unread: ReadonlyArray<Update>,
  /** What the same message carries before them. */
  before: ReadonlyArray<VoiceDuplexUpdate> = [],
): ReadonlyArray<Update> {
  let length = encodedLength(before);
  const end = unread.findIndex(({ update }) => {
    length += encodedLength([update]);
    return length > MAX_UPDATES_ENCODED_CHARS;
  });
  return end === -1 ? unread : unread.slice(0, Math.max(end, 1));
}

/** How much of a speech the user heard, or undefined when they heard it all. */
export const heardOf = ({
  status,
  text,
  heardCount,
  totalSentences,
  cutoffCharIndex,
}: SpokenCallMessageResult): string | undefined =>
  status === "completed" || heardCount >= totalSentences
    ? undefined
    : heardCount === 0
      ? "interrupted; the user heard none of it"
      : `interrupted; the user heard only up to: ${JSON.stringify(text.slice(0, cutoffCharIndex).trim().slice(-120))}`;

const withPayload = (
  context: OrchestrationMessageContext,
  payload: LiveVoiceContextPayload,
): OrchestrationMessageContext => ({
  ...context,
  records: context.records.map((record): ComposerContextRecord =>
    record.kind === LIVE_VOICE_CONTEXT_KIND ? { ...record, payload } : record,
  ),
});

const withUpdates = (updates: ReadonlyArray<VoiceDuplexUpdate>) =>
  updates.length === 0 ? {} : { updates };

/** Only the server may say that two agents answer, so what a client claims is dropped. */
export function withoutVoiceDuplex<C extends OrchestrationMessageContext | undefined>(
  context: C,
): C | OrchestrationMessageContext {
  const voice = extractLiveVoiceContext(context);
  if (context === undefined || voice?.duplex === undefined) return context;
  const { duplex: _duplex, ...payload } = voice;
  return withPayload(context, payload);
}

/**
 * Whether the fast agent gets this message too, and so may answer it before the thread's own agent
 * reads it. A typed message only carries what was said aloud before it.
 */
export function isForBothVoiceAgents(context: OrchestrationMessageContext | undefined) {
  const voice = extractLiveVoiceContext(context);
  return voice?.duplex?.track === "slow" && voice.surface !== "typed";
}

/** What another runner needs of a live-voice message, without how the main thread's agent replies. */
export function relayedVoiceContext(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  const voice = extractLiveVoiceContext(context);
  if (context === undefined || voice === null) return context;
  const {
    duplex: _duplex,
    replyMode: _replyMode,
    fastAgent: _fastAgent,
    precedingMessageIds: _precedingMessageIds,
    ...payload
  } = voice;
  return withPayload(context, payload);
}

export function slowVoiceContext(
  context: OrchestrationMessageContext,
  voice: LiveVoiceContextPayload,
  updates: ReadonlyArray<VoiceDuplexUpdate>,
): OrchestrationMessageContext {
  return withPayload(context, {
    ...voice,
    duplex: {
      track: "slow",
      speakingPolicy: defaultVoiceDuplexSpeakingPolicy("slow", voice.replyMode),
      ...withUpdates(updates),
    },
  });
}

export function fastVoiceContext(
  context: OrchestrationMessageContext,
  voice: LiveVoiceContextPayload,
  duplex: Pick<VoiceDuplexContext, "latestUserMessageId"> & {
    readonly updates: ReadonlyArray<VoiceDuplexUpdate>;
  },
): OrchestrationMessageContext {
  const { updates, ...latest } = duplex;
  return withPayload(context, {
    ...voice,
    ...(voice.precedingMessageIds === undefined
      ? {}
      : { precedingMessageIds: voice.precedingMessageIds.map(voiceFastMessageIdOf) }),
    duplex: {
      track: "fast",
      speakingPolicy: defaultVoiceDuplexSpeakingPolicy("fast", voice.replyMode),
      ...latest,
      ...withUpdates(updates),
    },
  });
}

export const newVoiceContext = (payload: LiveVoiceContextPayload): OrchestrationMessageContext => ({
  version: 1,
  records: [{ ...createLiveVoiceContextRecord(), payload }],
});

/** Tells the slow agent what was said aloud before a message the user typed. */
export function typedContextWithUpdates(
  context: OrchestrationMessageContext | undefined,
  updates: ReadonlyArray<VoiceDuplexUpdate>,
): OrchestrationMessageContext {
  const { records } = newVoiceContext({
    surface: "typed",
    duplex: { track: "slow", ...withUpdates(updates) },
  });
  return { version: 1, records: [...(context?.records ?? []), ...records] };
}

export const draftVoiceContext = (
  voice: Pick<LiveVoiceContextPayload, "replyMode" | "surface"> | null | undefined,
  draft: VoiceDuplexUpdate,
): OrchestrationMessageContext =>
  newVoiceContext({
    ...(voice?.replyMode === undefined ? {} : { replyMode: voice.replyMode }),
    ...(voice?.surface === undefined ? {} : { surface: voice.surface }),
    duplex: {
      track: "fast",
      speakingPolicy: defaultVoiceDuplexSpeakingPolicy("fast", voice?.replyMode),
      updates: [draft],
    },
  });
