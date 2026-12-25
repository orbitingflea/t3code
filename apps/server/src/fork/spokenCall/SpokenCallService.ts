import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SPOKEN_CALL_WS_METHODS,
  SpokenCallError,
  SpokenCallUtteranceId,
  type SpokenCallAck,
  type SpokenCallClientId,
  type SpokenCallInterruptReason,
  type SpokenCallMessageResult,
  type SpokenCallPlaybackOutcome,
  type SpokenCallReportClientStateInput,
  type SpokenCallReportPlaybackInput,
  type SpokenCallStreamEvent,
  type SpokenCallSubscribeInput,
} from "@t3tools/contracts/fork/spokenCall";
import {
  isSilentTriggerMessageId,
  SILENT_TRIGGER_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts/fork/threadSendOptions";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  resolveSpokenCallCutoff,
  splitSpokenCallSentences,
} from "@t3tools/shared/fork/spokenCallSentences";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

const DEFAULT_PLAYBACK_TIMEOUT_MS = 5 * 60 * 1000;

interface PlaybackResolution {
  readonly outcome: SpokenCallPlaybackOutcome;
  readonly spokenSentenceCount: number;
  readonly interruptReason?: SpokenCallInterruptReason | undefined;
  readonly error?: string | undefined;
}

interface ActiveSubscriber {
  readonly clientId: SpokenCallClientId;
  readonly queue: Queue.Queue<SpokenCallStreamEvent, Cause.Done>;
  userSpeaking: boolean;
}

interface PendingUtterance {
  readonly utteranceId: SpokenCallUtteranceId;
  readonly threadId: ThreadId;
  readonly subscriber: ActiveSubscriber;
  readonly deferred: Deferred.Deferred<PlaybackResolution>;
}

export interface SpokenCallSpeakInput {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly afterMessageId: MessageId;
}

export interface SpokenCallSpeakResult {
  readonly spokenMessage: SpokenCallMessageResult;
  readonly message: string;
}

export interface SpokenCallServiceShape {
  readonly subscribe: (
    input: SpokenCallSubscribeInput,
  ) => Stream.Stream<SpokenCallStreamEvent, SpokenCallError>;
  readonly reportClientState: (
    input: SpokenCallReportClientStateInput,
  ) => Effect.Effect<SpokenCallAck, SpokenCallError>;
  readonly reportPlayback: (
    input: SpokenCallReportPlaybackInput,
  ) => Effect.Effect<SpokenCallAck, SpokenCallError>;
  readonly speak: (
    input: SpokenCallSpeakInput,
  ) => Effect.Effect<SpokenCallSpeakResult, SpokenCallError>;
}

export class SpokenCallService extends Context.Service<SpokenCallService, SpokenCallServiceShape>()(
  "t3/fork/spokenCall/SpokenCallService",
) {}

export interface MakeSpokenCallServiceOptions {
  readonly playbackTimeoutMs?: number | undefined;
  readonly resolveLatestUserMessageId?: (
    threadId: ThreadId,
  ) => Effect.Effect<MessageId | undefined, SpokenCallError>;
}

type SpokenCallMessageCandidate = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "role"
  | "createdBy"
  | "createdAt"
  | "scheduledTaskId"
  | "notification"
  | "delegatedCompletion"
>;

function isHumanUserMessage(message: SpokenCallMessageCandidate): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    !isSilentTriggerMessageId(message.id)
  );
}

export function selectLatestHumanUserMessageId(
  messages: ReadonlyArray<SpokenCallMessageCandidate>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "status">> = [],
): MessageId | undefined {
  const cancelledOnlyMessageIds = new Set<MessageId>();
  const activeOrDeliveredMessageIds = new Set<MessageId>();
  for (const run of runs) {
    if (run.status === "cancelled") {
      cancelledOnlyMessageIds.add(run.userMessageId);
    } else {
      activeOrDeliveredMessageIds.add(run.userMessageId);
    }
  }
  let latestId: MessageId | undefined;
  let latestEpoch = Number.NEGATIVE_INFINITY;
  for (const message of messages) {
    if (!isHumanUserMessage(message)) continue;
    if (cancelledOnlyMessageIds.has(message.id) && !activeOrDeliveredMessageIds.has(message.id)) {
      continue;
    }
    const epoch = DateTime.toEpochMillis(message.createdAt);
    if (epoch >= latestEpoch) {
      latestEpoch = epoch;
      latestId = message.id;
    }
  }
  return latestId;
}

