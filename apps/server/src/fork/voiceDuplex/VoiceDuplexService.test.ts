import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { LogicalRunnerId } from "@t3tools/contracts/fork/logicalSession";
import {
  SpokenCallClientId,
  type SpokenCallInterruptReason,
  type SpokenCallStreamEvent,
} from "@t3tools/contracts/fork/spokenCall";
import { voiceFastMessageIdOf, voiceFastThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  createLiveVoiceContextRecord,
  extractLiveVoiceContext,
  speakingPolicyOfLiveVoice,
} from "@t3tools/shared/fork/liveVoicePrompt";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureLogicalSessionSchema,
  makeLogicalSessionStore,
} from "../logicalSession/LogicalSessionStore.ts";
import * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import { voiceProvidersLayer } from "../voiceTranscription/testFixture.ts";
import * as VoiceDuplexService from "./VoiceDuplexService.ts";

const THREAD = ThreadId.make("thread-1");
const SUBAGENT = ThreadId.make("thread-subagent");
const DELEGATED = ThreadId.make("thread-delegated");
const FAST = voiceFastThreadIdOf(THREAD);
const CLIENT = SpokenCallClientId.make("client-1");
const QUESTION = MessageId.make("question");

type Dispatched = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const voiceContext = (payload: LiveVoiceContextPayload): OrchestrationMessageContext => ({
  version: 1,
  records: [{ ...createLiveVoiceContextRecord(), payload }],
});

const spoken = voiceContext({ replyMode: "spoken" });

/** Both agents of one thread, with the user on a call and every message to the fast one recorded. */
const conversation = Effect.gen(function* () {
  const world = yield* World;
  const service = yield* VoiceDuplexService.VoiceDuplexService;
  const call = yield* SpokenCallService.SpokenCallService;
  const playback = yield* Queue.unbounded<SpokenCallStreamEvent>();
  yield* call.subscribe({ threadId: THREAD, clientId: CLIENT }).pipe(
    Stream.runForEach((event) => Queue.offer(playback, event)),
    Effect.forkScoped,
  );
  yield* Queue.take(playback);

  const send = Effect.fn("test.send")(function* (
    messageId: MessageId,
    context: OrchestrationMessageContext | undefined,
    attachments: ReadonlyArray<ChatAttachment> = [],
  ) {
    const prepared = yield* service.prepare({
      threadId: THREAD,
      messageId,
      commandId: CommandId.make(`command:${messageId}`),
      text: messageId,
      context,
      attachments,
      createdBy: "user",
      creationSource: "web",
    });
    if (!world.messages.has(messageId)) world.messages.set(messageId, prepared.context);
    world.latest = messageId;
    yield* prepared.accepted;
    return extractLiveVoiceContext(prepared.context);
  });

  const play = Effect.fn("test.play")(function* (
    heard: "all" | number,
    interruptReason: SpokenCallInterruptReason = "barge_in",
  ) {
    const event = yield* Queue.take(playback);
    if (event.type !== "play") return yield* Effect.die(`Expected speech, got ${event.type}`);
    yield* call.reportPlayback({
      threadId: THREAD,
      clientId: CLIENT,
      utteranceId: event.utteranceId,
      outcome: heard === "all" ? "completed" : "interrupted",
      ...(heard === "all" ? {} : { interruptReason }),
      spokenSentenceCount: heard === "all" ? event.sentences.length : heard,
    });
    return event.text;
  });

  const say = (callerThreadId: ThreadId, text: string, heard: "all" | number = "all") =>
    Effect.gen(function* () {
      const speech = yield* service
        .speak({ callerThreadId, text, afterMessageId: QUESTION })
        .pipe(Effect.forkChild);
      yield* play(heard);
      return yield* Fiber.join(speech);
    });

  return {
    world,
    service,
    call,
    playback,
    send,
    play,
    say,
    toFast: world.toFast,
    fast: Queue.take(world.toFast),
  };
});

class World extends Context.Service<
  World,
  {
    latest: MessageId | undefined;
    readonly messages: Map<MessageId, OrchestrationMessageContext | undefined>;
    readonly toFast: Queue.Queue<Dispatched>;
    readonly toSlow: Queue.Queue<Dispatched>;
    /** Commands to the fast agent still to refuse, as while its turn starts. */
    refusals: number;
    readonly refused: Set<CommandId>;
    fastRun: OrchestrationV2Run["status"];
    /** What the fast agent's thread holds, for a compaction to read. */
    runs: ReadonlyArray<OrchestrationV2Run>;
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    backgroundTasks: ReadonlyArray<{ readonly id: string }>;
    /** Commands to the copies that are compacted. */
    readonly toCopy: Queue.Queue<OrchestrationV2Command>;
    readonly forceStopped: Queue.Queue<ThreadId>;
    readonly domainEvents: Queue.Queue<OrchestrationV2DomainEvent>;
  }
>()("t3/fork/voiceDuplex/VoiceDuplexService.test/World") {}

const layerWorld = Layer.effect(
  World,
  Effect.gen(function* () {
    return {
      latest: undefined,
      messages: new Map(),
      toFast: yield* Queue.unbounded<Dispatched>(),
      toSlow: yield* Queue.unbounded<Dispatched>(),
      refusals: 0,
      refused: new Set(),
      fastRun: "completed",
      runs: [],
      turnItems: [],
      backgroundTasks: [],
      toCopy: yield* Queue.unbounded<OrchestrationV2Command>(),
      forceStopped: yield* Queue.unbounded<ThreadId>(),
      domainEvents: yield* Queue.unbounded<OrchestrationV2DomainEvent>(),
    };
  }),
);

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(
    World,
    (world) =>
      ({
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({
            id,
            projectId: ProjectId.make("project-1"),
            lineage:
              id === FAST
                ? { sideChat: true, parentThreadId: THREAD }
                : id === SUBAGENT
                  ? { relationshipToParent: "subagent", parentThreadId: THREAD }
                  : {},
            ...(id === DELEGATED
              ? { delegatedFrom: { environmentId: "env-1", threadId: THREAD } }
              : {}),
          }),
        getMessagesById: (_: ThreadId, ids: ReadonlyArray<MessageId>) =>
          Effect.sync(
            () =>
              new Map(
                ids
                  .filter((id) => world.messages.has(id))
                  .map((id) => [id, { id, context: world.messages.get(id) }]),
              ),
          ),
        waitForThread: () =>
          Effect.sync(() => ({ run: { ...world.runs.at(-1), status: world.fastRun } })),
        getProjectThreadRecords: ({ threadId }: { readonly threadId: ThreadId }) =>
          Effect.sync(() =>
            threadId === FAST
              ? {
                  providerThreads: [
                    {
                      id: "fast-session",
                      driver: "antigravity",
                      pendingBackgroundTasks: world.backgroundTasks,
                    },
                  ],
                  runs: world.runs,
                  turnItems: world.turnItems,
                }
              : {
                  providerThreads: [{ forkedFrom: { providerThreadId: "fast-session" } }],
                  turnItems: [{ type: "compaction", status: "completed", summary: "They met." }],
                },
          ),
        streamReactorEvents: () => Stream.fromQueue(world.domainEvents),
        forceStopThread: ({ threadId }: { readonly threadId: ThreadId }) =>
          Queue.offer(world.forceStopped, threadId).pipe(
            Effect.as({ outcome: "released", sharedWithThreadIds: [] }),
          ),
        dispatch: (command: OrchestrationV2Command) =>
          Effect.suspend((): Effect.Effect<unknown, string> => {
            if (
              command.type === "thread.fork" ||
              command.type === "thread.delete" ||
              command.type === "thread.stop"
            ) {
              return Queue.offer(world.toCopy, command);
            }
            if (command.type !== "message.dispatch") return Effect.die(command.type);
            if (!world.messages.has(command.messageId)) {
              world.messages.set(command.messageId, command.context);
            }
            if (command.threadId === THREAD) return Queue.offer(world.toSlow, command);
            if (command.threadId !== FAST) return Queue.offer(world.toCopy, command);
            if (world.refusals === 0 && !world.refused.has(command.commandId)) {
              return Queue.offer(world.toFast, command);
            }
            world.refusals -= 1;
            world.refused.add(command.commandId);
            return Effect.fail("The turn is starting.");
          }),
      }) as unknown as ThreadManagementService.ThreadManagementService["Service"],
  ),
);

const layerCall = Layer.unwrap(
  Effect.map(World, (world) =>
    SpokenCallService.layerWithOptions({
      resolveLatestUserMessageId: () => Effect.sync(() => world.latest),
    }),
  ),
);

