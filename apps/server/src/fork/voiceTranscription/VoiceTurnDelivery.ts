import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { EventId, type MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import type { LiveVoiceAudioPieces } from "@t3tools/shared/fork/liveVoiceSelections";
import {
  type ChatVoiceMessage,
  chatVoiceAttachments,
  modelSupportsNativeAudioInput,
  rewriteVoiceMessageForNonAudioModel,
} from "@t3tools/shared/fork/voiceTranscription";
import { joinVerdicts, startVerdict } from "@t3tools/voice-delivery";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { isSlashCommandMessage } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import { withContextSources } from "../../orchestration-v2/ContextHandoffService.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { findHandedOverRuns, findMissedRuns } from "./unsentRuns.ts";
import type { VoiceSelectionCutter } from "./VoiceSelectionCutter.ts";
import {
  applyVoiceTranscriptOutcome,
  ensureVoiceTranscripts,
  resumeVoiceTranscripts,
  voiceClip,
} from "./voiceTranscripts.ts";

const MIN_VOICE_TRANSCRIPTION_WAIT_MS = 15 * 60_000;
const PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS = 7 * 60_000;
const VOICE_STORE_RETRY = { times: 3, schedule: Schedule.spaced("1 second") };
const VOICE_TRANSCRIPTION_TIMEOUT_ERROR = "Voice transcription timed out.";

type VoiceTurnMessageResolution =
  | {
      readonly _tag: "ready";
      readonly message: OrchestrationV2ConversationMessage;
      readonly nativeAudio: boolean;
      /** Set when the message's recording was split at the user's selections. */
      readonly audioPieces?: LiveVoiceAudioPieces;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

type VoiceStartResolution =
  | VoiceTurnMessageResolution
  /** The start must let go of the workspace, run `wait` and start over. */
  | { readonly _tag: "waiting"; readonly wait: Effect.Effect<void> };

type EarlierVoiceItemsResolution =
  | {
      readonly _tag: "ready";
      readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

interface VoiceMessage {
  readonly runId?: RunId | null | undefined;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: VoiceMessageTranscripts | undefined;
}

interface VoiceTranscriptTarget {
  readonly id: MessageId;
  readonly runId?: RunId | null | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly voiceTranscripts?: VoiceMessageTranscripts | undefined;
}

type VoiceTranscriptSettlement =
  | {
      readonly _tag: "completed";
      readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
      /** Earlier parts whose own turn failed. */
      readonly unsentParts: ReadonlyArray<OrchestrationV2ConversationMessage>;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

interface VoiceTranscriptWait {
  readonly threadId: ThreadId;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isActive?: Effect.Effect<boolean> | undefined;
  /** By recording, the last transcription attempt that a wait gave up on. */
  readonly expired?: ExpiredVoiceAttempts | undefined;
}

export type ExpiredVoiceAttempts = Map<string, number>;

interface VoiceAttempt {
  readonly messageId: MessageId;
  readonly attachmentId: string;
  readonly updatedAt: string;
}

/** An edited or resent message can hold the same attachment as another one. */
const recordingKey = (messageId: MessageId, attachmentId: string) => `${messageId}:${attachmentId}`;

/** The messages holding the earlier parts of the utterance that this message continues. */
function precedingVoiceMessageIds(
  message: Pick<VoiceMessage, "context">,
): ReadonlyArray<MessageId> {
  return extractLiveVoiceContext(message.context)?.precedingMessageIds ?? [];
}

const isSameUtterancePart = (
  utteranceId: string | undefined,
  candidate: OrchestrationV2ConversationMessage,
): boolean => {
  if (utteranceId === undefined || candidate.role !== "user") return false;
  const voice = extractLiveVoiceContext(candidate.context);
  return voice !== null && voice.utteranceId === utteranceId;
};

const loadValidPrecedingVoiceMessages = Effect.fn(
  "VoiceTurnDelivery.loadValidPrecedingVoiceMessages",
)(function* (
  projectionStore: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  threadId: ThreadId,
  messages: ReadonlyArray<Pick<VoiceTranscriptTarget, "context">>,
) {
  const utteranceIdsByPartId = new Map<MessageId, Set<string>>();
  for (const message of messages) {
    const utteranceId = extractLiveVoiceContext(message.context)?.utteranceId;
    if (utteranceId === undefined) continue;
    for (const partId of precedingVoiceMessageIds(message)) {
      const ids = utteranceIdsByPartId.get(partId) ?? new Set<string>();
      ids.add(utteranceId);
      utteranceIdsByPartId.set(partId, ids);
    }
  }
  if (utteranceIdsByPartId.size === 0) return [];
  const { messages: parts } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageIds: [...utteranceIdsByPartId.keys()],
  });
  return parts.filter((part) => {
    const expected = utteranceIdsByPartId.get(part.id);
    if (expected === undefined) return false;
    for (const utteranceId of expected) {
      if (isSameUtterancePart(utteranceId, part)) return true;
    }
    return false;
  });
});

const filterActiveTranscriptTargets = Effect.fn("VoiceTurnDelivery.filterActiveTranscriptTargets")(
  function* <T extends Pick<VoiceTranscriptTarget, "id" | "runId">>(
    projectionStore: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
    threadId: ThreadId,
    targets: ReadonlyArray<T>,
  ) {
    const runIds = [
      ...new Set(targets.flatMap((target) => (target.runId != null ? [target.runId] : []))),
    ];
    if (runIds.length === 0) return targets;
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
    const cancelledRunIds = new Set(runs.filter(cancelledBeforeStart).map((run) => run.id));
    if (cancelledRunIds.size === 0) return targets;
    return targets.filter((target) => target.runId == null || !cancelledRunIds.has(target.runId));
  },
);

const needsVoiceTranscripts = (message: Pick<VoiceMessage, "attachments" | "context">): boolean =>
  chatVoiceAttachments(message).length > 0 || precedingVoiceMessageIds(message).length > 0;

const hasMissingVoiceTranscripts = (
  message: Pick<VoiceMessage, "attachments" | "context" | "voiceTranscripts">,
): boolean =>
  chatVoiceAttachments(message).some(({ id }) => message.voiceTranscripts?.[id] === undefined);

const voiceClips = (
  message: OrchestrationV2ConversationMessage | undefined,
  expired: ExpiredVoiceAttempts | undefined,
) =>
  message === undefined
    ? [{ clip: voiceClip(undefined), from: 0 }]
    : chatVoiceAttachments(message).map(({ id }) => ({
        clip: voiceClip(message.voiceTranscripts?.[id]),
        from: (expired?.get(recordingKey(message.id, id)) ?? -1) + 1,
      }));

function voiceTranscriptError(message: OrchestrationV2ConversationMessage): string | null {
  for (const attachment of chatVoiceAttachments(message)) {
    const entry = message.voiceTranscripts?.[attachment.id];
    if (entry === undefined) return "Voice transcription is unavailable for this message.";
    if (entry.status === "failed") return entry.error?.trim() || "Voice transcription failed.";
    if (entry.status === "pending") return VOICE_TRANSCRIPTION_TIMEOUT_ERROR;
  }
  return null;
}

export function withoutChatVoiceAttachments(
  message: ChatVoiceMessage,
): ReadonlyArray<ChatAttachment> {
  const voiceIds = new Set(chatVoiceAttachments(message).map(({ id }) => id));
  return message.attachments.filter(({ id }) => !voiceIds.has(id));
}

/** A run that ended without an answer, so its messages may still have to be sent. */
export const UNANSWERED_RUN_STATUSES = ["failed", "interrupted", "cancelled"] as const;

/**
 * The messages whose words a continuation of this run needs: its own, those it sends again, and
 * the earlier parts of their utterances. Empty when no recording is among them.
 */
export const loadContinuationVoiceMessages = Effect.fn(
  "VoiceTurnDelivery.loadContinuationVoiceMessages",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** The run whose message the continuation sends as its own. */
  readonly source: OrchestrationV2Run | undefined;
  /** The message whose transcript has just come in, if that is what may continue the run. */
  readonly transcribed?: MessageId | undefined;
  readonly projectionStore: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">;
}) {
  const { threadId, projectionStore, source } = input;
  const { runs: unanswered } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
    runStatuses: UNANSWERED_RUN_STATUSES,
  });
  const { messages: candidates } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: unanswered.map((run) => run.id),
    messageRoles: ["user"],
  });
  const voiceMessages = candidates.filter(needsVoiceTranscripts);
  if (voiceMessages.length === 0) return [];
  const withEarlierParts = Effect.fnUntraced(function* (
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) {
    const parts = yield* loadValidPrecedingVoiceMessages(projectionStore, threadId, messages);
    if (parts.length === 0) return messages;
    return Array.from(
      new Map([...parts, ...messages].map((message) => [message.id, message])).values(),
    );
  });

  if (
    candidates.some(
      (message) => message.id === source?.userMessageId && isSlashCommandMessage(message),
    )
  ) {
    const own = yield* withEarlierParts(
      voiceMessages.filter(({ id }) => id === source?.userMessageId),
    );
    // Not every provider sends history with a command, and only its start can tell. A start checks
    // the command's own recordings first, so a run that failed over another one does send them.
    if (input.transcribed === undefined || own.some(({ id }) => id === input.transcribed)) {
      return own;
    }
  }

  const records = yield* projectionStore.getThreadRecords(threadId, [
    "runs",
    "attempts",
    "providerTurns",
    "contextHandoffs",
  ]);
  const voiceRunIds = new Set(voiceMessages.map((message) => message.runId));
  const from = Math.min(
    ...records.runs.filter((run) => voiceRunIds.has(run.id)).map((run) => run.ordinal),
  );
  const runs = records.runs.filter((run) => run.ordinal >= from);
  const { messages: prompts } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageIds: runs.map((run) => run.userMessageId),
  });
  const commandIds = new Set(prompts.filter(isSlashCommandMessage).map((message) => message.id));
  const earlierRuns = {
    threadId,
    run: {
      ordinal: Number.POSITIVE_INFINITY,
      providerThreadId:
        records.runs.find((run) => run.id === input.runId)?.providerThreadId ?? null,
    },
    runs,
    attempts: records.attempts,
    providerTurns: records.providerTurns,
    isSlashCommand: (messageId: MessageId) => commandIds.has(messageId),
  };
  const missed = findMissedRuns(earlierRuns);
  const handedOver = findHandedOverRuns({
    ...earlierRuns,
    handoffs: records.contextHandoffs.filter(
      (handoff) =>
        handoff.status === "ready" &&
        handoff.delivery?.status !== "injected" &&
        handoff.delivery?.status !== "inline",
    ),
  });
  return yield* withEarlierParts(
    voiceMessages.filter(
      ({ runId }) =>
        runId !== null && (runId === source?.id || missed.has(runId) || handedOver.has(runId)),
    ),
  );
});

