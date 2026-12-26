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
import {
  hasChatVoiceAttachments,
  hasPendingVoiceTranscripts,
  isChatVoiceAttachment,
  modelSupportsNativeAudioInput,
  rewriteVoiceMessageForNonAudioModel,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isSlashCommandMessage } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import { withContextSources } from "../../orchestration-v2/ContextHandoffService.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";

const MIN_VOICE_TRANSCRIPTION_WAIT_MS = 15 * 60_000;
const PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS = 7 * 60_000;
const VOICE_TRANSCRIPTION_TIMEOUT_ERROR = "Voice transcription timed out.";

type VoiceTurnMessageResolution =
  | {
      readonly _tag: "ready";
      readonly message: OrchestrationV2ConversationMessage;
      readonly nativeAudio: boolean;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

type EarlierVoiceItemsResolution =
  | {
      readonly _tag: "ready";
      readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
      readonly retryUpdated: boolean;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

interface VoiceMessage {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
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
}

/** The messages holding the earlier parts of the utterance that this message continues. */
export function precedingVoiceMessageIds(
  message: Pick<VoiceMessage, "context">,
): ReadonlyArray<MessageId> {
  return extractLiveVoiceContext(message.context)?.precedingMessageIds ?? [];
}

const needsVoiceTranscripts = (message: Pick<VoiceMessage, "attachments" | "context">): boolean =>
  hasChatVoiceAttachments(message.attachments) || precedingVoiceMessageIds(message).length > 0;

function voiceTranscriptError(message: OrchestrationV2ConversationMessage): string | null {
  for (const attachment of message.attachments) {
    if (!isChatVoiceAttachment(attachment)) continue;
    const entry = message.voiceTranscripts?.[attachment.id];
    if (entry === undefined) return "Voice transcription is unavailable for this message.";
    if (entry.status === "failed") return entry.error?.trim() || "Voice transcription failed.";
  }
  return null;
}

export function stripChatVoiceAttachments(
  attachments: ReadonlyArray<ChatAttachment>,
): ReadonlyArray<ChatAttachment> {
  return attachments.filter((attachment) => !isChatVoiceAttachment(attachment));
}

const isUnansweredEarlierRun = (source: OrchestrationV2Run): boolean =>
  source.status === "failed" ||
  source.status === "interrupted" ||
  (source.status === "cancelled" && !cancelledBeforeStart(source));

export const loadRecentUnansweredRuns = Effect.fn("VoiceTurnDelivery.loadRecentUnansweredRuns")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly beforeOrdinal: number;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly projectionStore: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThreadRecords"
    >;
  }) {
    const earlier = input.runs
      .filter((source) => source.ordinal < input.beforeOrdinal)
      .toSorted((left, right) => right.ordinal - left.ordinal);
    const result: Array<OrchestrationV2Run> = [];
    let expectedOrdinal = input.beforeOrdinal - 1;
    let index = 0;
    while (index < earlier.length) {
      const current = earlier[index]!;
      if (current.ordinal < expectedOrdinal) {
        break;
      }
      if (current.status === "completed") {
        const batch: Array<OrchestrationV2Run> = [];
        while (
          index < earlier.length &&
          earlier[index]!.status === "completed" &&
          earlier[index]!.ordinal === expectedOrdinal &&
          batch.length < 8
        ) {
          batch.push(earlier[index]!);
          expectedOrdinal -= 1;
          index += 1;
        }
        if (
          index >= earlier.length ||
          earlier[index]!.ordinal < expectedOrdinal ||
          !earlier.slice(index).some(isUnansweredEarlierRun)
        ) {
          break;
        }
        const { messages } = yield* input.projectionStore.getThreadRecords(
          input.threadId,
          ["messages"],
          { messageIds: batch.map((source) => source.userMessageId) },
        );
        const messagesById = new Map(messages.map((message) => [message.id, message]));
        if (
          batch.some((source) => {
            const message = messagesById.get(source.userMessageId);
            return message === undefined || !isSlashCommandMessage(message);
          })
        ) {
          break;
        }
        continue;
      }
      if (isUnansweredEarlierRun(current)) {
        result.push(current);
      }
      expectedOrdinal = current.ordinal - 1;
      index += 1;
    }
    return result.reverse();
  },
);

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
    messages.find((message) => {
      if (message.id !== id || message.role !== "user") return false;
      const voice = extractLiveVoiceContext(message.context);
      return voice !== null && voice.utteranceId === utteranceId;
    }),
  );
  return { messages, own, precedingMessages };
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
    return { _tag: "failed" as const, error: "Voice message is no longer available." };
  }
  const { messages, own, precedingMessages } = utterance;
  const runIds = precedingMessages.flatMap((message) =>
    message == null || message.runId === null ? [] : [message.runId],
  );
  const { runs } =
    runIds.length === 0
      ? { runs: [] }
      : yield* input.projectionStore.getThreadRecords(input.threadId, ["runs"], { runIds });
  if (runs.some(cancelledBeforeStart)) {
    return {
      _tag: "failed" as const,
      error: "An earlier part of this voice message was stopped before it was sent.",
    };
  }
  // A part still in transcription resumes a failed turn once it completes, so all must settle first.
  if (messages.some((message) => hasPendingVoiceTranscripts(message.voiceTranscripts))) return null;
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

