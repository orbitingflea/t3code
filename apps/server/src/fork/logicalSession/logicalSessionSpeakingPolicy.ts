import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LogicalSpeakingPolicy } from "@t3tools/contracts/fork/logicalSession";
import type { SpokenCallError } from "@t3tools/contracts/fork/spokenCall";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import { voiceParentMessageIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  extractLiveVoiceContext,
  isSilentSpokenCallReply,
  parsePrefixSpeakSilentReply,
  speakingPolicyOfLiveVoice,
} from "@t3tools/shared/fork/liveVoicePrompt";
import * as Effect from "effect/Effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import { newVoiceContext } from "../voiceDuplex/voiceDuplexContext.ts";
import type { LogicalSessionStore } from "./LogicalSessionStore.ts";

const PREFIX_VIOLATION_BOUNCE =
  "Your previous reply was not shown to the user because it did not follow the required format. Start replies meant for the user with [SPEAK] (for example: [SPEAK] Got it, checking now.), or reply only [SILENT] if you have nothing to say.";

const TOOL_ONLY_VIOLATION_BOUNCE =
  "Your final plain reply was not shown to the user. To say something to the user, call voice_speak; otherwise end your turn with only [SILENT].";

const REPEATED_VIOLATION_FYI =
  "Your previous reply was not sent to the user because it did not follow the required format.";

const VIOLATION_BOUNCE_MARKER = "speaking-policy-violation:";
const OCC_BOUNCE_PREFIX = "speaking-policy-occ-";
const MAX_OCC_BOUNCES = 2;

const isViolationBounce = (messageId: MessageId): boolean =>
  messageId.includes(VIOLATION_BOUNCE_MARKER);

const occBounceDepth = (messageId: MessageId): number => {
  const match = /speaking-policy-occ-(\d+):/.exec(messageId);
  return match === null ? 0 : Number.parseInt(match[1]!, 10);
};

export interface LogicalSessionSpeakingPolicyDeps {
  readonly store: Pick<
    LogicalSessionStore,
    "resolveRunnerByPhysicalThread" | "ensureVersions" | "addHandoff"
  >;
  readonly projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">;
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getMessagesById" | "dispatch"
  >;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly speak: (input: {
    readonly callerThreadId: ThreadId;
    readonly text: string;
    readonly afterMessageId: MessageId;
  }) => Effect.Effect<SpokenCallService.SpokenCallSpeakResult, SpokenCallError>;
}

/**
 * Enforces each completed run's stamped `speakingPolicy` (`prefix_speak_silent` or `tool_only`).
 * Bounces once on the first formatting violation; drops and queues a next-wakeup `fyi` on the 2nd.
 */
