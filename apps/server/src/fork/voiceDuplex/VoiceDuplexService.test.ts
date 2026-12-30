import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { SpokenCallClientId, type SpokenCallStreamEvent } from "@t3tools/contracts/fork/spokenCall";
import { voiceFastMessageIdOf, voiceFastThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type { LiveVoiceContextPayload } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  createLiveVoiceContextRecord,
  extractLiveVoiceContext,
} from "@t3tools/shared/fork/liveVoicePrompt";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import { voiceProvidersLayer } from "../voiceTranscription/testFixture.ts";
import * as VoiceDuplexService from "./VoiceDuplexService.ts";

const THREAD = ThreadId.make("thread-1");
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
  ) {
    const prepared = yield* service.prepare({
      threadId: THREAD,
      messageId,
      commandId: CommandId.make(`command:${messageId}`),
      text: messageId,
      context,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    });
    world.messages.set(messageId, prepared.context);
    world.latest = messageId;
    yield* prepared.accepted;
    return extractLiveVoiceContext(prepared.context);
  });

  const play = Effect.fn("test.play")(function* (heard: "all" | number) {
    const event = yield* Queue.take(playback);
    if (event.type !== "play") return yield* Effect.die(`Expected speech, got ${event.type}`);
    yield* call.reportPlayback({
      threadId: THREAD,
      clientId: CLIENT,
      utteranceId: event.utteranceId,
      outcome: heard === "all" ? "completed" : "interrupted",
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

  return { service, call, send, play, say, toFast: world.toFast, fast: Queue.take(world.toFast) };
});

class World extends Context.Service<
  World,
  {
    latest: MessageId | undefined;
    readonly messages: Map<MessageId, OrchestrationMessageContext | undefined>;
    readonly toFast: Queue.Queue<Dispatched>;
  }
>()("t3/fork/voiceDuplex/VoiceDuplexService.test/World") {}

const layerWorld = Layer.effect(
  World,
  Effect.map(Queue.unbounded<Dispatched>(), (toFast) => ({
    latest: undefined,
    messages: new Map(),
    toFast,
  })),
);

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(
    World,
    (world) =>
      ({
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({ id, projectId: ProjectId.make("project-1"), lineage: {} }),
        getMessagesById: (_: ThreadId, ids: ReadonlyArray<MessageId>) =>
          Effect.succeed(new Map(ids.map((id) => [id, { id, context: world.messages.get(id) }]))),
        dispatch: (command: OrchestrationV2Command) =>
          command.type === "message.dispatch"
            ? Queue.offer(world.toFast, command)
            : Effect.die(command.type),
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
      RuntimeLayer.layerEventSink,
      ProjectionStore.layer,
      IdAllocator.layer,
      voiceProvidersLayer([{ transcribeVoice: () => Effect.die("unused") }], settings),
    ]),
    Layer.provideMerge(
      Layer.mergeAll(
        layerWorld,
        SqlitePersistence.layerMemory,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-duplex-" }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const duplexOf = (message: Dispatched) => extractLiveVoiceContext(message.context)?.duplex;

describe("VoiceDuplexService", () => {
  it.effect("gives a spoken message to both agents and cuts off only the fast one", () =>
    Effect.gen(function* () {
      const { send, fast } = yield* conversation;
      const own = yield* send(QUESTION, spoken);
      expect(own?.duplex).toEqual({ track: "slow" });
      const copy = yield* fast;
      expect(copy).toMatchObject({
        threadId: FAST,
        messageId: voiceFastMessageIdOf(QUESTION),
        deliveryIntent: "restart",
        modelSelection: { instanceId: "antigravity", model: "gemini-helium" },
      });
      expect(duplexOf(copy)).toEqual({ track: "fast", latestUserMessageId: QUESTION });
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.effect("follows the switch of each kind of voice and ignores what a client claims", () =>
    Effect.gen(function* () {
      const { send, toFast } = yield* conversation;
      const claimed = { track: "fast" as const, latestUserMessageId: QUESTION };
      const text = yield* send(QUESTION, voiceContext({ replyMode: "text", duplex: claimed }));
      expect(text).toEqual({ replyMode: "text" });
      const call = yield* send(QUESTION, voiceContext({ replyMode: "spoken", duplex: claimed }));
      expect(call).toEqual({ replyMode: "spoken" });
      expect(yield* Queue.size(toFast)).toBe(0);
      const meeting = yield* send(QUESTION, voiceContext({ surface: "meeting" }));
      expect(meeting?.duplex).toEqual({ track: "slow" });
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
        const draft = duplexOf(yield* fast)?.updates?.[0];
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
});