const failTimedOutVoiceTranscripts = Effect.fn("VoiceTurnDelivery.failTimedOutVoiceTranscripts")(
  function* (
    input: VoiceTranscriptWait,
    messageId: MessageId,
    precedingMessageIds: ReadonlyArray<MessageId>,
  ) {
    const utterance = yield* readUtteranceMessages(input, messageId, precedingMessageIds).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (utterance === null) return;
    for (const initial of [utterance.own, ...utterance.precedingMessages]) {
      let message: OrchestrationV2ConversationMessage | undefined = initial;
      for (let attempt = 0; attempt < 2 && message !== undefined; attempt += 1) {
        const voiceTranscripts = message.voiceTranscripts;
        if (
          message.role !== "user" ||
          voiceTranscripts === undefined ||
          !hasPendingVoiceTranscripts(voiceTranscripts)
        ) {
          break;
        }
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const nextTranscripts = Object.fromEntries(
          Object.entries(voiceTranscripts).map(([id, entry]) => [
            id,
            entry.status === "pending"
              ? {
                  status: "failed" as const,
                  error: VOICE_TRANSCRIPTION_TIMEOUT_ERROR,
                  updatedAt: nowIso,
                }
              : entry,
          ]),
        );
        const snapshot = message;
        const committed = yield* input.eventSink
          .write({
            onlyIf: input.projectionStore.getMessagesById(input.threadId, [snapshot.id]).pipe(
              Effect.map((latest) => {
                const current = latest.get(snapshot.id);
                return (
                  current !== undefined &&
                  DateTime.toEpochMillis(current.updatedAt) ===
                    DateTime.toEpochMillis(snapshot.updatedAt) &&
                  current.text === snapshot.text &&
                  Object.entries(voiceTranscripts).every(([id, entry]) => {
                    const live = current.voiceTranscripts?.[id];
                    return live?.status === entry.status && live.updatedAt === entry.updatedAt;
                  })
                );
              }),
              Effect.orElseSucceed(() => false),
            ),
            events: [
              {
                id: EventId.make(
                  `voice-transcript-timeout:${snapshot.id}:${DateTime.toEpochMillis(now)}:${attempt}`,
                ),
                type: "message.updated",
                threadId: input.threadId,
                ...(snapshot.runId === null ? {} : { runId: snapshot.runId }),
                ...(snapshot.nodeId === null ? {} : { nodeId: snapshot.nodeId }),
                occurredAt: now,
                payload: { ...snapshot, voiceTranscripts: nextTranscripts },
              },
            ],
          })
          .pipe(Effect.orElseSucceed(() => []));
        if (committed.length > 0) break;
        message = (yield* input.projectionStore
          .getMessagesById(input.threadId, [snapshot.id])
          .pipe(
            Effect.orElseSucceed(() => new Map<MessageId, OrchestrationV2ConversationMessage>()),
          )).get(snapshot.id);
      }
    }
  },
);