function excerptSentence(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= 120) return compact;
  return `${compact.slice(0, 119)}…`;
}

function formatSpokenSummary(input: {
  readonly status: "completed" | "interrupted";
  readonly heardCount: number;
  readonly totalSentences: number;
  readonly sentences: ReadonlyArray<string>;
  readonly interruptReason?: SpokenCallInterruptReason | undefined;
}): string {
  const { status, heardCount, totalSentences, sentences, interruptReason } = input;
  if (status === "completed") {
    return `Spoken aloud in full (${totalSentences} ${totalSentences === 1 ? "sentence" : "sentences"}). Do not repeat this text in your plain reply.`;
  }
  const waitDirective =
    interruptReason === "barge_in"
      ? " The user is speaking now; end your turn without calling voice_speak again and wait for their message."
      : "";
  if (heardCount === 0) {
    return `Interrupted before the user heard the first sentence.${waitDirective}`;
  }
  if (heardCount >= totalSentences) {
    return `The user heard all ${totalSentences} ${totalSentences === 1 ? "sentence" : "sentences"} before interrupting at the end.${waitDirective}`;
  }
  const lastHeard = excerptSentence(sentences[heardCount - 1]!);
  const firstUnheard = excerptSentence(sentences[heardCount]!);
  return `Interrupted after the user heard ${heardCount} of ${totalSentences} sentences (last heard: "${lastHeard}"; unheard from: "${firstUnheard}").${waitDirective}`;
}

const makeUnavailableLookupError = (cause?: unknown) =>
  new SpokenCallError({
    code: "unavailable",
    message: "Could not verify latest thread messages before speaking.",
    ...(cause === undefined ? {} : { cause }),
  });

