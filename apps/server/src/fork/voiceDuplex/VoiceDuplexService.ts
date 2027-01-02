import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  FAST_VOICE_RUNNER_ID,
  type LogicalRunnerId,
  type LogicalRunnerRole,
  PRIMARY_RUNNER_ID,
} from "@t3tools/contracts/fork/logicalSession";
import { SpokenCallError } from "@t3tools/contracts/fork/spokenCall";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  isVoiceFastThreadId,
  VOICE_FAST_ID_PREFIX,
  voiceFastMessageIdOf,
  voiceFastThreadIdOf,
  voiceParentThreadIdOf,
} from "@t3tools/contracts/fork/voiceDuplex";
import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import { splitSpokenCallSentences } from "@t3tools/shared/fork/spokenCallSentences";
import {
  formatVoiceDuplexUpdates,
  isSpokenVoiceCall,
} from "@t3tools/shared/fork/voiceDuplexPrompt";
import {
  resolveVoiceDuplexFastModel,
  voiceDuplexEnabled,
} from "@t3tools/shared/fork/voiceDuplexSettings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeLogicalSessionStore } from "../logicalSession/LogicalSessionStore.ts";
import { startLogicalSessionLifecycle } from "../logicalSession/logicalSessionLifecycle.ts";
import { makeLogicalSessionSpeakingPolicyHandler } from "../logicalSession/logicalSessionSpeakingPolicy.ts";
import * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import {
  draftVoiceContext,
  fastVoiceContext,
  heardOf,
  slowVoiceContext,
  typedContextWithUpdates,
  updatesThatFit,
  withoutVoiceDuplex,
} from "./voiceDuplexContext.ts";
import { makeVoiceFastCompaction } from "./voiceFastCompaction.ts";
import { makeVoiceSpeechItems } from "./voiceSpeechItem.ts";

/** A thread cannot be forked until its worktree is ready, nor a turn cut off until it has started. */
const FAST_RETRY = { times: 240, schedule: Schedule.spaced("250 millis") };
const FAST_REPLY_TIMEOUT_MS = 600_000;

