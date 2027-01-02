import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Calls from "../../../testkit/story/Calls.ts";
import {
  type ProviderEventBuilder,
  ProviderEvents,
} from "../../../testkit/story/ProviderEvents.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import { type CommandBuilder, Thread } from "../../../testkit/story/ThreadCommands.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SpokenCallService from "../spokenCall/SpokenCallService.ts";
import * as VoiceDuplexService from "../voiceDuplex/VoiceDuplexService.ts";
import { voiceProvidersLayer } from "../voiceTranscription/testFixture.ts";

export const CODEX = ProviderInstanceId.make("codex");
export const DISABLED_FOR_PROJECT = ProviderInstanceId.make("claudeAgent");
export const MAIN = ThreadId.make("thread-main");

/** What an agent was given: a new turn, or a message for the turn it is in. */
interface AgentInput {
  readonly kind: "turn" | "steer";
  readonly text: string;
  readonly cwd: string | null;
}

const untracked = {
  busy: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  waiting: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
  enqueue: () => () => {},
};

/** Tells when a turn can take provider events, which is once the stub has stored it. */
class StartedTurns extends Map<ThreadId, StubAdapter.StubTurn> {
  onStart: (threadId: ThreadId) => void = () => {};
  override set(threadId: ThreadId, turn: StubAdapter.StubTurn) {
    super.set(threadId, turn);
    this.onStart(threadId);
    return this;
  }
}

/**
 * One chat on the real message engine and the real runner services. Only the agents are scripted:
 * the test reads what each was given and decides what it does.
 */