export const areVoiceMessagesTranscribed = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): boolean =>
  startVerdict(messages.flatMap((message) => voiceClips(message, undefined))) === "ready";

const resolveTargetModelSupportsNativeAudio = Effect.fn(
  "VoiceTurnDelivery.resolveTargetModelSupportsNativeAudio",
)(function* (input: {
  readonly modelSelections: ReadonlyArray<ModelSelection>;
  readonly providerRegistry: Option.Option<
    Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">
  >;
}): Effect.fn.Return<boolean> {
  if (Option.isNone(input.providerRegistry)) return true;
  const providers = yield* input.providerRegistry.value.getProviders;
  return (
    input.modelSelections.length > 0 &&
    input.modelSelections.every((selection) => modelSupportsNativeAudioInput(providers, selection))
  );
});

const readUtteranceMessages = Effect.fn("VoiceTurnDelivery.readUtteranceMessages")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  precedingMessageIds: ReadonlyArray<MessageId>,
) {
  const { messages } = yield* input.projectionStore.getThreadRecords(input.threadId, ["messages"], {
    messageIds: [...precedingMessageIds, messageId],
  });
  const own = messages.find((message) => message.id === messageId);
  if (own === undefined) return null;
  const utteranceId = extractLiveVoiceContext(own.context)?.utteranceId;
  const precedingMessages = precedingMessageIds.map((id) =>
    messages.find((message) => message.id === id && isSameUtterancePart(utteranceId, message)),
  );
  return { own, precedingMessages };
});