const resolveLatestHumanUserMessageIdFromSql = Effect.fn(
  "SpokenCallService.resolveLatestHumanUserMessageIdFromSql",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const silentGlob = `${SILENT_TRIGGER_MESSAGE_ID_PREFIX}*`;
  const cancelledCte = sql`
    WITH cancelled_ids AS (
      SELECT DISTINCT json_extract(payload_json, '$.userMessageId') AS user_message_id
      FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_thread_status_idx
      WHERE thread_id = ${threadId} AND status = 'cancelled'
    )
  `;
  const eligibleHumanMessageWhere = sql`
    m.thread_id = ${threadId}
    AND m.role = 'user'
    AND NOT (m.message_id GLOB ${silentGlob})
    AND json_extract(m.payload_json, '$.createdBy') = 'user'
    AND json_type(m.payload_json, '$.scheduledTaskId') IS NULL
    AND json_type(m.payload_json, '$.notification') IS NULL
    AND json_type(m.payload_json, '$.delegatedCompletion') IS NULL
    AND (
      m.message_id NOT IN (
        SELECT user_message_id FROM cancelled_ids WHERE user_message_id IS NOT NULL
      )
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS r
        WHERE r.thread_id = ${threadId}
          AND r.status <> 'cancelled'
          AND json_extract(r.payload_json, '$.userMessageId') = m.message_id
      )
    )
  `;

  return yield* Effect.gen(function* () {
    const topRows = yield* sql<{
      readonly message_id: string | null;
      readonly created_at: string | null;
    }>`
      ${cancelledCte}
      SELECT msg.message_id, msg.created_at
      FROM orchestration_v2_projection_threads AS thread
      LEFT JOIN (
        SELECT m.message_id, m.created_at
        FROM orchestration_v2_projection_messages AS m
          INDEXED BY orchestration_v2_projection_messages_thread_created_idx
        WHERE ${eligibleHumanMessageWhere}
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 2
      ) AS msg ON 1 = 1
      WHERE thread.thread_id = ${threadId}
    `;

    const first = topRows[0];
    if (first === undefined) return yield* makeUnavailableLookupError();
    if (first.message_id === null || first.created_at === null) return undefined;
    const second = topRows[1];
    if (second === undefined || second.created_at !== first.created_at) {
      return MessageId.make(first.message_id);
    }

    // Same-millisecond tie: match ProjectionStore's sortMessagesByTurnItemOrder (ordinal, then id).
    // Migration 094 indexes this exact type list and json_valid predicate; unary + strips column
    // affinity on m.message_id so SQLite seeks (thread_id, <expr>) on the expression index.
    const tiedRows = yield* sql<{
      readonly message_id: string;
      readonly ordinal: number | null;
    }>`
      ${cancelledCte}
      SELECT
        m.message_id,
        (
          SELECT MIN(item.ordinal)
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          WHERE item.thread_id = ${threadId}
            AND item.type IN ('user_message', 'assistant_message')
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.messageId') = +m.message_id
        ) AS ordinal
      FROM orchestration_v2_projection_messages AS m
        INDEXED BY orchestration_v2_projection_messages_thread_created_idx
      WHERE ${eligibleHumanMessageWhere}
        AND m.created_at = ${first.created_at}
    `;
    if (tiedRows.length === 0) return MessageId.make(first.message_id);
    const ordered = [...tiedRows].sort((left, right) => {
      const leftOrdinal = left.ordinal ?? Number.MAX_SAFE_INTEGER;
      const rightOrdinal = right.ordinal ?? Number.MAX_SAFE_INTEGER;
      if (leftOrdinal !== rightOrdinal) return leftOrdinal - rightOrdinal;
      return left.message_id.localeCompare(right.message_id);
    });
    return MessageId.make(ordered[ordered.length - 1]!.message_id);
  }).pipe(NodeSqliteClient.readOnly, Effect.catchTags({ SqlError: makeUnavailableLookupError }));
});