/** Settles once this message and every earlier part of its utterance are transcribed. */
const awaitVoiceTranscripts = Effect.fn("VoiceTurnDelivery.awaitVoiceTranscripts")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  message: VoiceMessage,
): Effect.fn.Return<VoiceTranscriptSettlement> {
  const precedingMessageIds = precedingVoiceMessageIds(message);
  const recordingCount =
    message.attachments.filter(isChatVoiceAttachment).length + precedingMessageIds.length;
  const timeout = Duration.millis(
    Math.max(
      MIN_VOICE_TRANSCRIPTION_WAIT_MS,
      recordingCount * PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS,
    ),
  );
  const inspect = inspectVoiceTranscripts(input, messageId, precedingMessageIds).pipe(
    Effect.orElseSucceed(() => ({
      _tag: "failed" as const,
      error: "Voice message is no longer available.",
    })),
  );
  const messageIds = new Set([...precedingMessageIds, messageId]);

  const afterSequence = yield* input.eventSink
    .latestSequence({ threadId: input.threadId })
    .pipe(Effect.orElseSucceed(() => 0));
  const current = yield* inspect;
  if (current !== null) return current;

  const settled = yield* input.eventSink.stream({ threadId: input.threadId, afterSequence }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" ||
        event.type === "provider-turn.updated" ||
        (event.type === "message.updated" && messageIds.has(event.payload.id)),
    ),
    Stream.mapEffect(() => inspect),
    Stream.filter((result) => result !== null),
    Stream.runHead,
    Effect.orElseSucceed(() => Option.none()),
    Effect.timeoutOption(timeout),
  );
  if (Option.isNone(settled)) {
    if (input.isActive !== undefined && !(yield* input.isActive)) {
      return { _tag: "cancelled" as const };
    }
    yield* failTimedOutVoiceTranscripts(input, messageId, precedingMessageIds);
    const afterTimeout = yield* inspect;
    return (
      afterTimeout ?? {
        _tag: "failed" as const,
        error: VOICE_TRANSCRIPTION_TIMEOUT_ERROR,
      }
    );
  }
  return Option.getOrElse(settled.value, () => ({
    _tag: "failed" as const,
    error: "Voice transcription was interrupted.",
  }));
});

const transcribeVoiceMessage = Effect.fn("VoiceTurnDelivery.transcribeVoiceMessage")(function* <
  Message extends VoiceMessage,
>(input: VoiceTranscriptWait, messageId: MessageId, message: Message) {
  if (!needsVoiceTranscripts(message)) return { _tag: "ready" as const, message };
  const settled = yield* awaitVoiceTranscripts(input, messageId, message);
  if (settled._tag !== "completed") return settled;
  const voiceTranscripts = settled.voiceTranscripts ?? {};
  const { text, attachments, context } = rewriteVoiceMessageForNonAudioModel({
    ...message,
    messageId,
    voiceTranscripts,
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

/**
 * Waits for pending voice transcripts before acquiring the exclusive workspace startup lease
 * so unrelated turns, terminals, and Git commands in the same checkout stay unblocked.
 */
export const waitForPendingVoiceTranscriptsBeforeLease = Effect.fn(
  "VoiceTurnDelivery.waitForPendingVoiceTranscriptsBeforeLease",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerRegistry: Option.Option<
    Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">
  >;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
}): Effect.fn.Return<void> {
  const { runs } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["runs"], { runIds: [input.runId] })
    .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
  const run = runs[0];
  if (run === undefined || run.status !== "starting") return;
  const nativeAudio = yield* resolveTargetModelSupportsNativeAudio({
    modelSelections: [run.modelSelection],
    providerRegistry: input.providerRegistry,
  });
  if (nativeAudio) return;

  const messageIds = new Set<MessageId>([run.userMessageId]);
  let rawMessageId = run.userMessageId;
  if (run.manualContinuationOfRunId !== undefined) {
    const continuation = yield* input.projectionStore
      .getThreadRecords(input.threadId, ["runs", "attempts", "providerTurns"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [], attempts: [], providerTurns: [] })));
    const source = unsentManualContinuationSource(run, continuation);
    if (source !== undefined) {
      messageIds.add(source.userMessageId);
      rawMessageId = source.userMessageId;
    }
  }
  const { messages: ownMessages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], { messageIds: [...messageIds] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  const rawMessage = ownMessages.find((message) => message.id === rawMessageId);
  let earlierMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = [];
  if (rawMessage === undefined || !isSlashCommandMessage(rawMessage)) {
    const { runs: recentRuns } = yield* input.projectionStore
      .getThreadRecords(input.threadId, ["runs"], { latestRunLimit: 8 })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    const earlierRuns = yield* loadRecentUnansweredRuns({
      threadId: input.threadId,
      beforeOrdinal: run.ordinal,
      runs: recentRuns,
      projectionStore: input.projectionStore,
    }).pipe(Effect.orElseSucceed(() => []));
    if (earlierRuns.length > 0) {
      const { messages } = yield* input.projectionStore
        .getThreadRecords(input.threadId, ["messages"], {
          messageRunIds: earlierRuns.map((source) => source.id),
          messageRoles: ["user"],
        })
        .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
      earlierMessages = messages;
    }
  }
  const seenMessageIds = new Set<MessageId>();
  const messages = [...ownMessages, ...earlierMessages].filter((message) => {
    if (seenMessageIds.has(message.id)) return false;
    seenMessageIds.add(message.id);
    return true;
  });

  const isActive = input.projectionStore.getRun(input.threadId, run.id).pipe(
    Effect.map(
      (current) =>
        current?.activeAttemptId === run.activeAttemptId && current.status === "starting",
    ),
    Effect.orElseSucceed(() => true),
  );

  const wait: VoiceTranscriptWait = {
    threadId: input.threadId,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive,
  };

  for (const message of messages) {
    if (!needsVoiceTranscripts(message)) continue;
    const outcome = yield* awaitVoiceTranscripts(wait, message.id, message);
    if (outcome._tag === "cancelled") return;
    if (outcome._tag === "failed" && message.id === run.userMessageId) return;
  }
});

