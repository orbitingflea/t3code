import type {
  ChatAttachment,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  VoiceMessageTranscripts,
} from "@t3tools/contracts";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import {
  hasChatVoiceAttachments,
  hasPendingVoiceTranscripts,
  isChatVoiceAttachment,
  modelSupportsNativeAudioInput,
  rewriteVoiceMessageForNonAudioModel,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";

// Covers queued multi-thread transcription and multi-clip messages while bounding stalled runs.
const MIN_VOICE_TRANSCRIPTION_WAIT_MS = 10 * 60_000;
const PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS = 3 * 60_000;

export type UserMessageTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" }
>;

export type VoiceTurnMessageResolution =
  | {
      readonly _tag: "ready";
      readonly message: OrchestrationV2ConversationMessage;
      readonly nativeAudio: boolean;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

export type VoiceCarriedItemResolution =
  | { readonly _tag: "ready"; readonly item: UserMessageTurnItem }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

type TranscriptSettlement =
  | { readonly _tag: "completed"; readonly voiceTranscripts: VoiceMessageTranscripts }
  | { readonly _tag: "failed"; readonly error: string };

function evaluateVoiceTranscripts(
  attachments: ReadonlyArray<ChatAttachment>,
  voiceTranscripts: VoiceMessageTranscripts | undefined,
): TranscriptSettlement | null {
  const voiceAttachments = attachments.filter(isChatVoiceAttachment);
  if (voiceAttachments.length === 0) {
    return { _tag: "completed", voiceTranscripts: voiceTranscripts ?? {} };
  }
  if (voiceTranscripts === undefined) {
    return { _tag: "failed", error: "Voice transcription is unavailable for this message." };
  }
  if (hasPendingVoiceTranscripts(voiceTranscripts)) return null;
  for (const attachment of voiceAttachments) {
    const entry = voiceTranscripts[attachment.id];
    if (entry === undefined) {
      return { _tag: "failed", error: "Voice transcription is unavailable for this message." };
    }
    if (entry.status === "failed") {
      return { _tag: "failed", error: entry.error?.trim() || "Voice transcription failed." };
    }
    if (entry.status === "pending") return null;
  }
  return { _tag: "completed", voiceTranscripts };
}

export function stripChatVoiceAttachments(
  attachments: ReadonlyArray<ChatAttachment>,
): ReadonlyArray<ChatAttachment> {
  return attachments.filter((attachment) => !isChatVoiceAttachment(attachment));
}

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

const awaitVoiceTranscripts = Effect.fn("VoiceTurnDelivery.awaitVoiceTranscripts")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId | undefined;
    readonly messageId: MessageId;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly initialVoiceTranscripts?: VoiceMessageTranscripts | undefined;
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly isActive?: Effect.Effect<boolean> | undefined;
  }): Effect.fn.Return<TranscriptSettlement | { readonly _tag: "cancelled" }> {
    const initial = evaluateVoiceTranscripts(input.attachments, input.initialVoiceTranscripts);
    if (initial?._tag === "completed") return initial;

    const voiceCount = input.attachments.filter(isChatVoiceAttachment).length;
    const timeout = Duration.millis(
      Math.max(
        MIN_VOICE_TRANSCRIPTION_WAIT_MS,
        voiceCount * PER_RECORDING_VOICE_TRANSCRIPTION_WAIT_MS,
      ),
    );

    const inspect = Effect.gen(function* () {
      if (input.isActive !== undefined && !(yield* input.isActive)) {
        return { _tag: "cancelled" as const };
      }
      const { messages } = yield* input.projectionStore
        .getThreadRecords(input.threadId, ["messages"], { messageIds: [input.messageId] })
        .pipe(
          Effect.orElseSucceed(() => ({
            messages: [] as ReadonlyArray<OrchestrationV2ConversationMessage>,
          })),
        );
      const latest = messages.find((candidate) => candidate.id === input.messageId);
      if (latest === undefined) {
        return { _tag: "failed" as const, error: "Voice message is no longer available." };
      }
      return evaluateVoiceTranscripts(latest.attachments, latest.voiceTranscripts);
    });

    const afterSequence = yield* input.eventSink
      .latestSequence({ threadId: input.threadId })
      .pipe(Effect.orElseSucceed(() => 0));
    const current = yield* inspect;
    if (current !== null) return current;

    const settled = yield* input.eventSink.stream({ threadId: input.threadId, afterSequence }).pipe(
      Stream.filter(
        ({ event }) =>
          (event.type === "message.updated" && event.payload.id === input.messageId) ||
          (input.runId !== undefined &&
            event.type === "run.updated" &&
            event.payload.id === input.runId),
      ),
      Stream.mapEffect(() => inspect),
      Stream.filter(
        (result): result is TranscriptSettlement | { readonly _tag: "cancelled" } =>
          result !== null,
      ),
      Stream.runHead,
      Effect.timeoutOption(timeout),
      Effect.orElseSucceed(() => Option.none()),
    );

    if (Option.isNone(settled) || Option.isNone(settled.value)) {
      return { _tag: "failed", error: "Voice transcription timed out." };
    }
    return settled.value.value;
  },
);