const makeSpokenCallService = Effect.fn("SpokenCallService.make")(function* (
  options?: MakeSpokenCallServiceOptions,
) {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const playbackTimeoutMs = options?.playbackTimeoutMs ?? DEFAULT_PLAYBACK_TIMEOUT_MS;

  const subscribersByThread = new Map<ThreadId, ActiveSubscriber>();
  const pendingByUtterance = new Map<SpokenCallUtteranceId, PendingUtterance>();
  let nextUtteranceSeq = 0;

  const resolveLatestUserMessageId = (
    threadId: ThreadId,
  ): Effect.Effect<MessageId | undefined, SpokenCallError> => {
    if (options?.resolveLatestUserMessageId !== undefined) {
      return options.resolveLatestUserMessageId(threadId);
    }
    if (Option.isNone(sqlOption)) {
      return Effect.undefined;
    }
    return resolveLatestHumanUserMessageIdFromSql(sqlOption.value, threadId);
  };

  const cancelAndResolveSubscriberPending = (
    subscriber: ActiveSubscriber,
    resolution: PlaybackResolution,
  ) =>
    Effect.forEach(
      [...pendingByUtterance.values()].filter((entry) => entry.subscriber === subscriber),
      (entry) =>
        Effect.gen(function* () {
          pendingByUtterance.delete(entry.utteranceId);
          yield* Queue.offer(subscriber.queue, {
            type: "cancel",
            utteranceId: entry.utteranceId,
          });
          yield* Deferred.succeed(entry.deferred, resolution);
        }),
      { discard: true },
    );

  const subscribe: SpokenCallServiceShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<SpokenCallStreamEvent, Cause.Done>();
        const subscriber: ActiveSubscriber = {
          clientId: input.clientId,
          queue,
          userSpeaking: false,
        };

        const previous = subscribersByThread.get(input.threadId);
        if (previous !== undefined) {
          yield* cancelAndResolveSubscriberPending(previous, {
            outcome: "interrupted",
            spokenSentenceCount: 0,
            interruptReason: "superseded",
          });
          yield* Queue.end(previous.queue);
        }

        subscribersByThread.set(input.threadId, subscriber);
        yield* Queue.offer(queue, { type: "ready" });

        const cleanup = Effect.gen(function* () {
          if (subscribersByThread.get(input.threadId) === subscriber) {
            subscribersByThread.delete(input.threadId);
          }
          yield* cancelAndResolveSubscriberPending(subscriber, {
            outcome: "interrupted",
            spokenSentenceCount: 0,
            interruptReason: "hang_up",
          });
          yield* Queue.end(queue);
        });

        return Stream.fromQueue(queue).pipe(Stream.ensuring(cleanup));
      }),
    );

  const reportClientState = Effect.fn("SpokenCallService.reportClientState")(
    (input: SpokenCallReportClientStateInput) =>
      Effect.sync(() => {
        const subscriber = subscribersByThread.get(input.threadId);
        if (subscriber !== undefined && subscriber.clientId === input.clientId) {
          subscriber.userSpeaking = input.userSpeaking;
        }
        return { ok: true as const };
      }),
  );

  const reportPlayback = Effect.fn("SpokenCallService.reportPlayback")(function* (
    input: SpokenCallReportPlaybackInput,
  ) {
    const pending = pendingByUtterance.get(input.utteranceId);
    if (
      pending !== undefined &&
      pending.threadId === input.threadId &&
      pending.subscriber.clientId === input.clientId
    ) {
      pendingByUtterance.delete(input.utteranceId);
      yield* Deferred.succeed(pending.deferred, {
        outcome: input.outcome,
        spokenSentenceCount: input.spokenSentenceCount,
        ...(input.interruptReason === undefined ? {} : { interruptReason: input.interruptReason }),
        ...(input.error === undefined ? {} : { error: input.error }),
      });
    }
    return { ok: true as const };
  });

  const speak = Effect.fn("SpokenCallService.speak")(function* (input: SpokenCallSpeakInput) {
    const trimmedText = input.text.trim();
    const spans = splitSpokenCallSentences(trimmedText);
    if (spans.length === 0) {
      return yield* new SpokenCallError({
        code: "empty_text",
        message: "Speech text must contain at least one speakable sentence.",
      });
    }

    const subscriber = subscribersByThread.get(input.threadId);
    if (subscriber === undefined) {
      return yield* new SpokenCallError({
        code: "no_active_call",
        message: "No active live voice call is connected on this thread. Nothing was spoken.",
      });
    }

    const latestUserMessageId = yield* resolveLatestUserMessageId(input.threadId);
    if (latestUserMessageId === undefined || latestUserMessageId !== input.afterMessageId) {
      return yield* new SpokenCallError({
        code: "unread_user_message",
        message:
          "Speech blocked: a newer user message arrived or afterMessageId does not match the latest user message. Nothing was spoken aloud. Read the incoming user message before calling voice_speak again.",
      });
    }

    if (subscriber.userSpeaking) {
      return yield* new SpokenCallError({
        code: "user_speaking",
        message:
          "Speech blocked: the user is currently speaking. Nothing was spoken aloud. End your turn now without calling voice_speak again and wait for their message.",
      });
    }

    for (const entry of pendingByUtterance.values()) {
      if (entry.threadId === input.threadId) {
        return yield* new SpokenCallError({
          code: "already_speaking",
          message:
            "Another voice_speak call is already playing on this thread. Wait for it to finish before calling voice_speak again.",
        });
      }
    }

    const utteranceId = SpokenCallUtteranceId.make(`utt_${++nextUtteranceSeq}`);
    const deferred = yield* Deferred.make<PlaybackResolution>();
    const pending: PendingUtterance = {
      utteranceId,
      threadId: input.threadId,
      subscriber,
      deferred,
    };
    pendingByUtterance.set(utteranceId, pending);

    const sentenceTexts = spans.map((span) => span.text);
    const offered = yield* Queue.offer(subscriber.queue, {
      type: "play",
      utteranceId,
      text: trimmedText,
      sentences: sentenceTexts,
    });

    if (!offered) {
      pendingByUtterance.delete(utteranceId);
      return yield* new SpokenCallError({
        code: "no_active_call",
        message: "The live voice call disconnected before playback started. Nothing was spoken.",
      });
    }

    const cancelIfPending = Effect.gen(function* () {
      if (pendingByUtterance.delete(utteranceId)) {
        yield* Queue.offer(subscriber.queue, {
          type: "cancel",
          utteranceId,
        });
      }
    });

    const resolutionOption = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(Duration.millis(playbackTimeoutMs)),
      Effect.onInterrupt(() => cancelIfPending),
    );

    if (Option.isNone(resolutionOption)) {
      yield* cancelIfPending;
      return yield* new SpokenCallError({
        code: "playback_error",
        message: "Voice playback timed out without a status report from the client.",
      });
    }

    const resolution = resolutionOption.value;
    if (resolution.outcome === "error" && resolution.spokenSentenceCount === 0) {
      return yield* new SpokenCallError({
        code: "playback_error",
        message: resolution.error
          ? `Voice playback failed before audio started: ${resolution.error}`
          : "Voice playback failed before audio started.",
      });
    }

    const cutoff = resolveSpokenCallCutoff(
      trimmedText,
      spans,
      resolution.outcome === "completed" ? spans.length : resolution.spokenSentenceCount,
    );
    const status =
      resolution.outcome === "completed" ? ("completed" as const) : ("interrupted" as const);
    const spokenMessage: SpokenCallMessageResult = {
      status,
      text: trimmedText,
      heardCount: cutoff.heardCount,
      totalSentences: cutoff.totalSentences,
      cutoffCharIndex: cutoff.cutoffCharIndex,
      ...(resolution.interruptReason === undefined
        ? {}
        : { interruptReason: resolution.interruptReason }),
    };

    return {
      spokenMessage,
      message: formatSpokenSummary({
        status,
        heardCount: cutoff.heardCount,
        totalSentences: cutoff.totalSentences,
        sentences: sentenceTexts,
        interruptReason: resolution.interruptReason,
      }),
    };
  });

  return SpokenCallService.of({
    subscribe,
    reportClientState,
    reportPlayback,
    speak,
  });
});

