import type {
  MessageId,
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2InternalCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
  VoiceMessageTranscripts,
} from "@t3tools/contracts";
import {
  applyVoiceTranscriptOutcome,
  hasVoiceTranscripts,
  retryVoiceTranscripts,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { precedingVoiceMessageIds } from "./VoiceTurnDelivery.ts";

type VoiceTranscriptCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.voice-transcript.apply" | "thread.voice-transcript.retry" }
>;

type EmitEvent<EEmit> = (
  event:
    | {
        readonly type: "message.updated";
        readonly threadId: ThreadId;
        readonly runId?: RunId;
        readonly nodeId?: NodeId;
        readonly providerInstanceId?: ProviderInstanceId;
        readonly occurredAt: DateTime.Utc;
        readonly payload: OrchestrationV2ConversationMessage;
      }
    | {
        readonly type: "turn-item.updated";
        readonly threadId: ThreadId;
        readonly runId?: RunId;
        readonly nodeId?: NodeId;
        readonly providerInstanceId?: ProviderInstanceId;
        readonly occurredAt: DateTime.Utc;
        readonly payload: OrchestrationV2TurnItem;
      },
) => Effect.Effect<unknown, EEmit>;

const updateVoiceTranscripts = Effect.fn("ChatVoiceTranscriptCommands.updateVoiceTranscripts")(
  function* <EEmit, EProj>(input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly update: (
      voiceTranscripts: VoiceMessageTranscripts | undefined,
      nowIso: string,
    ) => VoiceMessageTranscripts | null;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { threadId, emit } = input;
    const projection = yield* input.projectionStore
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageIds: [input.messageId],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.mapError(input.onProjectionError));

    const message = projection.messages.find(
      (candidate) => candidate.id === input.messageId && candidate.role === "user",
    );
    if (message === undefined || !hasVoiceTranscripts(message.voiceTranscripts)) {
      return;
    }

    const now = yield* DateTime.now;
    const updated = input.update(message.voiceTranscripts, DateTime.formatIso(now));
    if (updated === null) {
      return;
    }

    yield* emit({
      type: "message.updated",
      threadId,
      ...(message.runId === null ? {} : { runId: message.runId }),
      ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
      occurredAt: now,
      payload: {
        ...message,
        voiceTranscripts: updated,
      },
    });

    const userTurnItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
        candidate.type === "user_message" && candidate.messageId === message.id,
    );
    if (userTurnItem !== undefined) {
      yield* emit({
        type: "turn-item.updated",
        threadId,
        ...(userTurnItem.runId === null ? {} : { runId: userTurnItem.runId }),
        ...(userTurnItem.nodeId === null ? {} : { nodeId: userTurnItem.nodeId }),
        occurredAt: now,
        payload: {
          ...userTurnItem,
          voiceTranscripts: updated,
        },
      });
    }
  },
);

export const dispatchChatVoiceTranscriptCommand = Effect.fn("ChatVoiceTranscriptCommands.dispatch")(
  function* <EEmit, EProj>(input: {
    readonly command: VoiceTranscriptCommand;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { command, ...rest } = input;
    yield* updateVoiceTranscripts({
      ...rest,
      threadId: command.threadId,
      messageId: command.messageId,
      update: (voiceTranscripts, nowIso) =>
        command.type === "thread.voice-transcript.apply"
          ? applyVoiceTranscriptOutcome({
              voiceTranscripts,
              attachmentId: command.attachmentId,
              outcome: command.outcome,
              nowIso,
            })
          : retryVoiceTranscripts({
              voiceTranscripts,
              attachmentId: command.attachmentId,
              nowIso,
            }),
    });
  },
);

/** Transcribes again whatever failed in the resumed message or the earlier parts it waits for. */
export const retryVoiceFailedManualContinuation = Effect.fn(
  "ChatVoiceTranscriptCommands.retryVoiceFailedManualContinuation",
)(function* <EEmit, EProj>(input: {
  readonly threadId: ThreadId;
  readonly manualContinuationOfRunId: RunId;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly emit: EmitEvent<EEmit>;
  readonly onProjectionError: (cause: unknown) => EProj;
}) {
  const { manualContinuationOfRunId, projection, ...rest } = input;
  const source = unsentManualContinuationSource({ manualContinuationOfRunId }, projection);
  if (source === undefined) return;
  const { messages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], { messageIds: [source.userMessageId] })
    .pipe(Effect.mapError(input.onProjectionError));
  for (const messageId of [...messages.flatMap(precedingVoiceMessageIds), source.userMessageId]) {
    yield* updateVoiceTranscripts({
      ...rest,
      messageId,
      update: (voiceTranscripts, nowIso) => retryVoiceTranscripts({ voiceTranscripts, nowIso }),
    });
  }
});