const inspectVoiceTranscripts = Effect.fn("VoiceTurnDelivery.inspectVoiceTranscripts")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  precedingMessageIds: ReadonlyArray<MessageId>,
) {
  if (input.isActive !== undefined && !(yield* input.isActive)) {
    return { _tag: "cancelled" as const };
  }
  const utterance = yield* readUtteranceMessages(input, messageId, precedingMessageIds);
  if (utterance === null) {
    if (input.isActive !== undefined && !(yield* input.isActive)) {
      return { _tag: "cancelled" as const };
    }
    return { _tag: "failed" as const, error: "Voice message is no longer available." };
  }
  const { own, precedingMessages } = utterance;
  const runIds = precedingMessages.flatMap((message) =>
    message == null || message.runId === null ? [] : [message.runId],
  );
  const { runs } =
    runIds.length === 0
      ? { runs: [] }
      : yield* input.projectionStore.getThreadRecords(input.threadId, ["runs"], { runIds });
  if (input.isActive !== undefined && !(yield* input.isActive)) {
    return { _tag: "cancelled" as const };
  }
  if (runs.some(cancelledBeforeStart)) {
    return {
      _tag: "failed" as const,
      error: "An earlier part of this voice message was stopped before it was sent.",
    };
  }
  // A part still in transcription resumes a failed turn once it completes, so all must settle first.
  const parts = [...precedingMessages, own];
  const verdict = startVerdict(parts.flatMap((message) => voiceClips(message, input.expired)));
  if (verdict === "waits") {
    return {
      _tag: "waiting" as const,
      attempts: parts.flatMap((message) =>
        message === undefined
          ? []
          : chatVoiceAttachments(message).flatMap(({ id }): VoiceAttempt[] => {
              const entry = message.voiceTranscripts?.[id];
              return entry?.status === "pending"
                ? [{ messageId: message.id, attachmentId: id, updatedAt: entry.updatedAt }]
                : [];
            }),
      ),
    };
  }
  for (const preceding of precedingMessages) {
    const error =
      preceding === undefined ? "It is no longer available." : voiceTranscriptError(preceding);
    if (error !== null) {
      return {
        _tag: "failed" as const,
        error: `An earlier part of this voice message could not be transcribed: ${error}`,
      };
    }
  }
  const error = voiceTranscriptError(own);
  if (error !== null) return { _tag: "failed" as const, error };
  const failedRunIds = new Set(runs.filter((run) => run.status === "failed").map((run) => run.id));
  return {
    _tag: "completed" as const,
    voiceTranscripts: own.voiceTranscripts,
    unsentParts: precedingMessages.flatMap((message) =>
      message === undefined || message.runId === null || !failedRunIds.has(message.runId)
        ? []
        : [message],
    ),
  };
});