const layer = (settings: Parameters<typeof voiceProvidersLayer>[1] = {}) =>
  VoiceDuplexService.layer.pipe(
    Layer.provideMerge(layerCall),
    Layer.provide([
      layerThreads,
      voiceProvidersLayer([{ transcribeVoice: () => Effect.die("unused") }], settings),
    ]),
    Layer.provideMerge(
      Layer.mergeAll(RuntimeLayer.layerEventSink, ProjectionStore.layer, IdAllocator.layer),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        layerWorld,
        SqlitePersistence.layerMemory,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-duplex-" }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** The user's question as an unread steer of the running run, with another run queued behind it. */
const unreadQuestion = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const running = makeRun(THREAD, RunId.make("run-running"), now, { status: "running" });
  const queued = makeRun(THREAD, RunId.make("run-queued"), now, { status: "queued", ordinal: 2 });
  const question = makeTurnItem(
    THREAD,
    IdAllocator.derive.userTurnItem({ messageId: QUESTION }),
    now,
    {
      type: "user_message",
      status: "pending",
      runId: running.id,
      messageId: QUESTION,
      inputIntent: "steer",
      text: "What broke?",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  );
  yield* eventSink.write({
    events: [
      threadCreatedEvent("thread", makeThread(THREAD, now)),
      runEvent("running", "run.created", running),
      runEvent("queued", "run.created", queued),
      messageUpdatedEvent(
        "message",
        makeMessage(THREAD, QUESTION, now, { role: "user", runId: running.id }),
      ),
      turnItemUpdatedEvent("question", question),
    ],
  });
  return {
    question,
    queued,
    work: eventSink.write({
      events: [
        turnItemUpdatedEvent(
          "work",
          makeDynamicToolItem(THREAD, TurnItemId.make("work"), now, { runId: running.id }),
        ),
      ],
    }),
    read: eventSink.write({
      events: [turnItemUpdatedEvent("read", { ...question, status: "completed" })],
      moveTurnItemToEnd: question.id,
    }),
    startsNextRun: eventSink
      .write({ events: [turnItemUpdatedEvent("requeue", { ...question, runId: queued.id })] })
      .pipe(
        Effect.andThen(
          eventSink.write({
            events: [
              turnItemUpdatedEvent("start", {
                ...question,
                runId: queued.id,
                status: "completed",
              }),
            ],
          }),
        ),
      ),
    transcript: projections
      .getThreadRecords(THREAD, ["turnItems"])
      .pipe(
        Effect.map(({ turnItems }) =>
          turnItems
            .toSorted((left, right) => left.ordinal - right.ordinal)
            .map((item) => [
              item.runId,
              item.type === "user_message"
                ? "question"
                : item.type === "dynamic_tool" && item.toolName?.endsWith("voice_speak")
                  ? "reply"
                  : item.id,
            ]),
        ),
      ),
  };
});

const duplexOf = (message: Dispatched) => extractLiveVoiceContext(message.context)?.duplex;

describe("VoiceDuplexService", () => {
  it.effect("gives a spoken message to both agents and cuts off only the fast one", () =>
    Effect.gen(function* () {
      const { send, fast } = yield* conversation;
      const own = yield* send(QUESTION, spoken);
      expect(own?.duplex).toEqual({ track: "slow", speakingPolicy: "tool_only" });
      const copy = yield* fast;
      expect(copy).toMatchObject({
        threadId: FAST,
        messageId: voiceFastMessageIdOf(QUESTION),
        deliveryIntent: "restart",
        modelSelection: { instanceId: "antigravity", model: "gemini-helium" },
      });
      expect(duplexOf(copy)).toEqual({
        track: "fast",
        speakingPolicy: "tool_only",
        latestUserMessageId: QUESTION,
      });
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("keeps the fast agent's reply under its message wherever the message goes", () =>
    Effect.gen(function* () {
      const { send, say } = yield* conversation;
      const { question, queued, work, read, startsNextRun, transcript } = yield* unreadQuestion;
      yield* send(QUESTION, spoken);
      yield* say(FAST, "Let me look.");
      yield* work;
      expect(yield* transcript).toEqual([
        [question.runId, "question"],
        [question.runId, "reply"],
        [question.runId, "work"],
      ]);

      yield* read;
      expect(yield* transcript).toEqual([
        [question.runId, "work"],
        [question.runId, "question"],
        [question.runId, "reply"],
      ]);

      yield* startsNextRun;
      expect(yield* transcript).toEqual([
        [question.runId, "work"],
        [queued.id, "question"],
        [queued.id, "reply"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("follows the switch of each kind of voice and ignores what a client claims", () =>
    Effect.gen(function* () {
      const { send, toFast } = yield* conversation;
      const claimed = { track: "fast" as const, latestUserMessageId: QUESTION };
      const text = yield* send(QUESTION, voiceContext({ replyMode: "text", duplex: claimed }));
      expect(text).toEqual({ replyMode: "text" });
      const call = yield* send(
        MessageId.make("call"),
        voiceContext({ replyMode: "spoken", duplex: claimed }),
      );
      expect(call).toEqual({ replyMode: "spoken" });
      expect(yield* Queue.size(toFast)).toBe(0);
      const meeting = yield* send(MessageId.make("meeting"), voiceContext({ surface: "meeting" }));
      expect(meeting?.duplex).toEqual({ track: "slow", speakingPolicy: "tool_only" });
    }).pipe(Effect.scoped, Effect.provide(layer({ voiceDuplexCalls: false }))),
  );

  it.effect("refuses speech until the agent has read what the other one said", () =>
    Effect.gen(function* () {
      const { service, send, say } = yield* conversation;
      yield* send(QUESTION, spoken);
      yield* say(FAST, "First part. Second part. Third part.", 1);

      const refused = yield* Effect.flip(
        service.speak({ callerThreadId: THREAD, text: "The answer.", afterMessageId: QUESTION }),
      );
      expect(refused.code).toBe("unread_agent_speech");
      expect(refused.message).toContain("First part. Second part. Third part.");
      expect(refused.message).toContain('the user heard only up to: "First part."');

      expect((yield* say(THREAD, "The answer.")).spokenMessage.status).toBe("completed");
      const again = yield* Effect.flip(
        service.speak({ callerThreadId: FAST, text: "Anything else?", afterMessageId: QUESTION }),
      );
      expect(again.code).toBe("unread_agent_speech");
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect(
    "lets the fast agent deliver word for word what the user kept the slow one from saying",
    () =>
      Effect.gen(function* () {
        const { service, call, send, play, fast } = yield* conversation;
        yield* send(QUESTION, spoken);
        yield* fast;
        yield* call.reportClientState({ threadId: THREAD, clientId: CLIENT, userSpeaking: true });
        const refused = yield* Effect.flip(
          service.speak({
            callerThreadId: THREAD,
            text: "The result is 42.",
            afterMessageId: QUESTION,
          }),
        );
        expect(refused.code).toBe("user_speaking");
        const draftMessage = yield* fast;
        expect(draftMessage).toMatchObject({
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
        });
        const draft = duplexOf(draftMessage)?.updates?.[0];
        expect(draft).toMatchObject({ kind: "draft", text: "The result is 42." });

        yield* call.reportClientState({ threadId: THREAD, clientId: CLIENT, userSpeaking: false });
        const release = yield* service
          .releaseDraft({
            callerThreadId: FAST,
            draftId: draft?.draftId ?? "",
            afterMessageId: QUESTION,
          })
          .pipe(Effect.forkChild);
        expect(yield* play("all")).toBe("The result is 42.");
        expect((yield* Fiber.join(release)).spokenMessage.status).toBe("completed");

        const followUp = MessageId.make("follow-up");
        expect((yield* send(followUp, spoken))?.duplex?.updates).toEqual([
          { kind: "speech", text: "The result is 42." },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("carries notes to the fast agent and unread speech into a typed message", () =>
    Effect.gen(function* () {
      const { service, send, say, fast } = yield* conversation;
      yield* send(QUESTION, spoken);
      yield* fast;
      yield* say(FAST, "I am on it.");
      yield* service.shareNotes({ callerThreadId: THREAD, text: "The log shows a timeout." });

      const typed = yield* send(MessageId.make("typed"), undefined);
      expect(typed).toEqual({
        surface: "typed",
        duplex: { track: "slow", updates: [{ kind: "speech", text: "I am on it." }] },
      });
      yield* send(MessageId.make("next"), spoken);
      expect(duplexOf(yield* fast)?.updates).toEqual([
        { kind: "notes", text: "The log shows a timeout." },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("does not count a repeated command as the user speaking again", () =>
    Effect.gen(function* () {
      const { service, send, say, toFast } = yield* conversation;
      yield* send(QUESTION, spoken);
      yield* say(FAST, "I am on it.");
      yield* send(QUESTION, spoken);
      expect(yield* Queue.size(toFast)).toBe(1);
      const refused = yield* Effect.flip(
        service.speak({ callerThreadId: THREAD, text: "The answer.", afterMessageId: QUESTION }),
      );
      expect(refused.code).toBe("unread_agent_speech");
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("lets speech the user stopped or hung up on rest", () =>
    Effect.gen(function* () {
      const { service, send, play, fast, toFast } = yield* conversation;
      yield* send(QUESTION, spoken);
      yield* fast;
      const speech = yield* service
        .speak({ callerThreadId: THREAD, text: "The answer.", afterMessageId: QUESTION })
        .pipe(Effect.forkChild);
      yield* play(0, "manual_stop");
      yield* Fiber.join(speech);
      expect(yield* Queue.size(toFast)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("cuts off a fast turn as soon as it has started", () =>
    Effect.gen(function* () {
      const { world, send, fast } = yield* conversation;
      world.refusals = 3;
      yield* send(QUESTION, spoken);
      yield* TestClock.adjust("1 second");
      expect((yield* fast).messageId).toBe(voiceFastMessageIdOf(QUESTION));
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("asks the slow agent to answer when the fast one fails", () =>
    Effect.gen(function* () {
      const { world, send } = yield* conversation;
      world.fastRun = "failed";
      yield* send(QUESTION, spoken);
      expect(yield* Queue.take(world.toSlow)).toMatchObject({
        threadId: THREAD,
        createdBy: "system",
        deliveryIntent: "auto",
      });
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("tells the fast agent what the user typed and the chat answered meanwhile", () =>
    Effect.gen(function* () {
      const { send, fast } = yield* conversation;
      const sql = yield* SqlClient.SqlClient;
      const store = (id: string, threadId: ThreadId, role: "user" | "assistant", at: string) =>
        sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES (${id}, ${threadId}, ${role}, 0, ${at}, ${at}, ${JSON.stringify({
            id,
            role,
            attachments: [],
            text: `Text of ${id}`,
            createdBy: role === "user" ? "user" : "agent",
            context: spoken,
          })})
        `;
      yield* store("heard", THREAD, "user", "2026-01-01T00:00:03.000Z");
      yield* store(
        voiceFastMessageIdOf(MessageId.make("heard")),
        FAST,
        "user",
        "2026-01-01T00:00:01.000Z",
      );
      yield* store("typed", THREAD, "user", "2026-01-01T00:00:04.000Z");
      yield* store("answer", THREAD, "assistant", "2026-01-01T00:00:05.000Z");
      yield* send(QUESTION, spoken);
      expect(duplexOf(yield* fast)?.updates).toEqual([
        { kind: "activity", text: "User: Text of typed\nWritten answer: Text of answer" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("tells the fast agent what was said aloud while only the slow one answered", () =>
    Effect.gen(function* () {
      const { service, send, play, fast } = yield* conversation;
      const eventSink = yield* EventSink.EventSinkV2;
      const fastVoice = voiceContext({ replyMode: "text", fastAgent: true });
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          threadCreatedEvent("thread", makeThread(THREAD, now)),
          threadCreatedEvent("fast-thread", makeThread(FAST, now)),
        ],
      });
      const recording = (id: string) => ({
        type: "file" as const,
        id: `clip-${id}`,
        name: "Voice.wav",
        mimeType: "audio/wav",
        sizeBytes: 1,
      });
      const ask = Effect.fn("test.ask")(function* (
        id: string,
        context: OrchestrationMessageContext,
      ) {
        const messageId = MessageId.make(id);
        const voice = yield* send(messageId, context);
        yield* TestClock.adjust("1 second");
        const at = yield* DateTime.now;
        const message = makeMessage(THREAD, messageId, at, {
          role: "user",
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          context: voice === null ? context : voiceContext(voice),
          attachments: [recording(id)],
          voiceTranscripts: {
            [`clip-${id}`]: { status: "pending", updatedAt: DateTime.formatIso(at) },
          },
        });
        yield* eventSink.write({
          events: [
            messageUpdatedEvent(`ask-${id}`, message),
            ...(voice?.duplex === undefined
              ? []
              : [
                  messageUpdatedEvent(
                    `ask-fast-${id}`,
                    makeMessage(FAST, voiceFastMessageIdOf(messageId), at, { role: "user" }),
                  ),
                ]),
          ],
        });
        const transcribe = Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          yield* eventSink.write({
            events: [
              messageUpdatedEvent(`transcribe-${id}`, {
                ...message,
                voiceTranscripts: {
                  [`clip-${id}`]: {
                    status: "completed",
                    transcript: `Words of ${id}.`,
                    updatedAt,
                  },
                },
              }),
            ],
          });
        });
        return { transcribe };
      });
      const answer = Effect.fn("test.answer")(function* (
        id: string,
        text: string,
        heard: "all" | number | "shown",
      ) {
        const afterMessageId = MessageId.make(id);
        const speech = yield* service
          .speak({ callerThreadId: THREAD, text, afterMessageId })
          .pipe(Effect.forkChild);
        if (heard !== "shown") yield* play(heard);
        const output = yield* Fiber.join(speech);
        yield* TestClock.adjust("1 second");
        yield* eventSink.write({
          events: [
            turnItemUpdatedEvent(
              `answer-${text}`,
              makeDynamicToolItem(THREAD, TurnItemId.make(text), yield* DateTime.now, {
                toolName: "mcp__t3-code__voice_speak",
                input: { text, afterMessageId },
                output,
              }),
            ),
          ],
        });
      });

      yield* ask("together", fastVoice);
      yield* fast;
      yield* answer("together", "Both agents know this.", "shown");

      const first = yield* ask("first", spoken);
      yield* answer("first", "It broke. I am fixing it.", 1);
      yield* first.transcribe;
      yield* answer("first", "It is fixed.", "all");
      const last = yield* ask("last", spoken);

      yield* ask("back", fastVoice);
      expect(duplexOf(yield* fast)?.updates).toEqual([
        { kind: "speech", text: "Both agents know this." },
        {
          kind: "activity",
          text: [
            "User: Words of first.",
            'Spoken answer (interrupted; the user heard only up to: "It broke."): It broke. I am fixing it.',
            "Spoken answer: It is fixed.",
            "User: [Voice message: transcription pending]",
          ].join("\n"),
        },
      ]);

      yield* last.transcribe;
      yield* ask("after", fastVoice);
      expect(duplexOf(yield* fast)?.updates).toEqual([
        { kind: "activity", text: "User: Words of last." },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer({ voiceDuplexCalls: false }))),
  );

  it.effect(
    "skips queued, cancelled, and rolled-back messages and speech while keeping started ones",
    () =>
      Effect.gen(function* () {
        const { send, fast } = yield* conversation;
        const sql = yield* SqlClient.SqlClient;
        const storeRun = (
          runId: string,
          ordinal: number,
          status: string,
          payload: Record<string, unknown> = { startedAt: null },
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
              status, requested_at, completed_at, payload_json
            )
            VALUES (
              ${runId}, ${THREAD}, ${ordinal}, 'codex', 'codex', ${null},
              ${status}, '2026-01-01T00:00:00.000Z', ${null}, ${JSON.stringify({ id: runId, ...payload })}
            )
          `;
        const storeMessage = (
          id: string,
          threadId: ThreadId,
          at: string,
          runId: string | null = null,
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (${id}, ${threadId}, ${runId}, 'user', 0, ${at}, ${at}, ${JSON.stringify({
              id,
              role: "user",
              attachments: [],
              text: `Text of ${id}`,
              createdBy: "user",
            })})
          `;

        const storeSpeech = (id: string, at: string, runId: string) =>
          sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json,
              inline_work_output
            )
            VALUES (
              ${id}, ${THREAD}, ${runId}, 1, 'dynamic_tool', 'completed', ${at},
              ${JSON.stringify({
                id,
                toolName: "mcp__t3-code__voice_speak",
                input: { text: `Speech of ${id}`, afterMessageId: "steered" },
                output: {
                  spokenMessage: {
                    status: "completed",
                    text: `Speech of ${id}`,
                    heardCount: 1,
                    totalSentences: 1,
                    cutoffCharIndex: `Speech of ${id}`.length,
                  },
                },
              })},
              1
            )
          `;

        yield* storeMessage(
          voiceFastMessageIdOf(MessageId.make("heard")),
          FAST,
          "2026-01-01T00:00:01.000Z",
        );
        yield* storeRun("run-running", 1, "running", { startedAt: "2026-01-01T00:00:02.000Z" });
        yield* storeRun("run-queued", 2, "queued");
        yield* storeRun("run-starting", 3, "starting");
        yield* storeRun("run-cancelled", 4, "cancelled");
        yield* storeRun("run-rolled-back", 5, "rolled_back");
        yield* storeRun("run-started-cancelled", 6, "cancelled", {
          startedAt: "2026-01-01T00:00:06.000Z",
        });
        yield* storeRun("run-continuation-cancelled", 7, "cancelled", {
          startedAt: null,
          restartContinuationOfRunId: "run-running",
        });

        yield* storeMessage("steered", THREAD, "2026-01-01T00:00:02.000Z", "run-running");
        yield* storeMessage("queued", THREAD, "2026-01-01T00:00:03.000Z", "run-queued");
        yield* storeMessage("starting", THREAD, "2026-01-01T00:00:03.500Z", "run-starting");
        yield* storeMessage("cancelled", THREAD, "2026-01-01T00:00:04.000Z", "run-cancelled");
        yield* storeMessage("rolled-back", THREAD, "2026-01-01T00:00:05.000Z", "run-rolled-back");
        yield* storeSpeech("steered", "2026-01-01T00:00:02.500Z", "run-running");
        yield* storeSpeech("rolled-back", "2026-01-01T00:00:05.500Z", "run-rolled-back");
        yield* storeMessage(
          "started-cancelled",
          THREAD,
          "2026-01-01T00:00:06.000Z",
          "run-started-cancelled",
        );
        yield* storeMessage(
          "continuation-cancelled",
          THREAD,
          "2026-01-01T00:00:07.000Z",
          "run-continuation-cancelled",
        );

        yield* send(QUESTION, spoken);
        expect(duplexOf(yield* fast)?.updates).toEqual([
          {
            kind: "activity",
            text: [
              "User: Text of steered",
              "Spoken answer: Speech of steered",
              "User: Text of started-cancelled",
              "User: Text of continuation-cancelled",
            ].join("\n"),
          },
        ]);

        yield* storeMessage(voiceFastMessageIdOf(QUESTION), FAST, "2026-01-01T00:00:08.000Z");
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'running',
              payload_json = ${JSON.stringify({ id: "run-queued", startedAt: "2026-01-01T00:00:09.000Z" })}
          WHERE run_id = 'run-queued'
        `;

        const followUp = MessageId.make("follow-up");
        yield* send(followUp, spoken);
        expect(duplexOf(yield* fast)?.updates).toEqual([
          { kind: "activity", text: "User: Text of queued" },
        ]);

        yield* storeMessage(voiceFastMessageIdOf(followUp), FAST, "2026-01-01T00:00:10.000Z");
        yield* send(MessageId.make("after"), spoken);
        expect(duplexOf(yield* fast)?.updates).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("runs text live voice single-agent unless the message asks for fastAgent", () =>
    Effect.gen(function* () {
      const { send, service, fast, toFast } = yield* conversation;
      const single = yield* send(
        MessageId.make("text-single"),
        voiceContext({ replyMode: "text" }),
      );
      expect(single?.duplex).toBeUndefined();
      expect(yield* Queue.size(toFast)).toBe(0);

      const fastMsgId = MessageId.make("text-fast");
      const dual = yield* send(fastMsgId, voiceContext({ replyMode: "text", fastAgent: true }));
      expect(dual?.duplex).toEqual({ track: "slow", speakingPolicy: "tool_only" });
      const fastCopy = yield* fast;
      expect(fastCopy.deliveryIntent).toBe("auto");
      expect(duplexOf(fastCopy)).toEqual({
        track: "fast",
        speakingPolicy: "prefix_speak_silent",
        latestUserMessageId: fastMsgId,
      });

      const shown = yield* service.speak({
        callerThreadId: FAST,
        text: "On it.",
        afterMessageId: fastMsgId,
      });
      expect(shown.spokenMessage.status).toBe("completed");
      expect(shown.spokenMessage.text).toBe("On it.");

      for (const skippedThreadId of [SUBAGENT, DELEGATED]) {
        const skipped = yield* service.prepare({
          threadId: skippedThreadId,
          messageId: MessageId.make(`fast-${skippedThreadId}`),
          commandId: CommandId.make(`cmd-fast-${skippedThreadId}`),
          text: "Question",
          attachments: [],
          context: voiceContext({ replyMode: "text", fastAgent: true }),
          createdBy: "user",
          creationSource: "web",
        });
        expect(extractLiveVoiceContext(skipped.context)?.duplex).toBeUndefined();
      }
      expect(yield* Queue.size(toFast)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect(
    "allows duplex text replies despite newer user speech while preserving mutual agent consistency",
    () =>
      Effect.gen(function* () {
        const { service, send, fast } = yield* conversation;
        const first = MessageId.make("text-1");
        const second = MessageId.make("text-2");
        const third = MessageId.make("text-3");
        const textDuplex = voiceContext({ replyMode: "text", fastAgent: true });

        yield* send(first, textDuplex);
        expect((yield* fast).deliveryIntent).toBe("auto");

        yield* send(second, textDuplex);
        expect((yield* fast).deliveryIntent).toBe("auto");

        const fastFirst = yield* service.speak({
          callerThreadId: FAST,
          text: "Looking into the first question.",
          afterMessageId: first,
        });
        expect(fastFirst.spokenMessage.status).toBe("completed");

        const slowThird = yield* send(third, textDuplex);
        expect(slowThird?.duplex?.updates).toEqual([
          { kind: "speech", text: "Looking into the first question." },
        ]);
        expect((yield* fast).deliveryIntent).toBe("auto");

        const slowBlocked = yield* Effect.flip(
          service.speak({
            callerThreadId: THREAD,
            text: "Checking the first question.",
            afterMessageId: first,
          }),
        );
        expect(slowBlocked.code).toBe("unread_agent_speech");
        expect(slowBlocked.message).toContain("Looking into the first question.");

        const slowAnswer = yield* service.speak({
          callerThreadId: THREAD,
          text: "The index was missing.",
          afterMessageId: first,
        });
        expect(slowAnswer.spokenMessage.status).toBe("completed");

        const fourth = MessageId.make("text-4");
        yield* send(fourth, textDuplex);
        expect(duplexOf(yield* fast)?.updates).toEqual([
          { kind: "speech", text: "The index was missing." },
        ]);

        const fastBlocked = yield* Effect.flip(
          service.speak({
            callerThreadId: FAST,
            text: "Still checking that.",
            afterMessageId: second,
          }),
        );
        expect(fastBlocked.code).toBe("unread_agent_speech");
        expect(fastBlocked.message).toContain("The index was missing.");

        const fastFollowUp = yield* service.speak({
          callerThreadId: FAST,
          text: "Adding that to the answer.",
          afterMessageId: second,
        });
        expect(fastFollowUp.spokenMessage.status).toBe("completed");

        const bogus = yield* Effect.flip(
          service.speak({
            callerThreadId: FAST,
            text: "Unknown message.",
            afterMessageId: MessageId.make("missing-id"),
          }),
        );
        expect(bogus.code).toBe("unread_user_message");
      }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect(
    "steers the fast agent in meetings and removes the newer-user-message gate while keeping mutual consistency",
    () =>
      Effect.gen(function* () {
        const { service, send, play, fast } = yield* conversation;
        const first = MessageId.make("meeting-1");
        const second = MessageId.make("meeting-2");
        const meeting = voiceContext({ replyMode: "spoken", surface: "meeting" });

        yield* send(first, meeting);
        expect((yield* fast).deliveryIntent).toBe("auto");
        yield* send(second, meeting);
        expect((yield* fast).deliveryIntent).toBe("auto");

        const fastReply = yield* service
          .speak({ callerThreadId: FAST, text: "Checking now.", afterMessageId: first })
          .pipe(Effect.forkChild);
        expect(yield* play("all")).toBe("Checking now.");
        expect((yield* Fiber.join(fastReply)).spokenMessage.status).toBe("completed");

        const third = MessageId.make("meeting-3");
        yield* send(third, meeting);
        yield* fast;

        const slowBlocked = yield* Effect.flip(
          service.speak({ callerThreadId: THREAD, text: "Answer.", afterMessageId: first }),
        );
        expect(slowBlocked.code).toBe("unread_agent_speech");
        expect(slowBlocked.message).toContain("Checking now.");

        const slowReply = yield* service
          .speak({ callerThreadId: THREAD, text: "Here is the answer.", afterMessageId: first })
          .pipe(Effect.forkChild);
        expect(yield* play("all")).toBe("Here is the answer.");
        expect((yield* Fiber.join(slowReply)).spokenMessage.status).toBe("completed");
      }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("allows single-agent meeting replies after newer meeting messages arrive", () =>
    Effect.gen(function* () {
      const { service, send, play } = yield* conversation;
      const first = MessageId.make("meeting-single-1");
      const second = MessageId.make("meeting-single-2");
      const meeting = voiceContext({ replyMode: "spoken", surface: "meeting" });

      yield* send(first, meeting);
      yield* send(second, meeting);

      const reply = yield* service
        .speak({ callerThreadId: THREAD, text: "Posted to meeting.", afterMessageId: first })
        .pipe(Effect.forkChild);
      expect(yield* play("all")).toBe("Posted to meeting.");
      expect((yield* Fiber.join(reply)).spokenMessage.status).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(layer({ voiceDuplexMeetings: false }))),
  );

  describe("when the fast agent's session holds minutes of recordings", () => {
    const recording = (seconds: number, at: number): ChatAttachment => ({
      type: "file",
      id: `clip-${at}`,
      name: `recording-${1_700_000_000_000 + at}-${seconds * 1_000}ms.m4a`,
      mimeType: "audio/mp4",
      sizeBytes: 1_000,
    });
    const run = (ordinal: number, status: OrchestrationV2Run["status"] = "completed") =>
      ({
        id: `run-${ordinal}`,
        ordinal,
        status,
        providerThreadId: "fast-session",
        modelSelection: { instanceId: "antigravity", model: "fast" },
      }) as unknown as OrchestrationV2Run;
    const heard = (ordinal: number, text: string, clip: ChatAttachment) =>
      ({
        type: "user_message",
        runId: `run-${ordinal}`,
        createdBy: "user",
        text,
        attachments: [clip],
      }) as unknown as OrchestrationV2TurnItem;
    const said = (ordinal: number, text: string) =>
      ({
        type: "dynamic_tool",
        runId: `run-${ordinal}`,
        toolName: "mcp__t3-code__voice_speak",
        status: "completed",
        output: {
          spokenMessage: {
            status: "completed",
            text,
            heardCount: 1,
            totalSentences: 1,
            cutoffCharIndex: text.length,
          },
        },
      }) as unknown as OrchestrationV2TurnItem;

    /** The copy is summarized after run 1, and run 2 is over since. */
    const compacted = Effect.gen(function* () {
      const talk = yield* conversation;
      const { world, send, fast } = talk;
      const long = recording(200, 1);
      const short = recording(5, 2);
      world.runs = [run(1)];
      world.turnItems = [heard(1, "", long)];
      yield* send(QUESTION, spoken, [long]);
      expect((yield* fast).freshContext).toBeUndefined();
      const copy = yield* Queue.take(world.toCopy);
      expect(copy).toMatchObject({ type: "thread.fork", sourceThreadId: FAST });
      expect(yield* Queue.take(world.toCopy)).toMatchObject({ text: "/compact" });
      expect(yield* Queue.take(world.toCopy)).toMatchObject({
        type: "thread.delete",
        threadId: copy.type === "thread.fork" ? copy.targetThreadId : undefined,
      });
      world.runs = [run(1), run(2)];
      world.turnItems = [
        heard(1, "", long),
        heard(2, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, short),
        said(2, "Now it works."),
      ];
      return { ...talk, short };
    });

    it.effect("starts a new session from the summary and what was said since", () =>
      Effect.gen(function* () {
        const { world, send, fast, short } = yield* compacted;
        const next = recording(3, 3);
        yield* send(MessageId.make("next"), spoken, [next]);
        const message = yield* fast;
        expect(message.freshContext).toBe(true);
        expect(message.deliveryIntent).toBe("restart");
        expect(message.attachments).toEqual([short, next]);
        expect(duplexOf(message)?.updates).toEqual([
          { kind: "summary", text: "They met." },
          { kind: "user", text: `Attached: ${short.name}` },
          { kind: "speech", text: "Now it works." },
        ]);
        expect(yield* Queue.size(world.toCopy)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("keeps the old session while its turn runs", () =>
      Effect.gen(function* () {
        const { world, send, fast } = yield* compacted;
        world.runs = [run(1), run(2, "running")];
        yield* send(MessageId.make("cuts in"), spoken);
        expect((yield* fast).freshContext).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("keeps the old session while it has background work", () =>
      Effect.gen(function* () {
        const { world, send, fast } = yield* compacted;
        world.backgroundTasks = [{ id: "task-1" }];
        yield* send(MessageId.make("working"), spoken);
        expect((yield* fast).freshContext).toBeUndefined();
        world.backgroundTasks = [];
        yield* send(MessageId.make("idle"), spoken);
        expect((yield* fast).freshContext).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("sends everything again after a new session failed, and not once one answered", () =>
      Effect.gen(function* () {
        const { world, send, fast, short } = yield* compacted;
        world.fastRun = "failed";
        yield* send(MessageId.make("fails"), spoken);
        const failed = yield* fast;
        const longText = "word ".repeat(5_000).trim();
        const fresh = (ordinal: number, status: OrchestrationV2Run["status"], sent: Dispatched) => {
          world.runs = [...world.runs, { ...run(ordinal, status), freshContext: true }];
          world.turnItems = [
            ...world.turnItems,
            {
              ...heard(ordinal, longText, short),
              context: sent.context,
            } as OrchestrationV2TurnItem,
          ];
        };
        fresh(3, "failed", failed);
        // A draft of the other agent, which the failed session answered without the summary.
        world.runs = [...world.runs, run(4)];

        yield* send(MessageId.make("again"), spoken);
        const again = yield* fast;
        expect(again.freshContext).toBe(true);
        expect(again.attachments).toEqual([short]);
        expect(duplexOf(again)?.updates).toEqual([
          ...(duplexOf(failed)?.updates ?? []),
          { kind: "user", text: `${longText}\nAttached: ${short.name}` },
        ]);
        fresh(5, "failed", again);
        yield* send(MessageId.make("too much"), spoken);
        const last = yield* fast;
        expect(duplexOf(last)?.updates).toEqual([
          { kind: "summary", text: "They met." },
          { kind: "user", text: `${longText}\nAttached: ${short.name}` },
        ]);
        fresh(6, "interrupted", last);
        yield* send(MessageId.make("goes on"), spoken);
        expect((yield* fast).freshContext).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("waits for the end of what the user is saying", () =>
      Effect.gen(function* () {
        const { world, send, fast } = yield* conversation;
        const long = recording(200, 1);
        const early = voiceContext({ replyMode: "spoken", chunkRole: "preliminary" });
        const beginning = {
          ...heard(1, "", long),
          context: early,
        } as OrchestrationV2TurnItem;
        world.runs = [run(1)];
        world.turnItems = [beginning];
        yield* send(QUESTION, early, [long]);
        yield* fast;
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(world.toCopy)).toBe(0);

        // A draft of the other agent can join the turn before the rest does.
        const draft = { ...heard(1, "", long), createdBy: "system", attachments: [] };
        world.turnItems = [beginning, draft as OrchestrationV2TurnItem];
        yield* send(MessageId.make("more"), early);
        yield* fast;
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(world.toCopy)).toBe(0);

        // The rest restarts the same run.
        world.turnItems = [beginning, heard(1, "", recording(5, 2))];
        yield* send(MessageId.make("rest"), spoken);
        yield* fast;
        expect(yield* Queue.take(world.toCopy)).toMatchObject({ type: "thread.fork" });
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );
  });

  describe("logical session coordination", () => {
    const textVoice = voiceContext({ replyMode: "text", fastAgent: true });

    it.effect("coordinates speech across N attached runners via shared broadcast offsets", () =>
      Effect.gen(function* () {
        const duplex = yield* VoiceDuplexService.VoiceDuplexService;
        const store = yield* makeLogicalSessionStore;
        const { send, fast } = yield* conversation;
        const workerRunnerId = LogicalRunnerId.make("worker-1");
        const workerThreadId = ThreadId.make("thread:worker-1");

        yield* unreadQuestion;
        yield* send(QUESTION, textVoice);
        yield* fast;
        yield* store.activateRunner({
          threadId: THREAD,
          runnerId: workerRunnerId,
          role: "worker",
          physicalThreadId: workerThreadId,
        });

        yield* duplex.speak({
          callerThreadId: FAST,
          text: "Looking into that now.",
          afterMessageId: QUESTION,
        });

        const blocked = yield* duplex
          .speak({
            callerThreadId: workerThreadId,
            text: "Worker reply.",
            afterMessageId: QUESTION,
          })
          .pipe(Effect.flip);
        expect(blocked.code).toBe("unread_agent_speech");
        expect(blocked.message).toContain("Looking into that now.");

        const workerSaid = yield* duplex.speak({
          callerThreadId: workerThreadId,
          text: "Worker reply.",
          afterMessageId: QUESTION,
        });
        expect(workerSaid.spokenMessage.text).toBe("Worker reply.");

        const nextVoice = yield* send(MessageId.make("question-2"), textVoice);
        expect(nextVoice?.duplex?.updates).toEqual(
          expect.arrayContaining([expect.objectContaining({ text: "Worker reply." })]),
        );
        const fastNext = yield* fast;
        expect(extractLiveVoiceContext(fastNext.context)?.duplex?.updates).toEqual(
          expect.arrayContaining([expect.objectContaining({ text: "Worker reply." })]),
        );
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("fences stale runners with stale_generation after a generation bump", () =>
      Effect.gen(function* () {
        const duplex = yield* VoiceDuplexService.VoiceDuplexService;
        const store = yield* makeLogicalSessionStore;
        const { send, fast } = yield* conversation;

        yield* send(QUESTION, textVoice);
        yield* fast;
        expect((yield* store.getState(THREAD)).generation).toBe(1);

        yield* store.bumpGeneration(THREAD, "stopped");
        const state = yield* store.getState(THREAD);
        expect(state.generation).toBe(2);
        expect(state.runners.every((runner) => runner.status === "stopped")).toBe(true);

        const blocked = yield* duplex
          .speak({
            callerThreadId: FAST,
            text: "Late ghost reply.",
            afterMessageId: QUESTION,
          })
          .pipe(Effect.flip);
        expect(blocked.code).toBe("stale_generation");

        yield* store.activateRunner({
          threadId: THREAD,
          runnerId: LogicalRunnerId.make("fast"),
          role: "fast",
          physicalThreadId: FAST,
        });
        const allowed = yield* duplex.speak({
          callerThreadId: FAST,
          text: "Fresh generation reply.",
          afterMessageId: QUESTION,
        });
        expect(allowed.spokenMessage.text).toBe("Fresh generation reply.");
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "migrates legacy voice duplex tables and preserves broadcasts arriving during message delivery",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* makeLogicalSessionStore;
          const legacyThread = ThreadId.make("thread-legacy");

          yield* sql`
            CREATE TABLE fork_voice_duplex_updates (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              thread_id TEXT NOT NULL,
              recipient TEXT NOT NULL,
              kind TEXT NOT NULL,
              text TEXT NOT NULL,
              heard TEXT,
              delivered INTEGER NOT NULL DEFAULT 0
            )
          `;
          yield* sql`
            CREATE TABLE fork_voice_duplex_cursors (
              thread_id TEXT NOT NULL,
              recipient TEXT NOT NULL,
              message_id TEXT NOT NULL,
              through_seq INTEGER NOT NULL,
              PRIMARY KEY (thread_id, recipient, message_id)
            )
          `;
          yield* sql`
            INSERT INTO fork_voice_duplex_updates (seq, thread_id, recipient, kind, text, delivered)
            VALUES
              (1, ${legacyThread}, 'slow', 'speech', 'Fast spoke before restart.', 0),
              (2, ${legacyThread}, 'fast', 'draft', 'Draft before restart.', 0)
          `;
          yield* sql`
            INSERT INTO fork_voice_duplex_cursors (thread_id, recipient, message_id, through_seq)
            VALUES (${legacyThread}, 'slow', 'old-msg', 0)
          `;

          yield* ensureLogicalSessionSchema(sql);

          const slowPending = yield* store.undelivered(
            legacyThread,
            LogicalRunnerId.make("primary"),
          );
          expect(slowPending.updates.map(({ update }) => update)).toEqual([
            { kind: "speech", text: "Fast spoke before restart." },
          ]);
          expect(
            yield* store.draftText(legacyThread, LogicalRunnerId.make("fast"), "draft-2"),
          ).toBe("Draft before restart.");

          // A broadcast arriving after reading undelivered must stay unread for the message.
          const primaryId = LogicalRunnerId.make("primary");
          const fastId = LogicalRunnerId.make("fast");
          const snap = yield* store.undelivered(legacyThread, primaryId);
          yield* store.recordSpeech({
            threadId: legacyThread,
            authorRunnerId: fastId,
            text: "Arrived mid-delivery.",
          });
          yield* store.recordMessageDelivery({
            threadId: legacyThread,
            runnerId: primaryId,
            messageId: MessageId.make("mid-msg"),
            updates: snap.updates,
            snapshotSeq: snap.throughSeq,
          });
          const unread = yield* store.unreadSpeech(
            legacyThread,
            primaryId,
            MessageId.make("mid-msg"),
          );
          expect(unread.map(({ update }) => update.text)).toEqual(["Arrived mid-delivery."]);
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("keeps the runners of a database made before chats had workers", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* makeLogicalSessionStore;
        for (const column of [
          "name",
          "receives_user_messages",
          "can_manage_runners",
          "task",
          "created_in_run_id",
          "caught_up_from",
        ]) {
          yield* sql`ALTER TABLE fork_logical_session_runners DROP COLUMN ${sql.literal(column)}`;
        }
        yield* sql`ALTER TABLE fork_logical_session_updates DROP COLUMN created_at`;
        yield* sql`
          INSERT INTO fork_logical_sessions (thread_id, generation, updated_at)
          VALUES (${THREAD}, 3, '2027-01-01T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO fork_logical_session_runners (
            thread_id, runner_id, role, physical_thread_id, generation, updated_at
          )
          VALUES
            (${THREAD}, 'primary', 'primary', ${THREAD}, 3, '2027-01-01T00:00:00.000Z'),
            (${THREAD}, 'fast', 'fast', ${FAST}, 3, '2027-01-01T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO fork_logical_session_updates (
            thread_id, author_runner_id, target_runner_id, kind, text
          )
          VALUES (${THREAD}, 'fast', 'primary', 'speech', 'Said before the update.')
        `;

        yield* ensureLogicalSessionSchema(sql);
        yield* ensureLogicalSessionSchema(sql);

        const { generation, runners } = yield* store.getState(THREAD);
        expect(generation).toBe(3);
        expect(
          runners
            .map(({ name, status, task }) => ({ name, status, task }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ).toEqual([
          { name: "main", status: "active", task: null },
          { name: "voice", status: "active", task: null },
        ]);
        const { updates } = yield* store.undelivered(THREAD, LogicalRunnerId.make("primary"));
        expect(updates.map(({ update }) => update.text)).toEqual(["Said before the update."]);
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "stops non-primary runners, cancels active playback, and fences stale speech on committed stop",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const duplex = yield* VoiceDuplexService.VoiceDuplexService;
          const store = yield* makeLogicalSessionStore;
          const { call, send, fast, playback } = yield* conversation;
          const workerThreadId = ThreadId.make("thread:worker-stop");
          const now = yield* DateTime.now;
          const runId = RunId.make("run-force-stop");

          yield* send(QUESTION, spoken);
          yield* fast;
          yield* store.activateRunner({
            threadId: THREAD,
            runnerId: LogicalRunnerId.make("worker-stop"),
            role: "worker",
            physicalThreadId: workerThreadId,
          });

          const speaking = yield* duplex
            .speak({
              callerThreadId: FAST,
              text: "Still talking when stop arrives.",
              afterMessageId: QUESTION,
            })
            .pipe(Effect.flip, Effect.forkChild);
          const played = yield* Queue.take(playback);
          expect(played.type).toBe("play");
          if (played.type !== "play") return;

          // Cancelled interrupt items (e.g. resuming a held queue) must not stop the session.
          yield* Queue.offer(
            world.domainEvents,
            turnItemUpdatedEvent(
              EventId.make("event:interrupt-cancelled"),
              makeTurnItem(THREAD, TurnItemId.make("item:interrupt-cancelled"), now, {
                type: "run_interrupt_request",
                status: "cancelled",
                runId,
                message: "Cancelled",
              }),
            ),
          );
          yield* Queue.offer(
            world.domainEvents,
            turnItemUpdatedEvent(
              EventId.make("event:interrupt-force"),
              makeTurnItem(THREAD, TurnItemId.make("item:interrupt-force"), now, {
                type: "run_interrupt_request",
                status: "completed",
                runId,
                message: "Force stopped by user",
              }),
            ),
          );
          // A repeated interrupt request or later interrupted update for the same run must not double-bump generation.
          yield* Queue.offer(
            world.domainEvents,
            turnItemUpdatedEvent(
              EventId.make("event:interrupt-force-dup"),
              makeTurnItem(THREAD, TurnItemId.make("item:interrupt-force-dup"), now, {
                type: "run_interrupt_request",
                status: "completed",
                runId,
                message: "Force stopped by user",
              }),
            ),
          );
          yield* Queue.offer(
            world.domainEvents,
            runEvent(
              EventId.make("event:run-interrupted-dup"),
              "run.updated",
              makeRun(THREAD, runId, now, { status: "interrupted", completedAt: now }),
            ),
          );

          expect((yield* Queue.take(playback)).type).toBe("cancel");
          yield* call.reportPlayback({
            threadId: THREAD,
            clientId: CLIENT,
            utteranceId: played.utteranceId,
            outcome: "interrupted",
            interruptReason: "manual_stop",
            spokenSentenceCount: 0,
          });
          const error = yield* Fiber.join(speaking);
          expect(error.code).toBe("stale_generation");

          const forceStopped = [
            yield* Queue.take(world.forceStopped),
            yield* Queue.take(world.forceStopped),
          ];
          expect(forceStopped).toEqual([FAST, workerThreadId]);
          const stopCommands = [yield* Queue.take(world.toCopy), yield* Queue.take(world.toCopy)];
          expect(stopCommands).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: "thread.stop", threadId: FAST }),
              expect.objectContaining({ type: "thread.stop", threadId: workerThreadId }),
            ]),
          );
          expect((yield* store.getState(THREAD)).generation).toBe(2);
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "preserves confirmed partial playback when stopped mid-speech after hearing a sentence",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const duplex = yield* VoiceDuplexService.VoiceDuplexService;
          const { call, send, fast, playback } = yield* conversation;
          const now = yield* DateTime.now;

          yield* send(QUESTION, spoken);
          yield* fast;

          const speaking = yield* duplex
            .speak({
              callerThreadId: FAST,
              text: "First sentence heard. Second sentence cut off.",
              afterMessageId: QUESTION,
            })
            .pipe(Effect.forkChild);
          const played = yield* Queue.take(playback);
          expect(played.type).toBe("play");
          if (played.type !== "play") return;

          yield* Queue.offer(
            world.domainEvents,
            turnItemUpdatedEvent(
              EventId.make("event:interrupt-partial"),
              makeTurnItem(THREAD, TurnItemId.make("item:interrupt-partial"), now, {
                type: "run_interrupt_request",
                status: "completed",
                runId: RunId.make("run-partial-stop"),
                message: "Stopped by user",
              }),
            ),
          );

          expect((yield* Queue.take(playback)).type).toBe("cancel");
          expect(yield* Queue.take(world.toCopy)).toMatchObject({
            type: "thread.stop",
            threadId: FAST,
          });
          // Even if a new turn activates the runner before the final playback report arrives,
          // resetGeneration did not change so the confirmed heard sentence is preserved.
          const store = yield* makeLogicalSessionStore;
          yield* store.activateRunner({
            threadId: THREAD,
            runnerId: LogicalRunnerId.make("fast"),
            role: "fast",
            physicalThreadId: FAST,
          });
          yield* call.reportPlayback({
            threadId: THREAD,
            clientId: CLIENT,
            utteranceId: played.utteranceId,
            outcome: "interrupted",
            interruptReason: "manual_stop",
            spokenSentenceCount: 1,
          });
          const result = yield* Fiber.join(speaking);
          expect(result.spokenMessage.heardCount).toBe(1);

          const nextTurn = yield* send(MessageId.make("after-partial-stop"), undefined);
          expect(nextTurn?.duplex?.updates).toEqual([
            {
              kind: "speech",
              text: "First sentence heard. Second sentence cut off.",
              heard: 'interrupted; the user heard only up to: "First sentence heard."',
            },
          ]);
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "discards pre-rollback spoken playback even if a new turn and stop happen before the report",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const duplex = yield* VoiceDuplexService.VoiceDuplexService;
          const store = yield* makeLogicalSessionStore;
          const { call, send, fast, playback } = yield* conversation;
          const now = yield* DateTime.now;

          yield* send(QUESTION, spoken);
          yield* fast;

          const speaking = yield* duplex
            .speak({
              callerThreadId: FAST,
              text: "Pre-rollback sentence one. Pre-rollback sentence two.",
              afterMessageId: QUESTION,
            })
            .pipe(Effect.flip, Effect.forkChild);
          const played = yield* Queue.take(playback);
          expect(played.type).toBe("play");
          if (played.type !== "play") return;

          yield* Queue.offer(
            world.domainEvents,
            runEvent(
              EventId.make("event:rb-during-playback"),
              "run.updated",
              makeRun(THREAD, RunId.make("run-rb-during-playback"), now, {
                status: "rolled_back",
                completedAt: now,
              }),
            ),
          );
          expect((yield* Queue.take(playback)).type).toBe("cancel");
          expect(yield* Queue.take(world.toCopy)).toMatchObject({
            type: "thread.stop",
            threadId: FAST,
          });

          // Simulate a subsequent turn and stop changing runner status to "stopped".
          yield* store.activateRunner({
            threadId: THREAD,
            runnerId: LogicalRunnerId.make("fast"),
            role: "fast",
            physicalThreadId: FAST,
          });
          yield* store.bumpGeneration(THREAD, "stopped");

          yield* call.reportPlayback({
            threadId: THREAD,
            clientId: CLIENT,
            utteranceId: played.utteranceId,
            outcome: "interrupted",
            interruptReason: "manual_stop",
            spokenSentenceCount: 1,
          });
          const error = yield* Fiber.join(speaking);
          expect(error.code).toBe("stale_generation");

          const afterTyped = yield* send(MessageId.make("typed-after-rb-race"), undefined);
          expect(afterTyped).toBeNull();
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "clears discarded speech only on committed rollback and restarts the fast runner with freshContext",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const duplex = yield* VoiceDuplexService.VoiceDuplexService;
          const store = yield* makeLogicalSessionStore;
          const { send, fast } = yield* conversation;
          const now = yield* DateTime.now;

          yield* send(QUESTION, textVoice);
          yield* fast;
          yield* duplex.speak({
            callerThreadId: FAST,
            text: "Discarded pre-rollback reply.",
            afterMessageId: QUESTION,
          });

          // An uncommitted rollback request must not wipe the session.
          yield* Queue.offer(world.domainEvents, {
            id: EventId.make("event:rollback-requested"),
            type: "checkpoint.rollback-requested",
            threadId: THREAD,
            occurredAt: now,
            payload: {
              scopeId: CheckpointScopeId.make("scope:1"),
              checkpointId: CheckpointId.make("checkpoint:1"),
              requestedAt: now,
            },
          });
          // Two rolled-back runs in one commit share occurredAt and reset the session once.
          yield* Queue.offer(
            world.domainEvents,
            runEvent(
              EventId.make("event:rolled-back-1"),
              "run.updated",
              makeRun(THREAD, RunId.make("run-rb-1"), now, {
                status: "rolled_back",
                completedAt: now,
              }),
            ),
          );
          yield* Queue.offer(
            world.domainEvents,
            runEvent(
              EventId.make("event:rolled-back-2"),
              "run.updated",
              makeRun(THREAD, RunId.make("run-rb-2"), now, {
                status: "rolled_back",
                completedAt: now,
              }),
            ),
          );

          expect(yield* Queue.take(world.toCopy)).toMatchObject({
            type: "thread.stop",
            threadId: FAST,
          });
          expect((yield* store.getState(THREAD)).generation).toBe(2);

          // Next typed message must not see discarded speech from before rollback.
          const afterTyped = yield* send(MessageId.make("typed-after-rollback"), undefined);
          expect(afterTyped).toBeNull();

          // Next voice duplex turn restarts the fast runner cleanly with freshContext.
          yield* send(MessageId.make("voice-after-rollback"), textVoice);
          const fastNext = yield* fast;
          expect(fastNext.freshContext).toBe(true);
          expect(extractLiveVoiceContext(fastNext.context)?.duplex?.updates ?? []).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect("stops, deletes, and retires non-primary runners on committed thread deletion", () =>
      Effect.gen(function* () {
        const world = yield* World;
        const duplex = yield* VoiceDuplexService.VoiceDuplexService;
        const store = yield* makeLogicalSessionStore;
        const { send, fast } = yield* conversation;
        const now = yield* DateTime.now;

        yield* send(QUESTION, textVoice);
        yield* fast;

        yield* Queue.offer(world.domainEvents, {
          id: EventId.make("event:thread-deleted"),
          type: "thread.deleted",
          threadId: THREAD,
          occurredAt: now,
          payload: makeThread(THREAD, now, { deletedAt: now }),
        });

        const commands = [yield* Queue.take(world.toCopy), yield* Queue.take(world.toCopy)];
        expect(commands).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "thread.stop", threadId: FAST }),
            expect.objectContaining({ type: "thread.delete", threadId: FAST }),
          ]),
        );
        expect((yield* store.getState(THREAD)).runners.every((r) => r.status === "retired")).toBe(
          true,
        );
        // Late speech from a retired runner must be rejected rather than re-registering on the deleted session.
        const lateError = yield* duplex
          .speak({
            callerThreadId: FAST,
            text: "Late reply after deletion.",
            afterMessageId: QUESTION,
          })
          .pipe(Effect.flip);
        expect(lateError.code).toBe("stale_generation");
      }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "enforces prefix_speak_silent on fast text runner: commits [SPEAK], bounces once on violation, queues FYI on 2nd",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const eventSink = yield* EventSink.EventSinkV2;
          const store = yield* makeLogicalSessionStore;
          const duplex = yield* VoiceDuplexService.VoiceDuplexService;
          const { send, fast } = yield* conversation;
          const now = yield* DateTime.now;

          yield* eventSink.write({
            events: [
              threadCreatedEvent(EventId.make("e:fast-thread"), makeThread(FAST, now)),
              threadCreatedEvent(EventId.make("e:main-thread"), makeThread(THREAD, now)),
            ],
          });

          const firstSlow = yield* send(QUESTION, textVoice);
          const firstFast = yield* fast;
          expect(extractLiveVoiceContext(firstFast.context)?.duplex?.speakingPolicy).toBe(
            "prefix_speak_silent",
          );
          expect(firstSlow?.duplex?.speakingPolicy).toBe("tool_only");

          let fastOrdinal = 0;
          const completeRun = (
            threadId: ThreadId,
            runId: RunId,
            userMessageId: MessageId,
            text: string,
          ) =>
            Effect.gen(function* () {
              fastOrdinal += 1;
              const run = makeRun(threadId, runId, now, {
                ordinal: fastOrdinal,
                userMessageId,
                status: "completed",
                completedAt: now,
              });
              yield* eventSink.write({
                events: [
                  runEvent(EventId.make(`e:run:${runId}`), "run.updated", run),
                  turnItemUpdatedEvent(
                    EventId.make(`e:item:${runId}`),
                    makeTurnItem(threadId, TurnItemId.make(`item:${runId}`), now, {
                      ordinal: fastOrdinal,
                      type: "assistant_message",
                      runId,
                      messageId: MessageId.make(`msg:${runId}`),
                      text,
                      streaming: false,
                    }),
                  ),
                ],
              });
              yield* Queue.offer(
                world.domainEvents,
                runEvent(EventId.make(`e:dom:${runId}`), "run.updated", run),
              );
            });

          // 1st violation: missing [SPEAK] / [SILENT] bounces back immediately once.
          yield* completeRun(FAST, RunId.make("run-v1"), firstFast.messageId, "Forgot the prefix.");
          const bounce1 = yield* fast;
          expect(bounce1.text).toContain("[SPEAK]");
          expect(bounce1.text).toContain("[SILENT]");

          // 2nd consecutive violation: no second bounce, queues FYI for next wakeup.
          yield* completeRun(FAST, RunId.make("run-v2"), bounce1.messageId, "Still forgot it.");
          yield* TestClock.adjust("10 millis");
          // Send next user message -> receives queued FYI in <voice_updates>.
          const nextQuestion = MessageId.make("question-after-fyi");
          yield* send(nextQuestion, textVoice);
          const woken = yield* fast;
          expect(extractLiveVoiceContext(woken.context)?.duplex?.updates).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "fyi",
                text: expect.stringContaining("not sent to the user"),
              }),
            ]),
          );

          // Valid [SPEAK] commits stripped text through the write gate and resets violation count.
          yield* completeRun(
            FAST,
            RunId.make("run-speak"),
            woken.messageId,
            "[SPEAK] Checking that now.",
          );
          // A second completed run.updated event (e.g. checkpoint capture) must not double-speak.
          yield* Queue.offer(
            world.domainEvents,
            runEvent(
              EventId.make("e:dom:run-speak-checkpoint"),
              "run.updated",
              makeRun(FAST, RunId.make("run-speak"), now, {
                ordinal: fastOrdinal,
                userMessageId: woken.messageId,
                status: "completed",
                completedAt: now,
              }),
            ),
          );
          yield* TestClock.adjust("10 millis");
          yield* TestClock.adjust("10 millis");
          // Primary's next wakeup receives the committed speech (stripped of [SPEAK]) exactly once.
          const afterSpeak = yield* send(MessageId.make("typed-after-prefix-speak"), undefined);
          expect(afterSpeak?.duplex?.updates).toEqual([
            { kind: "speech", text: "Checking that now." },
          ]);
          expect(speakingPolicyOfLiveVoice(afterSpeak)).toBe("direct");

          // After a valid reply, a later formatting violation bounces once again (counter reset).
          const thirdQuestion = MessageId.make("question-3");
          yield* send(thirdQuestion, textVoice);
          const fast3 = yield* fast;
          // Primary speaks first so fast's [SPEAK] hits unread_agent_speech OCC block and bounces with missed speech.
          yield* duplex.speak({
            callerThreadId: THREAD,
            text: "Slow answered first.",
            afterMessageId: thirdQuestion,
          });
          yield* completeRun(
            FAST,
            RunId.make("run-occ"),
            fast3.messageId,
            "[SPEAK] Stale fast guess.",
          );
          const occBounce = yield* fast;
          expect(occBounce.text).toContain("Slow answered first.");
          expect((yield* store.getState(THREAD)).runners.length).toBe(2);
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );

    it.effect(
      "enforces tool_only on primary runner: bounces once on non-[SILENT] plain text and queues FYI on 2nd",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const eventSink = yield* EventSink.EventSinkV2;
          const { send, fast } = yield* conversation;
          const now = yield* DateTime.now;

          yield* eventSink.write({
            events: [
              threadCreatedEvent(EventId.make("e:main-tool-only"), makeThread(THREAD, now)),
              threadCreatedEvent(EventId.make("e:fast-tool-only"), makeThread(FAST, now)),
            ],
          });

          const firstSlowVoice = yield* send(QUESTION, textVoice);
          yield* fast;
          yield* eventSink.write({
            events: [
              messageUpdatedEvent(
                EventId.make("e:msg-q"),
                makeMessage(THREAD, QUESTION, now, {
                  role: "user",
                  text: "Ask",
                  ...(firstSlowVoice === null ? {} : { context: voiceContext(firstSlowVoice) }),
                }),
              ),
              messageUpdatedEvent(
                EventId.make("e:msg-fast-q"),
                makeMessage(FAST, voiceFastMessageIdOf(QUESTION), now, { role: "user" }),
              ),
            ],
          });

          let slowOrdinal = 0;
          const completeSlowRun = (runId: RunId, userMessageId: MessageId, text: string) =>
            Effect.gen(function* () {
              slowOrdinal += 1;
              yield* TestClock.adjust("1 second");
              const at = yield* DateTime.now;
              const run = makeRun(THREAD, runId, at, {
                ordinal: slowOrdinal,
                userMessageId,
                status: "completed",
                completedAt: at,
              });
              const messageId = MessageId.make(`smsg:${runId}`);
              yield* eventSink.write({
                events: [
                  runEvent(EventId.make(`e:srun:${runId}`), "run.updated", run),
                  messageUpdatedEvent(
                    EventId.make(`e:smsg:${runId}`),
                    makeMessage(THREAD, messageId, at, {
                      role: "assistant",
                      runId,
                      text,
                      streaming: false,
                    }),
                  ),
                  turnItemUpdatedEvent(
                    EventId.make(`e:sitem:${runId}`),
                    makeTurnItem(THREAD, TurnItemId.make(`sitem:${runId}`), at, {
                      ordinal: slowOrdinal,
                      type: "assistant_message",
                      runId,
                      messageId,
                      text,
                      streaming: false,
                    }),
                  ),
                ],
              });
              yield* Queue.offer(
                world.domainEvents,
                runEvent(EventId.make(`e:sdom:${runId}`), "run.updated", run),
              );
            });

          // 1st violation on tool_only primary runner bounces immediately once.
          yield* completeSlowRun(RunId.make("slow-v1"), QUESTION, "Plain text leaked.");
          const slowBounce = yield* Queue.take(world.toSlow);
          expect(slowBounce.text).toContain("voice_speak");
          expect(slowBounce.text).toContain("[SILENT]");
          expect(extractLiveVoiceContext(slowBounce.context)?.duplex?.latestUserMessageId).toBe(
            QUESTION,
          );
          yield* eventSink.write({
            events: [
              messageUpdatedEvent(
                EventId.make("e:msg-bounce"),
                makeMessage(THREAD, slowBounce.messageId, yield* DateTime.now, {
                  role: "user",
                  text: slowBounce.text,
                  ...(slowBounce.context === undefined ? {} : { context: slowBounce.context }),
                }),
              ),
            ],
          });

          // 2nd consecutive violation drops and attaches FYI on next wakeup.
          yield* completeSlowRun(RunId.make("slow-v2"), slowBounce.messageId, "Still plain text.");
          // A subsequent typed steer in the same run switches back to direct and IS forwarded.
          yield* TestClock.adjust("1 second");
          const steerAt = yield* DateTime.now;
          const steerMessageId = MessageId.make("typed-steer-in-slow-v2");
          const allowedMessageId = MessageId.make("allowed-typed-answer");
          yield* eventSink.write({
            events: [
              turnItemUpdatedEvent(
                EventId.make("e:typed-steer-item"),
                makeTurnItem(THREAD, TurnItemId.make("item-typed-steer"), steerAt, {
                  ordinal: 10,
                  type: "user_message",
                  runId: RunId.make("slow-v2"),
                  messageId: steerMessageId,
                  inputIntent: "steer",
                  text: "Type the answer",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                }),
              ),
              messageUpdatedEvent(
                EventId.make("e:allowed-msg"),
                makeMessage(THREAD, allowedMessageId, steerAt, {
                  role: "assistant",
                  runId: RunId.make("slow-v2"),
                  text: "Allowed typed answer.",
                  streaming: false,
                }),
              ),
              turnItemUpdatedEvent(
                EventId.make("e:allowed-item"),
                makeTurnItem(THREAD, TurnItemId.make("item-allowed"), steerAt, {
                  ordinal: 11,
                  type: "assistant_message",
                  runId: RunId.make("slow-v2"),
                  messageId: allowedMessageId,
                  text: "Allowed typed answer.",
                  streaming: false,
                }),
              ),
            ],
          });
          yield* TestClock.adjust("10 millis");
          const nextSlow = yield* send(MessageId.make("question-after-slow-fyi"), textVoice);
          expect(nextSlow?.duplex?.updates).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "fyi",
                text: expect.stringContaining("not sent to the user"),
              }),
            ]),
          );
          // Withheld tool_only plain text must never reach the fast runner as a written answer,
          // while a later direct typed-steer reply in the same run is still forwarded.
          const fastAfterWithheld = yield* fast;
          const activityText = (duplexOf(fastAfterWithheld)?.updates ?? [])
            .filter((update) => update.kind === "activity")
            .map((update) => update.text)
            .join("\n");
          expect(activityText).not.toContain("Plain text leaked.");
          expect(activityText).not.toContain("Still plain text.");
          expect(activityText).toContain("Written answer: Allowed typed answer.");
        }).pipe(Effect.scoped, Effect.provide(layer())),
    );
  });
});
