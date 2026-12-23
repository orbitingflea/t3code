import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  withMessageSenderNote,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { appendLiveVoicePromptContext } from "@t3tools/shared/fork/liveVoicePrompt";
import * as Effect from "effect/Effect";

import {
  prepareCarriedVoiceItemForNonAudioModel,
  type UserMessageTurnItem,
} from "../fork/voiceTranscription/VoiceTurnDelivery.ts";

import type * as EventSink from "./EventSink.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
    readonly nativeAudio?: boolean;
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly isActive?: Effect.Effect<boolean> | undefined;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedCandidates =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .filter(
              (item): item is UserMessageTurnItem =>
                item.type === "user_message" &&
                item.providerThreadId === attempt.providerThreadId &&
                item.messageId !== providerMessage.id &&
                !item.textOmitted &&
                !isSlashCommandMessage({ role: "user", text: item.text }) &&
                (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const carriedSteers: Array<(typeof carriedCandidates)[number]> = [];
    for (const item of carriedCandidates) {
      if (input.nativeAudio === false) {
        const resolved = yield* prepareCarriedVoiceItemForNonAudioModel({
          threadId: providerMessage.threadId,
          runId: attempt.runId,
          item,
          eventSink: input.eventSink,
          projectionStore: store,
          isActive: input.isActive,
        });
        if (resolved._tag === "cancelled") return { _tag: "cancelled" as const };
        if (resolved._tag === "failed") {
          return { _tag: "failed" as const, error: resolved.error };
        }
        carriedSteers.push(withMessageReferences(resolved.item, input.session, false));
      } else {
        carriedSteers.push(withMessageReferences(item, input.session, false));
      }
    }
    const promptMessages = [...carriedSteers, providerMessage];
    const promptText = promptMessages
      .map((part, index) => {
        const projected = projectComposerContextForProvider({
          text: part.text,
          records: part.context?.records ?? [],
        });
        const text = withMessageSenderNote(
          part,
          isProviderCommand(part) ||
            (part.attachments.length === 0 &&
              isSlashCommandMessage({ role: "user", text: part.text }))
            ? projected
            : appendLiveVoicePromptContext(projected, part.context),
        );
        return part.createdBy === "user" && promptMessages[index - 1]?.createdBy === "agent"
          ? `User message:\n${text}`
          : text;
      })
      .join("\n\n");
    const promptAttachments = promptMessages.flatMap((part) => part.attachments);
    return {
      _tag: "ready" as const,
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