/** Stores what `update` makes of a message's transcripts for a turn that is still active. */
const updateStoredTranscripts = Effect.fn("VoiceTurnDelivery.updateStoredTranscripts")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  reason: "timeout" | "resume" | "init",
  update: (
    message: OrchestrationV2ConversationMessage,
    now: number,
  ) => VoiceMessageTranscripts | null,
) {
  const readMessage = input.projectionStore
    .getMessagesById(input.threadId, [messageId])
    .pipe(Effect.map((messages) => messages.get(messageId)));
  const store = Effect.gen(function* () {
    if (input.isActive !== undefined && !(yield* input.isActive)) return;
    const snapshot = yield* readMessage;
    if (snapshot === undefined) return;
    const now = yield* DateTime.now;
    const voiceTranscripts = update(snapshot, DateTime.toEpochMillis(now));
    if (voiceTranscripts === null) return;
    const committed = yield* input.eventSink.write({
      onlyIf: Effect.gen(function* () {
        if (input.isActive !== undefined && !(yield* input.isActive)) return false;
        const current = yield* readMessage;
        return (
          current !== undefined &&
          DateTime.toEpochMillis(current.updatedAt) ===
            DateTime.toEpochMillis(snapshot.updatedAt) &&
          current.text === snapshot.text &&
          Object.keys(current.voiceTranscripts ?? {}).length ===
            Object.keys(snapshot.voiceTranscripts ?? {}).length &&
          Object.entries(snapshot.voiceTranscripts ?? {}).every(([id, entry]) => {
            const live = current.voiceTranscripts?.[id];
            return live?.status === entry.status && live.updatedAt === entry.updatedAt;
          })
        );
      }).pipe(Effect.orElseSucceed(() => false)),
      events: [
        {
          id: EventId.make(
            `voice-transcript-${reason}:${messageId}:${DateTime.toEpochMillis(now)}`,
          ),
          type: "message.updated",
          threadId: input.threadId,
          ...(snapshot.runId === null ? {} : { runId: snapshot.runId }),
          ...(snapshot.nodeId === null ? {} : { nodeId: snapshot.nodeId }),
          occurredAt: now,
          payload: { ...snapshot, voiceTranscripts },
        },
      ],
    });
    if (committed.length === 0) {
      if (input.isActive !== undefined && !(yield* input.isActive)) return;
      return yield* Effect.fail("The message kept changing.");
    }
  });
  yield* store.pipe(
    Effect.retry(VOICE_STORE_RETRY),
    Effect.catch((cause) =>
      Effect.logWarning("Failed to update stored voice transcripts", {
        threadId: input.threadId,
        messageId,
        reason,
        cause,
      }),
    ),
  );
});

