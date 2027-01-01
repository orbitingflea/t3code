import {
  CommandId,
  type MessageId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { SpokenCallSpeakResult } from "../spokenCall/SpokenCallService.ts";

/**
 * Shows what the fast agent said in the chat the user has open, as its own agent's speech is. It is
 * a reply to the message it answers: it stands below that message and moves with it.
 */
export const makeVoiceSpeechItems = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  return Effect.fn("VoiceSpeechItems.make")(function* (input: {
    readonly threadId: ThreadId;
    readonly answers: MessageId;
    readonly speechId: string;
    readonly text: string;
  }) {
    const { threadId, speechId, text } = input;
    const itemId = TurnItemId.make(`voice-duplex:${speechId}`);
    const messageItemId = ids.derive.userTurnItem({ messageId: input.answers });
    const startedAt = yield* DateTime.now;
    const write = Effect.fn("VoiceSpeechItems.write")(
      function* (
        state:
          | { readonly status: "running" }
          | { readonly status: "failed" }
          | { readonly status: "completed"; readonly output: SpokenCallSpeakResult },
      ) {
        // Once written, the reply stays where it is until EventSink moves it with its message.
        const place =
          (yield* projections.getTurnItem({ threadId, itemId })) ??
          (yield* projections.getTurnItem({ threadId, itemId: messageItemId }));
        if (place === null) return;
        const { runId, nodeId, providerThreadId } = place;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: yield* ids.allocate.event({
                threadId,
                commandId: CommandId.make(`voice-duplex:${speechId}`),
              }),
              type: "turn-item.updated",
              threadId,
              ...(runId === null ? {} : { runId }),
              ...(nodeId === null ? {} : { nodeId }),
              occurredAt: now,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId,
                providerThreadId: providerThreadId ?? null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: messageItemId,
                // EventSink allocates the real position.
                ordinal: 0,
                status: state.status,
                title: null,
                startedAt,
                completedAt: state.status === "running" ? null : now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: `mcp__t3-code__${VOICE_SPEAK_TOOL_NAME}`,
                input: { text, afterMessageId: input.answers },
                ...(state.status === "completed" ? { output: state.output } : {}),
              },
            },
          ],
        });
      },
      // The message can move between the read and the write.
      eventSink.withProviderBatch,
      Effect.catch((cause) =>
        Effect.logWarning("Could not show what the fast voice agent said", { threadId, cause }),
      ),
    );
    return { write };
  });
});
