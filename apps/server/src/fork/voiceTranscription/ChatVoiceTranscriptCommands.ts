import type { MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2InternalCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import {
  applyVoiceTranscriptOutcome,
  hasVoiceTranscripts,
  retryVoiceTranscripts,
} from "@t3tools/shared/fork/voiceTranscription";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { unansweredEarlierRunIds } from "./voiceHandoffHistory.ts";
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
    readonly messageIds: ReadonlyArray<MessageId>;
    readonly update: (
      voiceTranscripts: VoiceMessageTranscripts | undefined,
      nowIso: string,
    ) => VoiceMessageTranscripts | null;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly emit: EmitEvent<EEmit>;
    readonly onProjectionError: (cause: unknown) => EProj;
  }) {
    const { threadId, emit } = input;
    const { messages } = yield* input.projectionStore
      .getThreadRecords(threadId, ["messages"], { messageIds: input.messageIds })
      .pipe(Effect.mapError(input.onProjectionError));
    const now = yield* DateTime.now;

    for (const message of messages) {
      if (message.role !== "user" || !hasVoiceTranscripts(message.voiceTranscripts)) continue;
      const updated = input.update(message.voiceTranscripts, DateTime.formatIso(now));
      if (updated === null) continue;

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

      const { turnItems } = yield* input.projectionStore
        .getThreadRecords(threadId, ["turnItems"], {
          firstUserMessageItemForMessageId: message.id,
        })
        .pipe(Effect.mapError(input.onProjectionError));
      const userTurnItem = turnItems[0];
      if (userTurnItem?.type === "user_message") {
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
      messageIds: [command.messageId],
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
  const targetRun = projection.runs.find((run) => run.id === manualContinuationOfRunId);
  const candidateMessageIds = new Set<MessageId>();
  if (source !== undefined) candidateMessageIds.add(source.userMessageId);
  if (targetRun !== undefined) {
    candidateMessageIds.add(targetRun.userMessageId);
    const runsById = new Map(projection.runs.map((run) => [run.id, run]));
    for (const earlierRunId of unansweredEarlierRunIds(targetRun, {
      runs: projection.runs,
      providerTurns: projection.providerTurns,
    })) {
      const earlier = runsById.get(earlierRunId);
      if (earlier !== undefined) candidateMessageIds.add(earlier.userMessageId);
    }
  }
  if (candidateMessageIds.size === 0) return;
  const { messages } = yield* input.projectionStore
    .getThreadRecords(input.threadId, ["messages"], { messageIds: [...candidateMessageIds] })
    .pipe(Effect.mapError(input.onProjectionError));
  const messageIds = Array.from(
    new Set([...messages.flatMap(precedingVoiceMessageIds), ...candidateMessageIds]),
  );
  yield* updateVoiceTranscripts({
    ...rest,
    messageIds,
    update: (voiceTranscripts, nowIso) => retryVoiceTranscripts({ voiceTranscripts, nowIso }),
  });
});