const ensureStoredVoiceTranscripts = (input: VoiceTranscriptWait, messageId: MessageId) =>
  updateStoredTranscripts(input, messageId, "init", (snapshot, now) =>
    ensureVoiceTranscripts({
      message: snapshot,
      now,
    }),
  );

const ensureVoiceMessageTranscripts = Effect.fn("VoiceTurnDelivery.ensureVoiceMessageTranscripts")(
  function* (input: VoiceTranscriptWait, messages: ReadonlyArray<VoiceTranscriptTarget>) {
    const preceding = yield* loadValidPrecedingVoiceMessages(
      input.projectionStore,
      input.threadId,
      messages,
    );
    const candidates = Array.from(
      new Map([...preceding, ...messages].map((message) => [message.id, message])).values(),
    ).filter(hasMissingVoiceTranscripts);
    if (candidates.length === 0) return;
    const active = yield* filterActiveTranscriptTargets(
      input.projectionStore,
      input.threadId,
      candidates,
    );
    if (active.length === 0) return;
    yield* Effect.forEach(active, (target) => ensureStoredVoiceTranscripts(input, target.id), {
      discard: true,
    });
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to initialize missing voice transcripts", {
          threadId: input.threadId,
          cause,
        }),
      ),
    ),
);

/** Fails only the attempts that the wait gave up, so a retry in the meantime goes on. */
const failTimedOutVoiceTranscripts = (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  attempts: ReadonlyArray<VoiceAttempt>,
) =>
  updateStoredTranscripts(input, messageId, "timeout", ({ voiceTranscripts: stored }, now) => {
    const failed = attempts.reduce(
      (transcripts, { attachmentId, updatedAt }) =>
        applyVoiceTranscriptOutcome({
          voiceTranscripts: transcripts,
          attachmentId,
          attempt: updatedAt,
          outcome: { status: "failed", error: VOICE_TRANSCRIPTION_TIMEOUT_ERROR },
          now,
        }) ?? transcripts,
      stored,
    );
    return failed === undefined || failed === stored ? null : failed;
  });

const settleVoiceTranscripts = (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  message: Pick<VoiceMessage, "context">,
) =>
  inspectVoiceTranscripts(input, messageId, precedingVoiceMessageIds(message)).pipe(
    Effect.orElseSucceed(() => ({
      _tag: "failed" as const,
      error: "Voice message is no longer available.",
    })),
  );