export const makeChat = Effect.gen(function* () {
  const runSync = Effect.runSyncWith(yield* Effect.context());
  const inboxes = new Map<ThreadId, Queue.Queue<AgentInput>>();
  const inboxOf = (threadId: ThreadId) => {
    const existing = inboxes.get(threadId);
    if (existing !== undefined) return existing;
    const inbox = runSync(Queue.unbounded<AgentInput>());
    inboxes.set(threadId, inbox);
    return inbox;
  };
  const interrupts = yield* Queue.unbounded<ThreadId>();
  const starting = new Map<ThreadId, AgentInput>();
  const turns = new StartedTurns();
  turns.onStart = (threadId) => {
    const input = starting.get(threadId);
    if (input !== undefined) Queue.offerUnsafe(inboxOf(threadId), input);
  };
  const calls: Calls.Calls = {
    ...Calls.make(untracked),
    suspend: (op, view) =>
      Effect.sync(() => {
        if ("text" in view && "cwd" in view && op === "startTurn") {
          starting.set(view.threadId, { kind: "turn", text: view.text, cwd: view.cwd });
        } else if (op === "interruptTurn") {
          Queue.offerUnsafe(interrupts, view.threadId);
        } else if ("text" in view && op === "steerTurn") {
          Queue.offerUnsafe(inboxOf(view.threadId), { kind: "steer", text: view.text, cwd: null });
        }
        return undefined;
      }),
  };
  const adapter = StubAdapter.make({
    key: "codex",
    config: { driver: "codex", reportsSteerAcceptance: true },
    calls,
    turns,
  });

  // Made before the engine, so that it is removed after the engine has stopped.
  const workspace = yield* checkpointWorkspace("logical-runners");
  const layerDatabase = SqlitePersistence.layerMemory;
  const testSettings = {
    providerInstances: {
      [CODEX]: { driver: "codex", enabled: true },
      [ProviderInstanceId.make("codex-other")]: { driver: "codex", enabled: true },
      [DISABLED_FOR_PROJECT]: { driver: "claudeAgent", enabled: true },
    },
    projectSettingsOverrides: {
      [ProjectId.make("project-main")]: {
        providerInstances: {
          [DISABLED_FOR_PROJECT]: { enabled: false },
        },
      },
    },
  };
  const layerEngine = ProviderReplayHarness.layerWithRegistry(
    { name: "logical-runners" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      settings: testSettings,
    },
  );
  const layerStores = Layer.mergeAll(
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    IdAllocator.layer,
  );
  const runtime = yield* Layer.build(
    VoiceDuplexService.layer.pipe(
      Layer.provideMerge(SpokenCallService.layer),
      Layer.provide(voiceProvidersLayer([], testSettings)),
      Layer.provideMerge(layerEngine),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerDatabase),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-runners-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const threads = Context.get(runtime, ThreadManagementService.ThreadManagementService);
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtime, EventSink.EventSinkV2);
  const service = Context.get(runtime, VoiceDuplexService.VoiceDuplexService);

  let sequence = 0;
  const context = {
    orchestrator,
    defaultModel: { instanceId: CODEX, model: "test-model" },
    defaultProjectId: ProjectId.make("project-main"),
    nextCommandId: (prefix: string) => CommandId.make(`test:${prefix}:${++sequence}`),
    nextMessageId: (prefix: string) => MessageId.make(`test:${prefix}:${++sequence}`),
  };

  /** Waits for a committed event, past or future. */
  const until = (matches: (event: OrchestrationV2DomainEvent) => boolean, afterSequence = 0) =>
    eventSink.stream({ afterSequence }).pipe(
      Stream.filter(({ event }) => matches(event)),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("10 seconds"),
    );

  const command = (builder: CommandBuilder) =>
    builder.peerId === undefined
      ? Effect.flatMap(builder.build(context, builder.threadId), threads.dispatch)
      : Effect.die("not used here");

  const provider = Effect.fn("test.provider")(function* (builder: ProviderEventBuilder) {
    const turn = turns.get(builder.threadId);
    if (turn === undefined) return yield* Effect.die(`no turn has started on ${builder.threadId}`);
    const built = yield* builder.build(turn, context);
    const after = yield* eventSink.latestSequence();
    yield* Queue.offerAll(turn.session, built.events);
    if (built.ingested !== undefined) yield* until(built.ingested, after);
  });

  /** The next thing an agent is given. A new turn is running once this returns. */
  const given = Effect.fn("test.given")(function* (threadId: ThreadId) {
    const input = yield* Queue.take(inboxOf(threadId)).pipe(Effect.timeout("10 seconds"));
    if (input.kind === "turn") yield* provider(ProviderEvents.turnRunning(threadId));
    return input;
  });

  const ends = Effect.fn("test.ends")(function* (threadId: ThreadId, plainReply?: string) {
    if (plainReply !== undefined) {
      yield* provider(ProviderEvents.assistantMessage(threadId, plainReply));
    }
    yield* provider(ProviderEvents.turnCompleted(threadId));
  });

  // An agent that is told to stop does so.
  yield* Queue.take(interrupts).pipe(
    Effect.flatMap((threadId) =>
      provider(ProviderEvents.noWait(ProviderEvents.turnInterrupted(threadId))),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  yield* command(Thread.create(MAIN, { title: "Chat", worktreePath: workspace }));

  return {
    threads,
    workspace,
    until,
    command,
    provider,
    given,
    ends,
    runners: service.runners,
    /** Everything an agent was given and the test has not looked at. */
    waiting: (threadId: ThreadId) => Queue.size(inboxOf(threadId)),
    userSays: (text: string, threadId = MAIN) => command(Thread.send(threadId, text)),
    create: (name: string, options: Partial<Parameters<typeof service.runners.create>[0]> = {}) =>
      service.runners
        .create({
          callerThreadId: MAIN,
          name,
          task: `Work on ${name}.`,
          modes: { runtimeMode: "full-access", interactionMode: "default" },
          ...options,
        })
        .pipe(Effect.map(({ threadId }) => threadId)),
    tells: (callerThreadId: ThreadId, text: string) => service.sendToUser({ callerThreadId, text }),
    /** The text that runners other than the chat's own agent put in the chat. */
    shown: threads
      .getThreadProjection(MAIN)
      .pipe(
        Effect.map(({ turnItems }) =>
          turnItems.flatMap((item) =>
            item.type === "dynamic_tool" && item.status === "completed"
              ? [sentMessageFromToolItem({ toolName: item.toolName, output: item.output })]
              : [],
          ),
        ),
      ),
  };
});