function hasSplitLiveVoiceContext(context: OrchestrationMessageContext | undefined): boolean {
  const liveVoice = extractLiveVoiceContext(context);
  return liveVoice?.utteranceId !== undefined && liveVoice.chunkRole !== undefined;
}

const awaitPrecedingPreliminaryVoiceTranscripts = Effect.fn(
  "VoiceTurnDelivery.awaitPrecedingPreliminaryVoiceTranscripts",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly messageId: MessageId;
  readonly context: OrchestrationMessageContext | undefined;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isActive?: Effect.Effect<boolean> | undefined;
}): Effect.fn.Return<
  | { readonly _tag: "ready" }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" }
> {
  const liveVoice = extractLiveVoiceContext(input.context);
  if (liveVoice?.utteranceId === undefined || liveVoice.chunkRole === undefined) {
    return { _tag: "ready" };
  }
  const utteranceId = liveVoice.utteranceId;
  const recent = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: 32,
    })
    .pipe(
      Effect.orElseSucceed(() => ({
        messages: [] as ReadonlyArray<OrchestrationV2ConversationMessage>,
      })),
    );
  let messages = recent.messages;
  let targetIndex = messages.findIndex((candidate) => candidate.id === input.messageId);
  if (targetIndex === -1 && messages.length === 32) {
    messages = (yield* input.projectionStore
      .getThreadRecords(input.threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(
        Effect.orElseSucceed(() => ({
          messages: [] as ReadonlyArray<OrchestrationV2ConversationMessage>,
        })),
      )).messages;
    targetIndex = messages.findIndex((candidate) => candidate.id === input.messageId);
  }
  const candidates =
    liveVoice.chunkRole === "final" || targetIndex === -1
      ? messages.filter((candidate) => candidate.id !== input.messageId)
      : messages.slice(0, targetIndex);
  for (const earlier of candidates) {
    if (!hasChatVoiceAttachments(earlier.attachments)) continue;
    const earlierVoice = extractLiveVoiceContext(earlier.context);
    if (earlierVoice?.chunkRole !== "preliminary" || earlierVoice.utteranceId !== utteranceId) {
      continue;
    }
    const outcome = yield* awaitVoiceTranscripts({
      threadId: input.threadId,
      runId: input.runId,
      messageId: earlier.id,
      attachments: earlier.attachments,
      initialVoiceTranscripts: earlier.voiceTranscripts,
      eventSink: input.eventSink,
      projectionStore: input.projectionStore,
      isActive: input.isActive,
    });
    if (outcome._tag === "cancelled") return outcome;
    if (outcome._tag === "failed") {
      return {
        _tag: "failed",
        error: `Earlier part of this voice message failed transcription: ${outcome.error}`,
      };
    }
  }
  return { _tag: "ready" };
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
  const { runs, turnItems } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["runs", "turnItems"], {
      runIds: [input.runId],
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
      turnItemRunIds: [input.runId],
    })
    .pipe(Effect.orElseSucceed(() => ({ runs: [], turnItems: [] })));
  const run = runs[0];
  if (run === undefined || run.status !== "starting") return;
  const nativeAudio = yield* resolveTargetModelSupportsNativeAudio({
    modelSelections: [run.modelSelection],
    providerRegistry: input.providerRegistry,
  });
  if (nativeAudio) return;

  const messageIds = new Set<MessageId>([run.userMessageId]);
  if (run.manualContinuationOfRunId !== undefined) {
    const continuation = yield* input.projectionStore
      .getThreadRecords(input.threadId, ["runs", "attempts", "providerTurns"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [], attempts: [], providerTurns: [] })));
    const source = unsentManualContinuationSource(run, continuation);
    if (source !== undefined) messageIds.add(source.userMessageId);
  }
  for (const item of turnItems) {
    if (
      item.type === "user_message" &&
      (hasChatVoiceAttachments(item.attachments) || hasSplitLiveVoiceContext(item.context))
    ) {
      messageIds.add(item.messageId);
    }
  }
  const { messages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], { messageIds: [...messageIds] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));

  const isActive = input.projectionStore.getRun(input.threadId, run.id).pipe(
    Effect.map(
      (current) =>
        current?.activeAttemptId === run.activeAttemptId && current.status === "starting",
    ),
    Effect.orElseSucceed(() => true),
  );

  for (const message of messages) {
    if (hasSplitLiveVoiceContext(message.context)) {
      const preceding = yield* awaitPrecedingPreliminaryVoiceTranscripts({
        threadId: input.threadId,
        runId: run.id,
        messageId: message.id,
        context: message.context,
        eventSink: input.eventSink,
        projectionStore: input.projectionStore,
        isActive,
      });
      if (preceding._tag === "cancelled") return;
    }
    if (!hasChatVoiceAttachments(message.attachments)) continue;
    const outcome = yield* awaitVoiceTranscripts({
      threadId: input.threadId,
      runId: run.id,
      messageId: message.id,
      attachments: message.attachments,
      initialVoiceTranscripts: message.voiceTranscripts,
      eventSink: input.eventSink,
      projectionStore: input.projectionStore,
      isActive,
    });
    if (outcome._tag === "cancelled") return;
  }
});