export const makeLogicalSessionSpeakingPolicyHandler = ({
  store,
  projections,
  threads,
  random,
  speak,
}: LogicalSessionSpeakingPolicyDeps) => {
  const bounce = Effect.fn("LogicalSessionSpeakingPolicy.bounce")(function* (input: {
    readonly run: OrchestrationV2Run;
    readonly marker: string;
    readonly text: string;
    readonly voice: NonNullable<ReturnType<typeof extractLiveVoiceContext>>;
    readonly speakingPolicy: LogicalSpeakingPolicy;
    readonly afterMessageId: MessageId | undefined;
  }) {
    const id = MessageId.make(`${input.marker}${yield* random.uuidV4()}`);
    const duplex =
      input.voice.duplex === undefined
        ? undefined
        : {
            track: input.voice.duplex.track,
            speakingPolicy: input.speakingPolicy,
            ...(input.afterMessageId === undefined
              ? {}
              : { latestUserMessageId: input.afterMessageId }),
          };
    const context = newVoiceContext({
      ...(input.voice.replyMode === undefined ? {} : { replyMode: input.voice.replyMode }),
      ...(input.voice.surface === undefined ? {} : { surface: input.voice.surface }),
      ...(input.voice.fastAgent === true ? { fastAgent: true } : {}),
      ...(duplex === undefined ? {} : { duplex }),
    });
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: input.run.threadId,
        messageId: silentTriggerMessageId(id),
        text: input.text,
        attachments: [],
        context,
        modelSelection: input.run.modelSelection,
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.ignore({ log: "Warn" }));
  });

  const handleViolation = Effect.fn("LogicalSessionSpeakingPolicy.handleViolation")(
    function* (input: {
      readonly sessionThreadId: ThreadId;
      readonly runnerId: Parameters<LogicalSessionStore["addHandoff"]>[0]["targetRunnerId"];
      readonly run: OrchestrationV2Run;
      readonly bounceText: string;
      readonly voice: NonNullable<ReturnType<typeof extractLiveVoiceContext>>;
      readonly speakingPolicy: LogicalSpeakingPolicy;
      readonly afterMessageId: MessageId | undefined;
    }) {
      if (!isViolationBounce(input.run.userMessageId)) {
        yield* bounce({
          run: input.run,
          marker: VIOLATION_BOUNCE_MARKER,
          text: input.bounceText,
          voice: input.voice,
          speakingPolicy: input.speakingPolicy,
          afterMessageId: input.afterMessageId,
        });
        return;
      }
      yield* store.addHandoff({
        threadId: input.sessionThreadId,
        authorRunnerId: input.runnerId,
        targetRunnerId: input.runnerId,
        kind: "fyi",
        text: REPEATED_VIOLATION_FYI,
      });
    },
  );

  const enforceRun = Effect.fn("LogicalSessionSpeakingPolicy.onRunCompleted")(function* (
    run: OrchestrationV2Run,
  ) {
    const userMessage = (yield* threads.getMessagesById(run.threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    const voice = extractLiveVoiceContext(userMessage?.context);
    const speakingPolicy = speakingPolicyOfLiveVoice(voice);
    if (voice === null || speakingPolicy === "direct") return;

    const runner = yield* store
      .resolveRunnerByPhysicalThread(run.threadId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (runner === undefined || runner.status !== "active") return;
    const { generation } = yield* store.ensureVersions(runner.threadId);
    if (runner.generation < generation) return;

    const { turnItems } = yield* projections
      .getThreadRecords(run.threadId, ["turnItems"], { turnItemRunIds: [run.id] })
      .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
    let finalText = "";
    for (let i = turnItems.length - 1; i >= 0; i -= 1) {
      const item = turnItems[i]!;
      if (item.type === "assistant_message") {
        if (!item.streaming) {
          finalText = item.text;
          break;
        }
        continue;
      }
      if (item.type === "reasoning" || item.type === "checkpoint" || item.type === "user_message") {
        continue;
      }
      break;
    }

    const afterMessageId =
      voice.duplex?.latestUserMessageId ??
      (voice.duplex?.track === "fast"
        ? voiceParentMessageIdOf(run.userMessageId)
        : run.userMessageId);

    if (speakingPolicy === "tool_only") {
      if (finalText.trim() === "" || isSilentSpokenCallReply(finalText)) return;
      yield* handleViolation({
        sessionThreadId: runner.threadId,
        runnerId: runner.runnerId,
        run,
        bounceText: TOOL_ONLY_VIOLATION_BOUNCE,
        voice,
        speakingPolicy,
        afterMessageId,
      });
      return;
    }

    const parsed = parsePrefixSpeakSilentReply(finalText);
    if (parsed.kind === "silent") return;
    if (parsed.kind === "violation") {
      yield* handleViolation({
        sessionThreadId: runner.threadId,
        runnerId: runner.runnerId,
        run,
        bounceText: PREFIX_VIOLATION_BOUNCE,
        voice,
        speakingPolicy,
        afterMessageId,
      });
      return;
    }
    if (afterMessageId === undefined) return;
    yield* speak({
      callerThreadId: run.threadId,
      text: parsed.text,
      afterMessageId,
    }).pipe(
      Effect.catchIf(
        (error) => error.code === "unread_agent_speech",
        (error) => {
          const depth = occBounceDepth(run.userMessageId);
          if (depth >= MAX_OCC_BOUNCES) return Effect.void;
          return bounce({
            run,
            marker: `${OCC_BOUNCE_PREFIX}${depth + 1}:`,
            text: `${error.message}\nReply with [SPEAK] <text> only if you still have something to add, or [SILENT].`,
            voice,
            speakingPolicy,
            afterMessageId,
          });
        },
      ),
      Effect.ignore({ log: "Warn" }),
    );
  });

  return (run: OrchestrationV2Run): Effect.Effect<void> =>
    enforceRun(run).pipe(Effect.ignore({ log: "Warn" }));
};
