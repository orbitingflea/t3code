import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type SpokenCallError,
  VOICE_SPEAK_MAX_TEXT_LENGTH,
} from "@t3tools/contracts/fork/spokenCall";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import { voiceParentMessageIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  extractLiveVoiceContext,
  isSilentSpokenCallReply,
  parsePrefixSpeakSilentReply,
} from "@t3tools/shared/fork/liveVoicePrompt";
import { logicalTurnOf, speakingPolicyOfContext } from "@t3tools/shared/fork/logicalTurnPrompt";
import * as Effect from "effect/Effect";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import { newVoiceContext } from "../voiceDuplex/voiceDuplexContext.ts";
import type { LogicalSessionStore } from "./LogicalSessionStore.ts";

const PREFIX_VIOLATION_BOUNCE =
  "Your previous reply was not shown to the user because it did not follow the required format. Start replies meant for the user with [SPEAK] (for example: [SPEAK] Got it, checking now.), or reply only [SILENT] if you have nothing to say.";
const RUNNER_VIOLATION_BOUNCE =
  "Nobody saw your final plain reply. To tell the user something, call send_to_user; to tell another runner, call runner_post. Otherwise end your turn with only [SILENT].";
const TOOL_ONLY_VIOLATION_BOUNCE =
  "Your final plain reply was not shown to the user. To say something to the user, call voice_speak; otherwise end your turn with only [SILENT].";
const REPEATED_VIOLATION_FYI =
  "Your previous reply was not sent to the user because it did not follow the required format.";

const VIOLATION_BOUNCE_MARKER = "speaking-policy-violation:";
const OCC_BOUNCE_PREFIX = "speaking-policy-occ-";
const MAX_OCC_BOUNCES = 2;

const occBounceDepth = (messageId: MessageId): number => {
  const match = /speaking-policy-occ-(\d+):/.exec(messageId);
  return match === null ? 0 : Number.parseInt(match[1]!, 10);
};

const latestUserMessageOf = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) => {
  let fallback: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> | undefined;
  for (let i = turnItems.length - 1; i >= 0; i -= 1) {
    const item = turnItems[i]!;
    if (item.type !== "user_message" || item.steerDropped === true) continue;
    if (item.status !== "pending") return item;
    fallback ??= item;
  }
  return fallback;
};

const trailingAssistantTextOf = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>): string => {
  for (let i = turnItems.length - 1; i >= 0; i -= 1) {
    const item = turnItems[i]!;
    if (item.type === "assistant_message") {
      if (!item.streaming) return item.text;
      continue;
    }
    if (item.type === "reasoning" || item.type === "checkpoint") continue;
    break;
  }
  return "";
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
  const enforceRun = Effect.fn("LogicalSessionSpeakingPolicy.onRunCompleted")(function* (
    run: OrchestrationV2Run,
  ) {
    const { turnItems } = yield* projections
      .getThreadRecords(run.threadId, ["turnItems"], { turnItemRunIds: [run.id] })
      .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));

    const triggerItem = latestUserMessageOf(turnItems);
    const triggerMessageId = triggerItem?.messageId ?? run.userMessageId;
    const triggerContext =
      triggerItem !== undefined
        ? triggerItem.context
        : (yield* threads.getMessagesById(run.threadId, [run.userMessageId])).get(run.userMessageId)
            ?.context;

    const voice = extractLiveVoiceContext(triggerContext);
    const speakingPolicy = speakingPolicyOfContext(triggerContext);
    if (speakingPolicy === "direct") return;

    const runner = yield* store
      .resolveRunnerByPhysicalThread(run.threadId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (runner === undefined || runner.status !== "active") return;
    const { generation } = yield* store.ensureVersions(runner.threadId);
    if (runner.generation < generation) return;

    const finalText = trailingAssistantTextOf(turnItems);
    const afterMessageId =
      voice?.duplex?.latestUserMessageId ??
      (voice?.duplex?.track === "fast"
        ? voiceParentMessageIdOf(triggerMessageId)
        : triggerMessageId);

    const bounce = Effect.fn("LogicalSessionSpeakingPolicy.bounce")(function* (
      marker: string,
      text: string,
    ) {
      const id = MessageId.make(`${marker}${yield* random.uuidV4()}`);
      const duplex =
        voice?.duplex === undefined
          ? undefined
          : {
              track: voice.duplex.track,
              speakingPolicy,
              ...(afterMessageId === undefined ? {} : { latestUserMessageId: afterMessageId }),
            };
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: run.threadId,
          messageId: silentTriggerMessageId(id),
          text,
          attachments: [],
          ...(voice === null
            ? {}
            : {
                context: newVoiceContext({
                  ...(voice.replyMode === undefined ? {} : { replyMode: voice.replyMode }),
                  ...(voice.surface === undefined ? {} : { surface: voice.surface }),
                  ...(voice.fastAgent === true ? { fastAgent: true } : {}),
                  ...(duplex === undefined ? {} : { duplex }),
                }),
              }),
          modelSelection: run.modelSelection,
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.ignore({ log: "Warn" }));
    });

    const recordViolation = (bounceText: string) =>
      triggerMessageId.includes(VIOLATION_BOUNCE_MARKER)
        ? store.addHandoff({
            threadId: runner.threadId,
            authorRunnerId: runner.runnerId,
            targetRunnerId: runner.runnerId,
            kind: "fyi",
            text: REPEATED_VIOLATION_FYI,
          })
        : bounce(VIOLATION_BOUNCE_MARKER, bounceText);

    if (speakingPolicy === "tool_only") {
      if (finalText.trim() === "" || isSilentSpokenCallReply(finalText)) return;
      return yield* recordViolation(
        logicalTurnOf(triggerContext) === null
          ? TOOL_ONLY_VIOLATION_BOUNCE
          : RUNNER_VIOLATION_BOUNCE,
      );
    }

    const parsed = parsePrefixSpeakSilentReply(finalText);
    if (parsed.kind === "silent") return;
    if (parsed.kind === "violation") return yield* recordViolation(PREFIX_VIOLATION_BOUNCE);
    if (afterMessageId === undefined) return;

    const text =
      parsed.text.length <= VOICE_SPEAK_MAX_TEXT_LENGTH
        ? parsed.text
        : `${parsed.text.slice(0, VOICE_SPEAK_MAX_TEXT_LENGTH - 1)}…`;
    yield* speak({ callerThreadId: run.threadId, text, afterMessageId }).pipe(
      Effect.catchIf(
        (error) => error.code === "unread_agent_speech",
        (error) => {
          const depth = occBounceDepth(triggerMessageId);
          return depth >= MAX_OCC_BOUNCES
            ? Effect.void
            : bounce(
                `${OCC_BOUNCE_PREFIX}${depth + 1}:`,
                `${error.message}\nReply with [SPEAK] <text> only if you still have something to add, or [SILENT].`,
              );
        },
      ),
      Effect.ignore({ log: "Warn" }),
    );
  });

  return (run: OrchestrationV2Run): Effect.Effect<void> =>
    enforceRun(run).pipe(Effect.ignore({ log: "Warn" }));
};