export const prepareCarriedVoiceItemForNonAudioModel = Effect.fn(
  "VoiceTurnDelivery.prepareCarriedVoiceItemForNonAudioModel",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly item: UserMessageTurnItem;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isActive?: Effect.Effect<boolean> | undefined;
}): Effect.fn.Return<VoiceCarriedItemResolution> {
  const preceding = yield* awaitPrecedingPreliminaryVoiceTranscripts({
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.item.messageId,
    context: input.item.context,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive: input.isActive,
  });
  if (preceding._tag === "cancelled") return { _tag: "cancelled" };
  if (preceding._tag === "failed") return { _tag: "failed", error: preceding.error };
  if (!hasChatVoiceAttachments(input.item.attachments)) {
    return { _tag: "ready", item: input.item };
  }
  const outcome = yield* awaitVoiceTranscripts({
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.item.messageId,
    attachments: input.item.attachments,
    initialVoiceTranscripts: input.item.voiceTranscripts,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive: input.isActive,
  });
  if (outcome._tag === "cancelled") return { _tag: "cancelled" };
  if (outcome._tag === "failed") return { _tag: "failed", error: outcome.error };

  const rewritten = rewriteVoiceMessageForNonAudioModel({
    messageId: input.item.messageId,
    text: input.item.text,
    attachments: input.item.attachments,
    context: input.item.context,
    voiceTranscripts: outcome.voiceTranscripts,
  });
  const { context: _previousContext, ...rest } = input.item;
  return {
    _tag: "ready",
    item: {
      ...rest,
      text: rewritten.text,
      attachments: [...rewritten.attachments],
      voiceTranscripts: outcome.voiceTranscripts,
      ...(rewritten.context === undefined ? {} : { context: rewritten.context }),
    },
  };
});

/**
 * Ensures voice attachments on a message targeting a non-audio model are transcribed first,
 * then rewrites the delivery copy to plain text without voice `.wav` attachments.
 */
export const prepareVoiceMessageForDelivery = Effect.fn(
  "VoiceTurnDelivery.prepareVoiceMessageForDelivery",
)(function* (input: {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly message: OrchestrationV2ConversationMessage;
  readonly modelSelections: ReadonlyArray<ModelSelection>;
  readonly providerRegistry: Option.Option<
    Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">
  >;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly isActive?: Effect.Effect<boolean> | undefined;
}): Effect.fn.Return<VoiceTurnMessageResolution> {
  const nativeAudio = yield* resolveTargetModelSupportsNativeAudio({
    modelSelections: input.modelSelections,
    providerRegistry: input.providerRegistry,
  });
  if (nativeAudio) {
    return { _tag: "ready", message: input.message, nativeAudio };
  }

  const preceding = yield* awaitPrecedingPreliminaryVoiceTranscripts({
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.message.id,
    context: input.message.context,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive: input.isActive,
  });
  if (preceding._tag === "cancelled") return { _tag: "cancelled" };
  if (preceding._tag === "failed") return { _tag: "failed", error: preceding.error };

  if (!hasChatVoiceAttachments(input.message.attachments)) {
    return { _tag: "ready", message: input.message, nativeAudio };
  }

  const outcome = yield* awaitVoiceTranscripts({
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.message.id,
    attachments: input.message.attachments,
    initialVoiceTranscripts: input.message.voiceTranscripts,
    eventSink: input.eventSink,
    projectionStore: input.projectionStore,
    isActive: input.isActive,
  });
  if (outcome._tag === "cancelled") return { _tag: "cancelled" };
  if (outcome._tag === "failed") return { _tag: "failed", error: outcome.error };

  const rewritten = rewriteVoiceMessageForNonAudioModel({
    messageId: input.message.id,
    text: input.message.text,
    attachments: input.message.attachments,
    context: input.message.context,
    voiceTranscripts: outcome.voiceTranscripts,
  });
  const { context: _previousContext, ...restMessage } = input.message;
  return {
    _tag: "ready",
    nativeAudio: false,
    message: {
      ...restMessage,
      text: rewritten.text,
      attachments: [...rewritten.attachments],
      voiceTranscripts: outcome.voiceTranscripts,
      ...(rewritten.context === undefined ? {} : { context: rewritten.context }),
    },
  };
});