/** Settles once this message and every earlier part of its utterance are transcribed. */
const awaitVoiceTranscripts = Effect.fn("VoiceTurnDelivery.awaitVoiceTranscripts")(function* (
  wait: VoiceTranscriptWait,
  messageId: MessageId,
  message: VoiceMessage,
): Effect.fn.Return<VoiceTranscriptSettlement> {
  const expired: ExpiredVoiceAttempts = wait.expired ?? new Map();
  const input = { ...wait, expired };
  const precedingMessageIds = precedingVoiceMessageIds(message);
  const recordingCount = chatVoiceAttachments(message).length + precedingMessageIds.length;
  const timeout = Duration.millis(
    Math.max(
      MIN_VOICE_TRANSCRIPTION_WAIT_MS,
      recordingCount * PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS,
    ),
  );
  const inspect = settleVoiceTranscripts(input, messageId, message);
  const messageIds = new Set([...precedingMessageIds, messageId]);

  // Looks at the stored state first, so a stream that keeps breaking still gets there.
  const changes = input.eventSink.latestSequence({ threadId: input.threadId }).pipe(
    Effect.orElseSucceed(() => 0),
    Effect.map((afterSequence) =>
      Stream.concat(
        Stream.succeed(undefined),
        input.eventSink
          .stream({ threadId: input.threadId, afterSequence })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" ||
                event.type === "provider-turn.updated" ||
                (event.type === "message.updated" && messageIds.has(event.payload.id)),
            ),
          ),
      ),
    ),
    Stream.unwrap,
  );

  while (true) {
    const current = yield* inspect;
    if (current._tag !== "waiting") return current;

    const settled = yield* changes.pipe(
      Stream.mapEffect(() => inspect),
      Stream.filter((result) => result._tag !== "waiting"),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.tapError(() => Effect.sleep("1 second")),
      Effect.eventually,
      Effect.timeoutOption(timeout),
    );
    if (Option.isSome(settled)) return settled.value;
    if (input.isActive !== undefined && !(yield* input.isActive)) {
      return { _tag: "cancelled" as const };
    }
    for (const { messageId: id, attachmentId, updatedAt } of current.attempts) {
      expired.set(recordingKey(id, attachmentId), voiceClip({ status: "pending", updatedAt }).at);
    }
    yield* Effect.forEach(
      messageIds,
      (id) =>
        failTimedOutVoiceTranscripts(
          input,
          id,
          current.attempts.filter((attempt) => attempt.messageId === id),
        ),
      { discard: true },
    );
  }
});

const transcribeVoiceMessage = Effect.fn("VoiceTurnDelivery.transcribeVoiceMessage")(function* <
  Message extends VoiceMessage,
>(input: VoiceTranscriptWait, messageId: MessageId, message: Message) {
  if (!needsVoiceTranscripts(message)) return { _tag: "ready" as const, message };
  yield* ensureVoiceMessageTranscripts(input, [{ ...message, id: messageId }]);
  const settled = yield* awaitVoiceTranscripts(input, messageId, message);
  if (settled._tag !== "completed") return settled;
  const voiceTranscripts = settled.voiceTranscripts ?? {};
  const { text, attachments, context } = rewriteVoiceMessageForNonAudioModel({
    ...message,
    messageId,
    voiceTranscripts,
    selectionMarks: "numbered",
  });
  // History may lack these words or already hold them as a failed clip, which it never sends again.
  const unsentTexts = settled.unsentParts.map(
    (part) =>
      rewriteVoiceMessageForNonAudioModel({
        ...part,
        messageId: part.id,
        voiceTranscripts: part.voiceTranscripts ?? {},
      }).text,
  );
  return {
    _tag: "ready" as const,
    message: {
      ...message,
      text: [...unsentTexts, text].join("\n\n"),
      attachments: [...attachments],
      context,
      voiceTranscripts,
    },
  };
});

const VERDICTS = {
  completed: "ready",
  failed: "fails",
  waiting: "waits",
  cancelled: "cancelled",
} as const;

