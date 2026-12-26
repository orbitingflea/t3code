import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import {
  hasChatVoiceAttachments,
  hasPendingVoiceTranscripts,
  isChatVoiceAttachment,
  modelSupportsNativeAudioInput,
  rewriteVoiceMessageForNonAudioModel,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isSlashCommandMessage } from "../../orchestration-v2/ContextHandoffDelivery.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import {
  refreshHandoffVoiceMessages,
  unansweredEarlierRunIds,
  unansweredHandoffRunIds,
  unansweredRetryRunIds,
} from "./voiceHandoffHistory.ts";

export type VoiceTurnMessageResolution =
  | {
      readonly _tag: "ready";
      readonly message: OrchestrationV2ConversationMessage;
      readonly nativeAudio: boolean;
    }
  | { readonly _tag: "failed"; readonly error: string }
  | { readonly _tag: "cancelled" };

export type EarlierVoiceHistoryResolution =
  | {
      readonly _tag: "ready";
      readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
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
  readonly runId?: RunId | undefined;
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

const inspectVoiceTranscripts = Effect.fn("VoiceTurnDelivery.inspectVoiceTranscripts")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  precedingMessageIds: ReadonlyArray<MessageId>,
) {
  if (input.isActive !== undefined && !(yield* input.isActive)) {
    return { _tag: "cancelled" as const };
  }
  const { messages } = yield* input.projectionStore.getThreadRecords(input.threadId, ["messages"], {
    messageIds: [...precedingMessageIds, messageId],
  });
  const own = messages.find((message) => message.id === messageId);
  if (own === undefined) {
    return { _tag: "failed" as const, error: "Voice message is no longer available." };
  }
  const utteranceId = extractLiveVoiceContext(own.context)?.utteranceId;
  const precedingMessages = precedingMessageIds.map((id) =>
    messages.find((message) => {
      if (message.id !== id || message.role !== "user") return false;
      const voice = extractLiveVoiceContext(message.context);
      return voice !== null && voice.utteranceId === utteranceId;
    }),
  );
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

/**
 * Settles once this message and every earlier part of its utterance are transcribed. It has no time
 * limit of its own: the transcriber bounds every attempt, and a stopped turn is no longer active.
 */
const awaitVoiceTranscripts = Effect.fn("VoiceTurnDelivery.awaitVoiceTranscripts")(function* (
  input: VoiceTranscriptWait,
  messageId: MessageId,
  message: VoiceMessage,
): Effect.fn.Return<VoiceTranscriptSettlement> {
  const precedingMessageIds = precedingVoiceMessageIds(message);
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
  );
  return Option.getOrElse(settled, () => ({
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
  const turnStartContext = yield* input.projectionStore
    .getTurnStartContext(input.threadId, input.runId)
    .pipe(Effect.option);
  if (Option.isSome(turnStartContext)) {
    const context = turnStartContext.value;
    const slashCommandMessageIds = new Set(
      context.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
    );
    const source =
      run.manualContinuationOfRunId === undefined
        ? undefined
        : unsentManualContinuationSource(run, context);
    if (source !== undefined) messageIds.add(source.userMessageId);
    const pendingHandoffs = context.contextHandoffs.filter(
      (handoff) =>
        handoff.status === "ready" &&
        handoff.toProviderThreadId === run.providerThreadId &&
        (handoff.delivery === undefined || handoff.delivery.status === "pending"),
    );
    const runsById = new Map(context.runs.map((candidate) => [candidate.id, candidate]));
    const earlierRunIds = new Set<RunId>([
      ...unansweredRetryRunIds({
        run,
        runs: context.runs,
        attempts: context.attempts,
        providerTurns: context.providerTurns,
        slashCommandMessageIds,
      }),
      ...unansweredHandoffRunIds({
        threadId: input.threadId,
        run,
        handoffs: pendingHandoffs,
        runs: context.runs,
        slashCommandMessageIds,
      }),
      ...unansweredEarlierRunIds(run, {
        runs: context.runs,
        providerTurns: context.providerTurns,
        slashCommandMessageIds,
      }),
    ]);
    for (const earlierRunId of earlierRunIds) {
      const earlier = runsById.get(earlierRunId);
      if (earlier !== undefined) messageIds.add(earlier.userMessageId);
    }
  } else if (run.manualContinuationOfRunId !== undefined) {
    const continuation = yield* input.projectionStore
      .getThreadRecords(input.threadId, ["runs", "attempts", "providerTurns"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [], attempts: [], providerTurns: [] })));
    const source = unsentManualContinuationSource(run, continuation);
    if (source !== undefined) messageIds.add(source.userMessageId);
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
    if (!needsVoiceTranscripts(message)) continue;
    const outcome = yield* awaitVoiceTranscripts({ ...input, isActive }, message.id, message);
    if (outcome._tag === "cancelled") return;
  }
});

/**
 * Ensures unanswered earlier voice messages carried by a retry or provider switch have completed
 * transcripts before non-audio delivery strips their audio attachments, and refreshes pre-built
 * handoffs with the settled transcripts.
 */
export const prepareEarlierVoiceHistoryForDelivery = Effect.fn(
  "VoiceTurnDelivery.prepareEarlierVoiceHistoryForDelivery",
)(function* <EHandoffRuns>(
  input: VoiceTranscriptWait & {
    readonly run: Pick<OrchestrationV2Run, "ordinal" | "providerThreadId">;
    readonly handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly loadHandoffRuns: Effect.Effect<ReadonlyArray<OrchestrationV2Run>, EHandoffRuns>;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
    readonly slashCommandMessageIds: ReadonlySet<MessageId>;
    readonly attachmentsDir: string;
  },
): Effect.fn.Return<
  EarlierVoiceHistoryResolution,
  ProjectionStore.ProjectionStoreV2Error | EHandoffRuns
> {
  const retryRunIds = unansweredRetryRunIds({
    run: input.run,
    runs: input.runs,
    attempts: input.attempts,
    providerTurns: input.providerTurns,
    slashCommandMessageIds: input.slashCommandMessageIds,
  });
  const handoffRunIds =
    input.handoffs.length === 0
      ? []
      : unansweredHandoffRunIds({
          threadId: input.threadId,
          run: input.run,
          handoffs: input.handoffs,
          runs: yield* input.loadHandoffRuns,
          slashCommandMessageIds: input.slashCommandMessageIds,
        });
  const earlierRunIds = Array.from(new Set([...retryRunIds, ...handoffRunIds]));
  if (earlierRunIds.length === 0) {
    return { _tag: "ready", handoffs: input.handoffs };
  }
  const earlierRunIdSet = new Set(earlierRunIds);
  const items = yield* input.projectionStore.getTurnStartHistory(input.threadId, earlierRunIds);
  const voiceItems = items.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" &&
      item.runId !== null &&
      earlierRunIdSet.has(item.runId) &&
      needsVoiceTranscripts(item),
  );
  if (voiceItems.length === 0) {
    return { _tag: "ready", handoffs: input.handoffs };
  }
  const refreshedItemsById = new Map<
    OrchestrationV2TurnItem["id"],
    Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
  >();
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
    refreshedItemsById.set(item.id, {
      ...item,
      ...(settled.voiceTranscripts === undefined
        ? {}
        : { voiceTranscripts: settled.voiceTranscripts }),
    });
  }
  return {
    _tag: "ready",
    handoffs: refreshHandoffVoiceMessages(input.handoffs, refreshedItemsById, input.attachmentsDir),
  };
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