/**
 * Returns an effect that waits for pending earlier voice transcripts when any remain pending
 * after the pre-lease check, so the caller can release the workspace lease before waiting.
 */
export const prepareEarlierVoiceWaitBeforeLoad = Effect.fn(
  "VoiceTurnDelivery.prepareEarlierVoiceWaitBeforeLoad",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly beforeOrdinal: number;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isActive: Effect.Effect<boolean>;
}): Effect.fn.Return<Effect.Effect<void> | undefined> {
  const earlierRuns = yield* loadRecentUnansweredRuns({
    threadId: input.threadId,
    beforeOrdinal: input.beforeOrdinal,
    runs: input.runs,
    projectionStore: input.projectionStore,
  }).pipe(Effect.orElseSucceed(() => []));
  if (earlierRuns.length === 0) return undefined;
  const { messages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], {
      messageRunIds: earlierRuns.map((source) => source.id),
      messageRoles: ["user"],
    })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  const voiceMessages = messages.filter(needsVoiceTranscripts);
  if (voiceMessages.length === 0) return undefined;
  const precedingIds = Array.from(new Set(voiceMessages.flatMap(precedingVoiceMessageIds)));
  const precedingMessages =
    precedingIds.length === 0
      ? []
      : (yield* input.projectionStore
          .getThreadRecords(input.threadId, ["messages"], { messageIds: precedingIds })
          .pipe(Effect.orElseSucceed(() => ({ messages: [] })))).messages;
  if (
    ![...voiceMessages, ...precedingMessages].some((message) =>
      hasPendingVoiceTranscripts(message.voiceTranscripts),
    )
  ) {
    return undefined;
  }
  const wait: VoiceTranscriptWait = {
    threadId: input.threadId,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive: input.isActive,
  };
  return Effect.gen(function* () {
    for (const message of voiceMessages) {
      const outcome = yield* awaitVoiceTranscripts(wait, message.id, message);
      if (outcome._tag === "cancelled") return;
    }
  });
});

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
    return { _tag: "ready", handoffs: input.handoffs, retryUpdated: false };
  }
  const retryItemIds = new Set(input.retryUserItems.map((item) => item.id));
  const refreshedTextByItemId = new Map<OrchestrationV2TurnItem["id"], string>();
  let retryUpdated = false;
  for (const item of voiceItems) {
    const settled = yield* awaitVoiceTranscripts(input, item.messageId, item);
    if (settled._tag === "cancelled") {
      return { _tag: "cancelled" };
    }
    if (settled._tag === "failed") {
      return {
        _tag: "failed",
        error: settled.error.startsWith("An earlier ")
          ? settled.error
          : `An earlier unanswered voice message could not be transcribed: ${settled.error}`,
      };
    }
    if (retryItemIds.has(item.id) && hasPendingVoiceTranscripts(item.voiceTranscripts)) {
      retryUpdated = true;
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
  return { _tag: "ready", handoffs, retryUpdated };
});

/**
 * Ensures voice attachments on a message targeting a non-audio model are transcribed first,
 * then rewrites the delivery copy to plain text without voice `.wav` attachments.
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
  },
): Effect.fn.Return<VoiceTurnMessageResolution> {
  const nativeAudio = yield* resolveTargetModelSupportsNativeAudio(input);
  if (nativeAudio) return { _tag: "ready", message: input.message, nativeAudio };
  const resolved = yield* transcribeVoiceMessage(input, input.message.id, input.message);
  return resolved._tag === "ready" ? { ...resolved, nativeAudio } : resolved;
});
