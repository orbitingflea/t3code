import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type { SpokenCallSpeakResult } from "../spokenCall/SpokenCallService.ts";

/** Shows what the fast agent said in the chat the user has open, as its own agent's speech is. */
export const makeVoiceSpeechItems = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  return Effect.fn("VoiceSpeechItems.make")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly answers: MessageId;
    readonly speechId: string;
    readonly text: string;
  }) {
    const { threadId, runId, speechId, text } = input;
    const startedAt = yield* DateTime.now;
    const write = Effect.fn("VoiceSpeechItems.write")(
      function* (
        state:
          | { readonly status: "running" }
          | { readonly status: "failed" }
          | { readonly status: "completed"; readonly output: SpokenCallSpeakResult },
      ) {
        const run = yield* projections.getRun(threadId, runId);
        if (run === undefined) return;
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
              runId,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                id: ids.derive.runSignalTurnItem({ runId, signal: `voice-duplex:${speechId}` }),
                threadId,
                runId,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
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
      Effect.catch((cause) =>
        Effect.logWarning("Could not show what the fast voice agent said", { threadId, cause }),
      ),
    );
    return { write };
  });
});