const earlierVoiceError = (error: string): string =>
  error.startsWith("An earlier ")
    ? error
    : `An earlier unanswered voice message could not be transcribed: ${error}`;

/**
 * Ensures earlier unanswered voice items carried by a retry or provider switch have completed
 * transcripts before non-audio delivery strips their audio attachments, and updates pre-built
 * handoff entries with the settled transcripts.
 */
export const prepareEarlierVoiceItemsForDelivery = Effect.fn(
  "VoiceTurnDelivery.prepareEarlierVoiceItemsForDelivery",
)(function* (
  input: VoiceTranscriptWait & {
    readonly retryUserItems: ReadonlyArray<
      Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
    >;
    readonly handedOffUserItems: ReadonlyArray<
      Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
    >;
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly attachmentsDir: string;
  },
): Effect.fn.Return<EarlierVoiceItemsResolution> {
  const seenItemIds = new Set<OrchestrationV2TurnItem["id"]>();
  const voiceItems: Array<Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>> = [];
  for (const item of [...input.retryUserItems, ...input.handedOffUserItems]) {
    if (seenItemIds.has(item.id) || !needsVoiceTranscripts(item)) continue;
    seenItemIds.add(item.id);
    voiceItems.push(item);
  }
  if (voiceItems.length === 0) {
    return { _tag: "ready", handoffs: input.handoffs };
  }
  const refreshedTextByItemId = new Map<OrchestrationV2TurnItem["id"], string>();
  for (const item of voiceItems) {
    yield* ensureVoiceMessageTranscripts(input, [{ ...item, id: item.messageId }]);
    const settled = yield* awaitVoiceTranscripts(input, item.messageId, item);
    if (settled._tag === "cancelled") {
      return { _tag: "cancelled" };
    }
    if (settled._tag === "failed") {
      return {
        _tag: "failed",
        error: earlierVoiceError(settled.error),
      };
    }
    const rendered = historicalMessage(
      limitCommandOutput(
        withContextSources(
          {
            ...item,
            ...(settled.voiceTranscripts === undefined
              ? {}
              : { voiceTranscripts: settled.voiceTranscripts }),
          },
          input.attachmentsDir,
        ),
      ),
    );
    if (rendered !== null) {
      refreshedTextByItemId.set(item.id, rendered.text);
    }
  }
  const handoffs = input.handoffs.map((handoff) => {
    if (handoff.history === undefined) return handoff;
    let changed = false;
    const messages = handoff.history.messages.map((entry) => {
      if (entry.kind !== "user_message") return entry;
      const refreshedText = refreshedTextByItemId.get(entry.itemId);
      if (refreshedText === undefined || refreshedText === entry.text) return entry;
      changed = true;
      return { ...entry, text: refreshedText };
    });
    return changed ? { ...handoff, history: { ...handoff.history, messages } } : handoff;
  });
  return { _tag: "ready", handoffs };
});

const nativeAudioMessage = Effect.fn("VoiceTurnDelivery.nativeAudioMessage")(function* (input: {
  readonly message: OrchestrationV2ConversationMessage;
  readonly selectionCutter?: Option.Option<VoiceSelectionCutter["Service"]>;
}): Effect.fn.Return<VoiceTurnMessageResolution> {
  const cut =
    input.selectionCutter === undefined || Option.isNone(input.selectionCutter)
      ? Option.none()
      : yield* input.selectionCutter.value.cut(input.message);
  return {
    _tag: "ready",
    nativeAudio: true,
    ...Option.getOrElse(cut, () => ({ message: input.message })),
  };
});

/**
 * Ensures voice attachments on a message targeting a non-audio model are transcribed first,
 * then rewrites the delivery copy to plain text without voice attachments.
 */
