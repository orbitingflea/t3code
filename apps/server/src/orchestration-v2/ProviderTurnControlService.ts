import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { appendLiveVoicePromptContext } from "@t3tools/shared/fork/liveVoicePrompt";
import type { LiveVoiceAudioPieces } from "@t3tools/shared/fork/liveVoiceSelections";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  awaitsReceipt,
  type SteerAnswer,
  type SteeredTurn,
  type SteerSettlement,
  settleSteer,
} from "@t3tools/message-line";
import {
  EventId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  type NodeId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
import { isActiveRun } from "./CommandPolicy.ts";
import * as VoiceSelectionCutter from "../fork/voiceTranscription/VoiceSelectionCutter.ts";
import { prepareVoiceMessageForDelivery } from "../fork/voiceTranscription/VoiceTurnDelivery.ts";
=======
import * as ServerConfig from "../config.ts";
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { remoteQuestionMessagePrefix } from "../peer/remoteQuestion.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as EventSink from "./EventSink.ts";
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
=======
import {
  markMovesTold,
  readUntoldMoves,
  makeReadCaptainInstructions,
  withCaptainNote,
  withUntoldMoves,
} from "./captain.ts";
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
import { isLaunchCompletion, withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { isProviderCommand } from "./runOutput.ts";

const INTERRUPT_CONFIRMATION_TIMEOUT = "2 seconds";
/** How long after its end a turn can still answer for a message that it was given. */
const STEER_ANSWER_GRACE = "5 seconds";

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);

interface SteerInput {
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly messageId: MessageId;
  readonly modelSelection?: ModelSelection;
}

/** Who has the message now: the turn took it, or the worker or the end of its run returns it. */
export type SteerOutcome = "taken" | "worker-returns" | "run-end-returns";

const isSteerOutcome = (settlement: SteerSettlement): settlement is SteerOutcome =>
  settlement !== "wait" && settlement !== "retry";

export interface ProviderTurnControlServiceV2Shape {
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterSubagentOutcome,
    ProviderTurnControlError
  >;
  /** Settles soon after the turn ends, answered or not, and fails only when it is worth a retry. */
  readonly steer: (input: SteerInput) => Effect.Effect<SteerOutcome, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, ProviderTurnControlError>;
}

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerConfig.ServerConfig
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const selectionCutter = yield* Effect.serviceOption(VoiceSelectionCutter.VoiceSelectionCutter);
=======
    const readCaptainInstructions = yield* makeReadCaptainInstructions;
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;

    /** The turn is over for a steer: it completed, or Stop interrupted it. */
    const steerMissedTurn = Effect.fn("ProviderTurnControlService.steerMissedTurn")(function* (
      threadId: ThreadId,
      { run, providerTurn }: ProjectionStore.ProjectionProviderControlContext,
    ) {
      if (providerTurn?.status === "completed") return true;
      if (providerTurn?.status !== "interrupted" || run === undefined) return false;
      return yield* projections.hasRunInterruptRequest(threadId, run.id);
    });

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
=======
            turnCompleted: yield* steerMissedTurn(input.threadId, context),
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: `Provider session ${input.providerSessionId} is not active.`,
        });
      }
      return { context, providerThread: interruptProviderThread, providerTurn, session };
    });

    const quiescence = yield* Quiescence;

    const isTurnEvent = (event: OrchestrationV2DomainEvent) =>
      event.type === "provider-turn.updated" ||
      event.type === "run-attempt.updated" ||
      event.type === "run.updated";

    const isCompletedSteerEvent = (
      event: OrchestrationV2DomainEvent,
      itemId: ReturnType<typeof IdAllocator.derive.userTurnItem>,
    ) =>
      event.type === "turn-item.updated" &&
      event.payload.id === itemId &&
      event.payload.status === "completed";

    // Shared watcher helper covered by its callers' named spans.
    const awaitThreadState = Effect.fnUntraced(function* <State>(
      threadId: ThreadId,
      initial: Effect.Effect<Option.Option<State>, ProjectionStore.ProjectionStoreV2Error>,
      onEvent: (
        event: OrchestrationV2DomainEvent,
      ) => Effect.Effect<Option.Option<State>, ProjectionStore.ProjectionStoreV2Error>,
    ) {
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      const already = yield* initial;
      if (Option.isSome(already)) return already;
      return Option.flatten(
        yield* quiescence.waiting(
          eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.mapEffect(({ event }) => onEvent(event)),
            Stream.filter(Option.isSome),
            Stream.runHead,
          ),
        ),
      );
    });

    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
    ) {
      const check = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.map(({ providerTurn, attempt }) =>
            providerTurn?.status !== "running" && attempt?.status !== "running"
              ? Option.some(undefined)
              : Option.none(),
          ),
        );
      yield* awaitThreadState(threadId, check, (event) =>
        isTurnEvent(event) ? check : Effect.succeedNone,
      );
    });

    /** Whether the delegated results that this message carries still wait for their parent. */
    const isOwed = Effect.fnUntraced(function* (
      input: SteerInput,
      ownership: NonNullable<OrchestrationV2ConversationMessage["delegatedCompletion"]>,
    ) {
      const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
        runIds: [ownership.parentRunId],
      });
      const cohort = projection.runs.find(
        (run) => run.id === ownership.parentRunId,
      )?.delegatedCompletion;
      return (
        cohort?.disposition === "open" &&
        cohort.delivery?.messageId === input.messageId &&
        cohort.delivery.generation === ownership.generation &&
        cohort.delivery.taskIds.length > 0
      );
    });

    /** The run's Stop drops the delegated results that its turn has not read. */
    const stopDropsResult = ({ message, run }: ProjectionStore.ProjectionProviderControlContext) =>
      message?.delegatedCompletion === undefined || run === undefined
        ? Effect.succeed(false)
        : projections.hasRunInterruptRequest(run.threadId, run.id);

    /** Its run decides when a turn is over: a lost provider can leave the turn itself open. */
    const steeredTurn = ({
      providerTurn,
      run,
    }: ProjectionStore.ProjectionProviderControlContext): SteeredTurn => {
      if (providerTurn === undefined || run === undefined || !isActiveRun(run)) return "over";
      if (providerTurn.status === "running") return "running";
      return run.status === "running" && run.activeAttemptId === providerTurn.runAttemptId
        ? "paused"
        : "over";
    };

    const steeredItem = (input: SteerInput) =>
      projections.getTurnItem({
        threadId: input.threadId,
        itemId: IdAllocator.derive.userTurnItem({ messageId: input.messageId }),
      });

    const settledSteerOutcome = (
      item: OrchestrationV2TurnItem | null,
    ): SteerOutcome | undefined => {
      if (item?.status === "cancelled" || item?.status === "interrupted") {
        return "run-end-returns";
      }
      if (item?.status === "completed") return "taken";
      return undefined;
    };

    const awaitSteerRead = Effect.fn("ProviderTurnControlService.awaitSteerRead")(function* (
      input: SteerInput,
    ) {
      const itemId = IdAllocator.derive.userTurnItem({ messageId: input.messageId });
      const reached = yield* awaitThreadState(
        input.threadId,
        steeredItem(input).pipe(
          Effect.map((item) =>
            item?.status === "completed" ? Option.some(undefined) : Option.none(),
          ),
        ),
        (event) =>
          isCompletedSteerEvent(event, itemId) ? Effect.succeedSome(undefined) : Effect.succeedNone,
      );
      if (Option.isNone(reached)) return yield* Effect.never;
    });

    const awaitSteerReadOrOver = Effect.fn("ProviderTurnControlService.awaitSteerReadOrOver")(
      function* (input: SteerInput) {
        const itemId = IdAllocator.derive.userTurnItem({ messageId: input.messageId });
        const checkOver = projections
          .getProviderControlContext(input.threadId, input)
          .pipe(
            Effect.map((context): Option.Option<"read" | "over"> =>
              steeredTurn(context) === "over" ? Option.some("over") : Option.none(),
            ),
          );
        const reached = yield* awaitThreadState(
          input.threadId,
          steeredItem(input).pipe(
            Effect.flatMap((item) =>
              item?.status === "completed"
                ? Effect.succeedSome<"read" | "over">("read")
                : checkOver,
            ),
          ),
          (event) =>
            isCompletedSteerEvent(event, itemId)
              ? Effect.succeedSome<"read" | "over">("read")
              : isTurnEvent(event)
                ? checkOver
                : Effect.succeedNone,
        );
        return Option.getOrElse(reached, () => "over" as const);
      },
    );

    const settleAnswer = Effect.fn("ProviderTurnControlService.settleAnswer")(function* (
      input: SteerInput,
      answer: SteerAnswer,
      late = false,
    ) {
      const item = yield* steeredItem(input);
      // It was dropped, or offered again, while the turn had it.
      if (item?.status === "cancelled" || item?.status === "interrupted") return "run-end-returns";
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const stopped = yield* stopDropsResult(context);
      return settleSteer({
        unread: item === null || item.status === "pending",
        answer: stopped && answer === "took" ? "declined" : answer,
        turn: stopped ? "over" : steeredTurn(context),
        late,
      });
    });

    /** Nothing reports later that the agent read this message, so taking it counts as reading it. */
    const markRead = Effect.fn("ProviderTurnControlService.markSteerRead")(
      function* (input: SteerInput) {
        const item = yield* steeredItem(input);
        if (item?.status !== "pending") return true;
        const now = yield* DateTime.now;
        const { committed } = yield* eventSink.writeIfTurnItemUnchanged({
          expected: item,
          events: [
            {
              id: EventId.make(`steer-read:${input.messageId}:${input.providerTurnId}`),
              type: "turn-item.updated",
              threadId: input.threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              occurredAt: now,
              payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
            },
          ],
        });
        return committed;
      },
      Effect.repeat({ until: (done) => done }),
      Effect.asVoid,
    );

    /** Gives the message to the turn, and returns whether a receipt says later that it was read. */
    const deliver = Effect.fn("ProviderTurnControlService.deliverSteer")(function* (
      input: SteerInput,
    ) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      if (yield* stopDropsResult(context)) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: "steer",
          providerTurnId: input.providerTurnId,
          cause: "The run was stopped before the steering message was delivered.",
        });
      }
      const steerModelSelections = [context.run?.modelSelection, input.modelSelection].filter(
        (selection) => selection !== undefined,
      );
      let resolvedSteerMessage = context.message;
      let audioPieces: LiveVoiceAudioPieces | undefined;
      if (resolvedSteerMessage !== undefined && steerModelSelections.length > 0) {
        const voiceResolution = yield* prepareVoiceMessageForDelivery({
          threadId: input.threadId,
          message: resolvedSteerMessage,
          modelSelections: steerModelSelections,
          providerRegistry,
          eventSink,
          projectionStore: projections,
          isActive: projections.getProviderControlContext(input.threadId, input).pipe(
            Effect.map(
              ({ run, providerTurn }) =>
                providerTurn?.status === "running" ||
                (run?.status === "running" && run.activeAttemptId === providerTurn?.runAttemptId),
            ),
            Effect.orElseSucceed(() => true),
          ),
          selectionCutter,
        });
        if (voiceResolution._tag === "failed") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            steerDeclined: true,
            cause: voiceResolution.error,
          });
        }
        // A cancelled wait means the turn ended; `load` below fails for it, which returns the message.
        if (voiceResolution._tag === "ready") {
          resolvedSteerMessage = voiceResolution.message;
          audioPieces = voiceResolution.audioPieces;
        }
      }
      const loaded = yield* load({ ...input, operation: "steer" });
      const { message: storedMessage, run } = loaded.context;
      const deliveryMessage = resolvedSteerMessage ?? storedMessage;
      if (deliveryMessage === undefined || run === undefined || Option.isNone(loaded.session)) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: "steer",
          providerTurnId: input.providerTurnId,
          cause: "The persisted steering message or target run is missing.",
        });
      }
      const message = withMessageReferences(deliveryMessage, loaded.session.value, false);
      const requeuedIfUnread = isLaunchCompletion(deliveryMessage);
      const appContext = yield* McpAppModelContext.forProvider(mcpAppModelContext, input.threadId);
      const steerInput = {
        threadId: input.threadId,
        runId: run.id,
        providerThread: loaded.providerThread,
        providerTurnId: loaded.providerTurn.id,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        ...(appContext.length === 0 ? {} : { appContext }),
        ...(requeuedIfUnread ? { requeuedIfUnread: true } : {}),
        placedAt: message.createdAt,
        message: {
          messageId: message.id,
          text: (() => {
            const projected = projectComposerContextForProvider({
              text: message.text,
              records: message.context?.records ?? [],
            });
            return withMessageSenderNote(
              message,
              isProviderCommand(message) ||
                (message.attachments.length === 0 && isSlashCommandMessage(message))
                ? projected
                : appendLiveVoicePromptContext(projected, message.context, message.id, audioPieces),
            );
          })(),
          attachments: message.attachments,
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: message.delegatedCompletion }),
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
      };
      // Re-check after async context loading so a receipt committed in the meantime skips sending.
      const settled = settledSteerOutcome(yield* steeredItem(input));
      if (settled !== undefined) {
        return { _tag: "settled", outcome: settled } as const;
      }
      yield* loaded.session.value.steerTurn(steerInput).pipe(
        Effect.catchTags({
          ProviderAdapterSteerDeclinedError: (cause) =>
            Effect.fail(
              new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                steerDeclined: true,
                cause,
              }),
            ),
        }),
      );
      return {
        _tag: "delivered",
        awaitsReceipt: awaitsReceipt(
          loaded.session.value.reportsSteerAcceptance === true ||
            (requeuedIfUnread && loaded.session.value.reportsLaunchNoticeReads === true),
        ),
      } as const;
    });

    return ProviderTurnControlServiceV2.of({
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.providerTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.providerTurn;
            yield* awaitSettled(input.threadId, {
              providerThreadId: input.providerThreadId,
              providerTurnId: input.providerTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          yield* loaded.session.value.interruptTurn({
            providerThread: loaded.providerThread,
            providerTurnId: loaded.providerTurn.id,
          });

          const settled = yield* awaitSettled(input.threadId, {
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            attemptId: input.interruptedAttemptId,
          }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          if (Option.isSome(settled)) return;
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            providerTurnId: input.providerTurnId,
            cause: `Provider turn ${input.providerTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          const settled = settledSteerOutcome(yield* steeredItem(input));
          if (settled !== undefined) return settled;
          const context = yield* projections.getProviderControlContext(input.threadId, input);
<<<<<<< 0188a8fe3d0a2c2a370e414c218fadcc9b73abd4
          const notification = context.message?.notification;
          if (
            notification?.source.kind === "delegated_task" &&
            notification.outcome === "updated" &&
            notification.source.taskIds.length > 0
          ) {
            const { subagents } = yield* projections.getThreadRecords(
              input.threadId,
              ["subagents"],
              { subagentIds: notification.source.taskIds },
            );
            const task = subagents[0];
            if (
              task !== undefined &&
              (["completed", "failed", "cancelled", "interrupted"].includes(task.status) ||
                (task.remoteChild?.pendingQuestionRequestIds !== undefined &&
                  !task.remoteChild.pendingQuestionRequestIds.some(
                    (requestId) =>
                      input.messageId === `${remoteQuestionMessagePrefix(task.id)}${requestId}`,
                  )))
            ) {
              return "run-end-returns";
            }
          }
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined && !(yield* isOwed(input, ownership))) {
            return "run-end-returns";
          }
          const answered = Effect.gen(function* () {
            const answer = yield* Effect.result(deliver(input));
            if (Result.isSuccess(answer) && answer.success._tag === "settled") {
              return answer.success.outcome;
            }
            const settlement = yield* settleAnswer(
              input,
              Result.isSuccess(answer)
                ? "took"
                : isProviderTurnControlError(answer.failure) &&
                    answer.failure.steerDeclined === true
                  ? "declined"
                  : "failed",
            );
            if (isSteerOutcome(settlement)) {
              const receiptFollows = Result.isSuccess(answer) && answer.success.awaitsReceipt;
              if (settlement === "taken" && !receiptFollows) yield* markRead(input);
              return settlement;
            }
            return yield* Result.isFailure(answer) ? Effect.fail(answer.failure) : Effect.never;
          });
          // An agent can confirm reading before answering, or end its turn and never answer, and
          // every later message waits for this one.
          const unanswered = awaitSteerReadOrOver(input).pipe(
            Effect.flatMap((reached) =>
              reached === "read"
                ? settleAnswer(input, "silent")
                : Effect.raceFirst(
                    awaitSteerRead(input).pipe(Effect.andThen(settleAnswer(input, "silent"))),
                    Effect.sleep(STEER_ANSWER_GRACE).pipe(
                      Effect.andThen(settleAnswer(input, "silent", true)),
                      Effect.tap((settlement) =>
                        isSteerOutcome(settlement)
                          ? Effect.logWarning("orchestration-v2.steer-unanswered", {
                              threadId: input.threadId,
                              messageId: input.messageId,
                              providerTurnId: input.providerTurnId,
                            })
                          : Effect.void,
                      ),
                    ),
                  ),
            ),
            Effect.repeat({ until: isSteerOutcome }),
          );
          return yield* Effect.raceFirst(answered, unanswered);
=======
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message: storedMessage, run } = loaded.context;
          if (storedMessage === undefined || run === undefined) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          const message = withMessageReferences(storedMessage, loaded.session.value, false);
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.threadId,
          );
          const steerText = withMessageSenderNote(
            message,
            projectComposerContextForProvider({
              text: message.text,
              records: message.context?.records ?? [],
            }),
          );
          const { captain } = yield* projections.getThread(input.threadId);
          const untoldMoves =
            captain == null ? [] : yield* readUntoldMoves(projections, input.threadId);
          const captainText =
            captain == null
              ? steerText
              : withUntoldMoves(
                  withCaptainNote(steerText, storedMessage, yield* readCaptainInstructions()),
                  untoldMoves,
                );
          yield* loaded.session.value
            .steerTurn({
              threadId: input.threadId,
              runId: run.id,
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              ...(isLaunchCompletion(storedMessage) ? { requeuedIfUnread: true } : {}),
              message: {
                messageId: message.id,
                text: captainText,
                attachments: message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.delegatedCompletion === undefined
                  ? {}
                  : { delegatedCompletion: message.delegatedCompletion }),
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
              },
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterSteerDeclinedError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isProviderTurnControlError(cause)) return yield* cause;
                  const current = yield* projections.getProviderControlContext(
                    input.threadId,
                    input,
                  );
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    turnCompleted: yield* steerMissedTurn(input.threadId, current),
                    cause,
                  });
                }),
              ),
            );
          if (untoldMoves.length === 0) return;
          // The message is out. Saying it twice is better than sending the message again.
          yield* markMovesTold(projections, storedMessage, untoldMoves).pipe(
            Effect.flatMap((events) =>
              events.length === 0 ? Effect.void : eventSink.write({ events }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record what a captain was told", {
                threadId: input.threadId,
                cause,
              }),
            ),
          );
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