export interface VoiceDuplexMessage {
  readonly threadId: ThreadId;
  /** Known only when the message creates the thread. */
  readonly projectId?: ProjectId | undefined;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

interface PreparedMessage {
  readonly context: OrchestrationMessageContext | undefined;
  /** Run once the thread's own agent has the message. */
  readonly accepted: Effect.Effect<void>;
}

interface SpeechInput {
  /** The thread whose agent speaks: the user's own, or its hidden fast one. */
  readonly callerThreadId: ThreadId;
  readonly text: string;
  readonly afterMessageId: MessageId;
}

type SpeechResult = Effect.Effect<SpokenCallService.SpokenCallSpeakResult, SpokenCallError>;

export class VoiceDuplexService extends Context.Service<
  VoiceDuplexService,
  {
    readonly prepare: (message: VoiceDuplexMessage) => Effect.Effect<PreparedMessage>;
    readonly speak: (input: SpeechInput) => SpeechResult;
    readonly releaseDraft: (
      input: Omit<SpeechInput, "text"> & { readonly draftId: string },
    ) => SpeechResult;
    readonly shareNotes: (input: {
      readonly callerThreadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<void, SpokenCallError>;
  }
>()("t3/fork/voiceDuplex/VoiceDuplexService") {}

const unavailable = (cause: unknown) =>
  new SpokenCallError({
    code: "unavailable",
    message: "Could not check what was already said. Nothing reached the user.",
    cause,
  });

const shownInFull = (text: string): SpokenCallService.SpokenCallSpeakResult => {
  const totalSentences = Math.max(1, splitSpokenCallSentences(text).length);
  return {
    spokenMessage: {
      status: "completed",
      text,
      heardCount: totalSentences,
      totalSentences,
      cutoffCharIndex: text.length,
    },
    message: "Shown to the user. Do not repeat this text in your plain reply.",
  };
};

const logFailure = <E>(threadId: ThreadId, effect: Effect.Effect<void, E>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not reach a voice agent", { threadId, cause }),
    ),
  );

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const spokenCall = yield* SpokenCallService.SpokenCallService;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* makeLogicalSessionStore;
  const speechItem = yield* makeVoiceSpeechItems;
  const compaction = yield* makeVoiceFastCompaction;
  const scope = yield* Effect.scope;
  /** Everything said to the user in one thread passes here one at a time. */
  const gate = yield* KeyedLock.make<ThreadId>();
  const relays = yield* KeyedLock.makeRunner<ThreadId>();
  const activeCancelsByThread = new Map<ThreadId, Set<Deferred.Deferred<void>>>();

  const registerCancel = (threadId: ThreadId, cancelled: Deferred.Deferred<void>) => {
    const set = activeCancelsByThread.get(threadId) ?? new Set();
    set.add(cancelled);
    activeCancelsByThread.set(threadId, set);
  };

  const unregisterCancel = (threadId: ThreadId, cancelled: Deferred.Deferred<void>) => {
    const set = activeCancelsByThread.get(threadId);
    if (set === undefined) return;
    set.delete(cancelled);
    if (set.size === 0) activeCancelsByThread.delete(threadId);
  };

  const cancelActivePlayback = (threadId: ThreadId) => {
    const set = activeCancelsByThread.get(threadId);
    if (set === undefined) return Effect.void;
    return Effect.forEach(
      [...set],
      (deferred) => Deferred.succeed(deferred, undefined).pipe(Effect.ignore),
      { discard: true },
    );
  };

  const fastModelFor = Effect.fn("VoiceDuplexService.fastModelFor")(function* (
    voice: LiveVoiceContextPayload,
    projectId: ProjectId,
  ) {
    const settings = yield* serverSettings.getSettings;
    if (!voiceDuplexEnabled(settings, voice)) return null;
    return resolveVoiceDuplexFastModel(settings, yield* providerRegistry.getProviders, projectId);
  });

  const ensureFastThread = Effect.fn("VoiceDuplexService.ensureFastThread")(function* (
    threadId: ThreadId,
  ) {
    const targetThreadId = voiceFastThreadIdOf(threadId);
    const existing = yield* threads.getThreadShell(targetThreadId);
    if (existing?.lineage.sideChat === true && existing.lineage.parentThreadId === threadId) return;
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`voice-fast-fork:${yield* random.uuidV4()}`),
      sourceThreadId: threadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "system",
      creationSource: "server",
    });
  });

  /** The slow agent leaves the first answer to the fast one, so it must hear when none will come. */
  const tellSlow = Effect.fn("VoiceDuplexService.tellSlow")(function* ({
    threadId,
    messageId,
  }: VoiceDuplexMessage) {
    if ((yield* spokenCall.latestUserMessageId(threadId)) !== messageId) return;
    const id = MessageId.make(`voice-fallback:${yield* random.uuidV4()}`);
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: silentTriggerMessageId(id),
      text: "The quicker voice agent failed and will not answer the user's last message. Unless you already have, answer it yourself.",
      attachments: [],
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
      createdBy: "system",
      creationSource: "server",
    });
  });

  const watchFast = Effect.fn("VoiceDuplexService.watchFast")(function* (
    message: VoiceDuplexMessage,
    projectId: ProjectId,
  ) {
    const threadId = voiceFastThreadIdOf(message.threadId);
    const runId = yield* store.messageRun(voiceFastMessageIdOf(message.messageId));
    const { run } = yield* threads.waitForThread({
      projectId,
      threadId,
      ...(runId === undefined ? {} : { runId }),
      timeoutMs: FAST_REPLY_TIMEOUT_MS,
    });
    if (run?.status === "failed") yield* tellSlow(message);
    if (run?.status === "completed") yield* compaction.afterRun({ projectId, threadId, run });
  });

  const relayToFast = Effect.fn("VoiceDuplexService.relayToFast")(function* (input: {
    readonly message: VoiceDuplexMessage;
    readonly projectId: ProjectId;
    readonly context: OrchestrationMessageContext;
    readonly voice: LiveVoiceContextPayload;
    readonly modelSelection: ModelSelection;
    readonly expectedGeneration: number;
  }) {
    const { message, projectId, context, voice, modelSelection, expectedGeneration } = input;
    if ((yield* store.ensureGeneration(message.threadId)) !== expectedGeneration) return false;
    const threadId = voiceFastThreadIdOf(message.threadId);
    yield* ensureFastThread(message.threadId);
    if ((yield* store.ensureGeneration(message.threadId)) !== expectedGeneration) return false;
    const existingFast = yield* store.getRunner(message.threadId, FAST_VOICE_RUNNER_ID);
    const resetAfterRollback = existingFast?.status === "retired";
    const replaced = resetAfterRollback
      ? undefined
      : yield* compaction.replacedSession({ projectId, threadId });
    const pending = yield* store.undelivered(message.threadId, FAST_VOICE_RUNNER_ID);
    const unread = updatesThatFit(pending.updates, replaced?.updates);
    const activity = yield* store.activitySince({
      threadId: message.threadId,
      physicalThreadId: threadId,
      messageId: message.messageId,
      heardMessageIdPrefix: VOICE_FAST_ID_PREFIX,
      fromStart: resetAfterRollback,
    });
    if ((yield* store.ensureGeneration(message.threadId)) !== expectedGeneration) return false;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`voice-fast:${yield* random.uuidV4()}`),
      threadId,
      messageId: voiceFastMessageIdOf(message.messageId),
      text: message.text,
      attachments: [...(replaced?.attachments ?? []), ...message.attachments],
      ...(replaced === undefined && !resetAfterRollback ? {} : { freshContext: true }),
      context: fastVoiceContext(context, voice, {
        latestUserMessageId: message.messageId,
        updates: [
          ...(replaced?.updates ?? []),
          ...unread.map(({ update }) => update),
          ...(activity === undefined ? [] : [{ kind: "activity" as const, text: activity }]),
        ],
      }),
      modelSelection,
      deliveryIntent: isSpokenVoiceCall(voice) ? "restart" : "auto",
      dispatchMode: { type: "start_immediately" },
      createdBy: message.createdBy,
      creationSource: message.creationSource,
    });
    yield* store.activateRunner({
      threadId: message.threadId,
      runnerId: FAST_VOICE_RUNNER_ID,
      role: "fast",
      physicalThreadId: threadId,
    });
    yield* store.recordMessageDelivery({
      threadId: message.threadId,
      runnerId: FAST_VOICE_RUNNER_ID,
      messageId: message.messageId,
      updates: unread,
      snapshotSeq: pending.throughSeq,
      truncated: unread.length < pending.updates.length,
    });
    return true;
  });

  const inOrder = <E>(threadId: ThreadId, relay: Effect.Effect<void, E>) =>
    relays.run(threadId, logFailure(threadId, relay));

  const prepareOrFail = Effect.fn("VoiceDuplexService.prepare")(function* (
    message: VoiceDuplexMessage,
  ) {
    const { threadId } = message;
    const context = withoutVoiceDuplex(message.context);
    const single: PreparedMessage = { context, accepted: Effect.void };
    if (isVoiceFastThreadId(threadId)) return single;
    // A replayed command has both agents' copies already.
    if ((yield* threads.getMessagesById(threadId, [message.messageId])).size > 0) return single;

    const voice = extractLiveVoiceContext(context);
    const existingPrimary = yield* store.getRunner(threadId, PRIMARY_RUNNER_ID);
    const readPrimaryUnread = Effect.gen(function* () {
      const pending = yield* store.undelivered(threadId, PRIMARY_RUNNER_ID);
      const unread = updatesThatFit(pending.updates);
      const markRead = store
        .recordMessageDelivery({
          threadId,
          runnerId: PRIMARY_RUNNER_ID,
          messageId: message.messageId,
          updates: unread,
          snapshotSeq: pending.throughSeq,
          truncated: unread.length < pending.updates.length,
        })
        .pipe(Effect.ignore({ log: "Warn" }));
      return { updates: unread.map(({ update }) => update), markRead };
    });

    if (context === undefined || voice === null) {
      if (existingPrimary === undefined) return single;
      const { updates, markRead } = yield* readPrimaryUnread;
      return updates.length === 0
        ? single
        : { context: typedContextWithUpdates(context, updates), accepted: markRead };
    }

    let projectId = message.projectId;
    if (projectId === undefined) {
      const thread = yield* threads.getThreadShell(threadId);
      if (thread === null || thread.lineage.sideChat === true || isDelegatedAppThread(thread)) {
        return single;
      }
      projectId = thread.projectId;
    }
    const modelSelection = yield* fastModelFor(voice, projectId);
    if (modelSelection === null) return single;
    const primary = yield* store.activateRunner({
      threadId,
      runnerId: PRIMARY_RUNNER_ID,
      role: "primary",
      physicalThreadId: threadId,
    });
    const { updates, markRead } = yield* readPrimaryUnread;
    return {
      context: slowVoiceContext(context, voice, updates),
      accepted: Effect.andThen(
        markRead,
        inOrder(
          threadId,
          relayToFast({
            message,
            projectId,
            context,
            voice,
            modelSelection,
            expectedGeneration: primary.generation,
          }).pipe(
            Effect.retry(FAST_RETRY),
            Effect.tapCause(() => tellSlow(message)),
            Effect.flatMap((relayed) =>
              relayed
                ? logFailure(threadId, watchFast(message, projectId)).pipe(Effect.forkIn(scope))
                : Effect.void,
            ),
            Effect.asVoid,
          ),
        ),
      ),
    };
  });

  const prepare: VoiceDuplexService["Service"]["prepare"] = (message) =>
    prepareOrFail(message).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("One voice agent answers, because the fast one could not start", {
          threadId: message.threadId,
          cause,
        }).pipe(Effect.as({ context: withoutVoiceDuplex(message.context), accepted: Effect.void })),
      ),
    );

  /** Gives the fast agent text that the user's speech kept from being said. */
  const handToFast = Effect.fn("VoiceDuplexService.handToFast")(function* (
    threadId: ThreadId,
    text: string,
    voice: LiveVoiceContextPayload | null,
  ) {
    const draft = yield* store.addHandoff({
      threadId,
      authorRunnerId: PRIMARY_RUNNER_ID,
      targetRunnerId: FAST_VOICE_RUNNER_ID,
      kind: "draft",
      text,
    });
    const id = `voice-draft:${yield* random.uuidV4()}`;
    yield* inOrder(
      threadId,
      Effect.gen(function* () {
        const fastThreadId = voiceFastThreadIdOf(threadId);
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: fastThreadId,
          messageId: MessageId.make(id),
          text: "The other agent has a draft for the user.",
          attachments: [],
          context: draftVoiceContext(voice, draft.update),
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        });
        yield* store.markHandoffsDelivered([draft]);
      }),
    );
  });

  const deliver = Effect.fn("VoiceDuplexService.deliver")(function* (input: {
    readonly threadId: ThreadId;
    readonly runnerId: LogicalRunnerId;
    readonly role: LogicalRunnerRole;
    readonly physicalThreadId: ThreadId;
    readonly expectedGeneration: number;
    readonly expectedResetGeneration: number;
    readonly text: string;
    readonly afterMessageId: MessageId;
    readonly voice: LiveVoiceContextPayload | null;
    readonly cancelled: Deferred.Deferred<void>;
  }) {
    const {
      threadId,
      runnerId,
      role,
      physicalThreadId,
      expectedGeneration,
      expectedResetGeneration,
      afterMessageId,
      voice,
      cancelled,
    } = input;
    const text = input.text.trim();
    if (yield* Deferred.isDone(cancelled)) return yield* Effect.interrupt;

    registerCancel(threadId, cancelled);
    return yield* Effect.gen(function* () {
      const currentGeneration = yield* store
        .ensureGeneration(threadId)
        .pipe(Effect.mapError(unavailable));
      const runner = yield* store.getRunner(threadId, runnerId).pipe(Effect.mapError(unavailable));
      if (
        currentGeneration !== expectedGeneration ||
        (runner !== undefined &&
          (runner.status !== "active" || runner.generation < currentGeneration))
      ) {
        return yield* new SpokenCallError({
          code: "stale_generation",
          message:
            "Speech blocked: this session was stopped or rolled back. Nothing reached the user.",
        });
      }
      if (runner === undefined) {
        yield* store
          .activateRunner({ threadId, runnerId, role, physicalThreadId })
          .pipe(Effect.mapError(unavailable));
      }

      const gateOnUserSpeech =
        voice === null || voice.surface === "typed" || isSpokenVoiceCall(voice);

      const blockedByUser = (error: SpokenCallError) =>
        role !== "primary"
          ? Effect.fail(error)
          : handToFast(threadId, text, voice).pipe(
              Effect.mapError(unavailable),
              Effect.andThen(
                new SpokenCallError({
                  code: error.code,
                  message:
                    "Speech blocked: the user spoke. Nothing reached them. The other agent now has your text and decides whether to deliver it, so do not send it again. Read the user's message, or end your turn and wait for it.",
                }),
              ),
            );

      if (gateOnUserSpeech) {
        const latest = yield* spokenCall.latestUserMessageId(threadId);
        if (latest === undefined || latest !== afterMessageId) {
          return yield* blockedByUser(
            new SpokenCallError({
              code: "unread_user_message",
              message:
                "Speech blocked: a newer user message arrived. Nothing reached the user. Read it, or end your turn and wait for it.",
            }),
          );
        }
      }

      const unread = yield* store
        .unreadSpeech(threadId, runnerId, afterMessageId)
        .pipe(Effect.mapError(unavailable));
      if (unread.length > 0) {
        yield* store
          .acknowledgeSpeech(threadId, runnerId, unread)
          .pipe(Effect.mapError(unavailable));
        return yield* new SpokenCallError({
          code: "unread_agent_speech",
          message: [
            "Speech blocked: something was said that you had not read. Nothing reached the user.",
            formatVoiceDuplexUpdates(unread.map(({ update }) => update)),
            "Reply again only if you still have something to add.",
          ].join("\n"),
        });
      }

      if (
        (yield* Deferred.isDone(cancelled)) ||
        (yield* store.ensureGeneration(threadId).pipe(Effect.mapError(unavailable))) !==
          expectedGeneration
      ) {
        return yield* new SpokenCallError({
          code: "stale_generation",
          message:
            "Speech blocked: this session was stopped or rolled back. Nothing reached the user.",
        });
      }

      const item =
        role !== "primary"
          ? yield* speechItem({
              threadId,
              answers: afterMessageId,
              speechId: yield* random.uuidV4(),
              text,
            })
          : undefined;
      const isSpoken = voice?.replyMode === "spoken";
      const result = isSpoken
        ? yield* spokenCall
            .speak({
              threadId,
              text,
              afterMessageId,
              gateOnUserSpeech,
              started: item?.write({ status: "running" }),
              cancelled: Deferred.await(cancelled),
            })
            .pipe(
              Effect.tapError((error) =>
                error.code === "playback_error" && item !== undefined
                  ? item.write({ status: "failed" })
                  : Effect.void,
              ),
              Effect.catchIf(
                ({ code }) => code === "user_speaking" || code === "unread_user_message",
                blockedByUser,
              ),
            )
        : shownInFull(text);

      const post = yield* store.ensureVersions(threadId).pipe(Effect.mapError(unavailable));
      const keepHeardAfterStop =
        isSpoken &&
        result.spokenMessage.heardCount > 0 &&
        post.resetGeneration === expectedResetGeneration;
      if (post.generation !== expectedGeneration && !keepHeardAfterStop) {
        yield* item?.write({ status: "failed" }) ?? Effect.void;
        return yield* new SpokenCallError({
          code: "stale_generation",
          message: "Speech cancelled: this session was stopped or rolled back.",
        });
      }

      const wasCancelled = yield* Deferred.isDone(cancelled);
      const heard = heardOf(result.spokenMessage);
      if (result.spokenMessage.heardCount > 0) {
        const recorded = yield* store
          .recordSpeech({
            threadId,
            authorRunnerId: runnerId,
            text,
            heard,
            selfUnseen: wasCancelled,
            expectedResetGeneration,
          })
          .pipe(Effect.mapError(unavailable));
        if (recorded === null) {
          yield* item?.write({ status: "failed" }) ?? Effect.void;
          return yield* new SpokenCallError({
            code: "stale_generation",
            message: "Speech cancelled: this session was stopped or rolled back.",
          });
        }
        yield* item?.write({ status: "completed", output: result }) ?? Effect.void;
      } else {
        yield* item?.write({ status: "completed", output: result }) ?? Effect.void;
        if (role === "primary" && result.spokenMessage.interruptReason === "barge_in") {
          yield* handToFast(threadId, text, voice);
        }
        if (wasCancelled) {
          // A call that ended with its agent's turn returned nothing, so the next message tells the agent.
          yield* store.addHandoff({
            threadId,
            authorRunnerId: runnerId,
            targetRunnerId: runnerId,
            kind: "speech",
            text,
            heard,
          });
        }
      }
      return result;
    }).pipe(Effect.ensuring(Effect.sync(() => unregisterCancel(threadId, cancelled))));
  });

  const resolveCaller = Effect.fn("VoiceDuplexService.resolveCaller")(function* (
    callerThreadId: ThreadId,
  ) {
    const registered = yield* store.resolveRunnerByPhysicalThread(callerThreadId);
    if (registered !== undefined) {
      return {
        threadId: registered.threadId,
        runnerId: registered.runnerId,
        role: registered.role,
      };
    }
    const parentThreadId = voiceParentThreadIdOf(callerThreadId);
    if (parentThreadId !== undefined) {
      return {
        threadId: parentThreadId,
        runnerId: FAST_VOICE_RUNNER_ID,
        role: "fast" as const,
      };
    }
    return {
      threadId: callerThreadId,
      runnerId: PRIMARY_RUNNER_ID,
      role: "primary" as const,
    };
  });

  const speak: VoiceDuplexService["Service"]["speak"] = Effect.fn("VoiceDuplexService.speak")(
    function* ({ callerThreadId, text, afterMessageId }) {
      const resolved = yield* resolveCaller(callerThreadId).pipe(Effect.mapError(unavailable));
      const { threadId } = resolved;
      const message = yield* threads.getMessagesById(threadId, [afterMessageId]).pipe(
        Effect.map((messages) => messages.get(afterMessageId)),
        Effect.mapError(unavailable),
      );
      const voice = extractLiveVoiceContext(message?.context);
      if (resolved.role === "primary" && voice?.duplex === undefined) {
        return yield* spokenCall.speak({
          threadId,
          text,
          afterMessageId,
          ...(voice?.surface === "meeting" ? { gateOnUserSpeech: false } : {}),
        });
      }
      const { generation: expectedGeneration, resetGeneration: expectedResetGeneration } =
        yield* store.ensureVersions(threadId).pipe(Effect.mapError(unavailable));
      const cancelled = yield* Deferred.make<void>();
      const playback = yield* gate
        .withLock(
          threadId,
          deliver({
            threadId,
            runnerId: resolved.runnerId,
            role: resolved.role,
            physicalThreadId: callerThreadId,
            expectedGeneration,
            expectedResetGeneration,
            text,
            afterMessageId,
            voice,
            cancelled,
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SpokenCallError" ? error : unavailable(error),
          ),
          Effect.forkIn(scope),
        );
      return yield* Fiber.join(playback).pipe(
        Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
      );
    },
  );

  const releaseDraft: VoiceDuplexService["Service"]["releaseDraft"] = Effect.fn(
    "VoiceDuplexService.releaseDraft",
  )(function* ({ callerThreadId, draftId, afterMessageId }) {
    const resolved = yield* resolveCaller(callerThreadId).pipe(Effect.mapError(unavailable));
    const text =
      resolved.role === "primary"
        ? undefined
        : yield* store
            .draftText(resolved.threadId, resolved.runnerId, draftId)
            .pipe(Effect.mapError(unavailable));
    if (text === undefined) {
      return yield* new SpokenCallError({
        code: "empty_text",
        message: "There is no draft with this ID. Nothing reached the user.",
      });
    }
    return yield* speak({ callerThreadId, text, afterMessageId });
  });

  const shareNotes: VoiceDuplexService["Service"]["shareNotes"] = Effect.fn(
    "VoiceDuplexService.shareNotes",
  )(function* ({ callerThreadId, text }) {
    const resolved = yield* resolveCaller(callerThreadId).pipe(Effect.mapError(unavailable));
    yield* store
      .addHandoff({
        threadId: resolved.threadId,
        authorRunnerId: resolved.runnerId,
        targetRunnerId: FAST_VOICE_RUNNER_ID,
        kind: "notes",
        text,
      })
      .pipe(Effect.mapError(unavailable), Effect.asVoid);
  });

  const onRunCompleted = makeLogicalSessionSpeakingPolicyHandler({
    store,
    projections,
    threads,
    random,
    speak,
  });

  yield* startLogicalSessionLifecycle({
    store,
    threads,
    random,
    onSessionInterrupted: cancelActivePlayback,
    onRunnerReset: (physicalThreadId) => {
      compaction.clear(physicalThreadId);
    },
    onRunCompleted,
  });

  return VoiceDuplexService.of({ prepare, speak, releaseDraft, shareNotes });
});

export const layer = Layer.effect(VoiceDuplexService, make);