export const prepareVoiceMessageForDelivery = Effect.fn(
  "VoiceTurnDelivery.prepareVoiceMessageForDelivery",
)(function* (
  input: VoiceTranscriptWait & {
    readonly message: OrchestrationV2ConversationMessage;
    readonly modelSelections: ReadonlyArray<ModelSelection>;
    readonly providerRegistry: Option.Option<
      Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">
    >;
    readonly selectionCutter?: Option.Option<VoiceSelectionCutter["Service"]>;
  },
): Effect.fn.Return<VoiceTurnMessageResolution> {
  const nativeAudio = yield* resolveTargetModelSupportsNativeAudio(input);
  if (nativeAudio) {
    if (input.isActive !== undefined && !(yield* input.isActive)) {
      return { _tag: "cancelled" };
    }
    return yield* nativeAudioMessage(input);
  }
  const resolved = yield* transcribeVoiceMessage(input, input.message.id, input.message);
  if (resolved._tag === "ready" && input.isActive !== undefined && !(yield* input.isActive)) {
    return { _tag: "cancelled" };
  }
  return resolved._tag === "ready" ? { ...resolved, nativeAudio } : resolved;
});

/**
 * Prepares the message of a start that also sends the messages of these earlier runs again. A
 * start holds the workspace, so recordings still in transcription are waited for outside it.
 */
export const prepareVoiceMessageForStart = Effect.fn(
  "VoiceTurnDelivery.prepareVoiceMessageForStart",
)(function* (
  input: Parameters<typeof prepareVoiceMessageForDelivery>[0] & {
    readonly earlierRunIds: ReadonlyArray<RunId>;
    /** When the user resumed the run, which asks for a new attempt at each unfinished recording. */
    readonly resumedAt: DateTime.Utc | undefined;
  },
) {
  if (yield* resolveTargetModelSupportsNativeAudio(input)) {
    if (input.isActive !== undefined && !(yield* input.isActive)) {
      const cancelled: VoiceStartResolution = { _tag: "cancelled" };
      return cancelled;
    }
    const ready: VoiceStartResolution = yield* nativeAudioMessage(input);
    return ready;
  }
  const earlier =
    input.earlierRunIds.length === 0
      ? []
      : (yield* input.projectionStore.getThreadRecords(input.threadId, ["messages"], {
          messageRunIds: input.earlierRunIds,
          messageRoles: ["user"],
        })).messages;
  const messages = [
    input.message,
    ...earlier.filter((message) => message.id !== input.message.id),
  ].filter(needsVoiceTranscripts);
  const { resumedAt } = input;
  if (resumedAt !== undefined) {
    const preceding = yield* loadValidPrecedingVoiceMessages(
      input.projectionStore,
      input.threadId,
      messages,
    );
    const targets = yield* filterActiveTranscriptTargets(
      input.projectionStore,
      input.threadId,
      Array.from(
        new Map([...preceding, ...messages].map((message) => [message.id, message])).values(),
      ),
    );
    yield* Effect.forEach(
      targets,
      (target) =>
        updateStoredTranscripts(input, target.id, "resume", (snapshot, now) =>
          resumeVoiceTranscripts({
            message: snapshot,
            resumedAt: DateTime.toEpochMillis(resumedAt),
            now,
          }),
        ),
      { discard: true },
    );
  } else {
    yield* ensureVoiceMessageTranscripts(input, messages);
  }
  const settlements = yield* Effect.forEach(messages, (message) =>
    settleVoiceTranscripts(input, message.id, message).pipe(
      Effect.map((settlement) => ({ message, settlement })),
    ),
  );
  const verdict = joinVerdicts(settlements.map(({ settlement }) => VERDICTS[settlement._tag]));
  if (verdict === "cancelled") {
    const cancelled: VoiceStartResolution = { _tag: "cancelled" };
    return cancelled;
  }
  if (verdict === "waits") {
    const waiting: VoiceStartResolution = {
      _tag: "waiting",
      wait: Effect.forEach(
        messages,
        (message) => awaitVoiceTranscripts(input, message.id, message),
        { discard: true },
      ),
    };
    return waiting;
  }
  for (const { message, settlement } of settlements) {
    if (settlement._tag !== "failed") continue;
    const failed: VoiceStartResolution = {
      _tag: "failed",
      error:
        message.id === input.message.id ? settlement.error : earlierVoiceError(settlement.error),
    };
    return failed;
  }
  const own: VoiceStartResolution = yield* prepareVoiceMessageForDelivery(input);
  return own;
});