export const layer = Layer.effect(SpokenCallService, makeSpokenCallService());

export const layerWithOptions = (options: MakeSpokenCallServiceOptions) =>
  Layer.effect(SpokenCallService, makeSpokenCallService(options));

const unavailableError = new SpokenCallError({
  code: "unavailable",
  message: "Spoken call service is unavailable.",
});

const failUnavailable = () => Effect.fail(unavailableError);

const unavailableService = SpokenCallService.of({
  subscribe: () => Stream.fail(unavailableError),
  reportClientState: failUnavailable,
  reportPlayback: failUnavailable,
  speak: failUnavailable,
});

export const orUnavailable: Effect.Effect<SpokenCallServiceShape> = Effect.serviceOption(
  SpokenCallService,
).pipe(Effect.map(Option.getOrElse(() => unavailableService)));

export const makeSpokenCallWsRpcHandlers = (spokenCall: SpokenCallServiceShape) => ({
  [SPOKEN_CALL_WS_METHODS.subscribe]: (input: SpokenCallSubscribeInput) =>
    spokenCall.subscribe(input),
  [SPOKEN_CALL_WS_METHODS.reportClientState]: (input: SpokenCallReportClientStateInput) =>
    spokenCall.reportClientState(input),
  [SPOKEN_CALL_WS_METHODS.reportPlayback]: (input: SpokenCallReportPlaybackInput) =>
    spokenCall.reportPlayback(input),
});
