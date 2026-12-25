import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as AgentPullRequestEnds from "../../orchestration-v2/AgentPullRequestEnds.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const INSTANCE_ID = ProviderInstanceId.make("antigravity-idle-timeout-test");
const MODEL_SELECTION: ModelSelection = {
  instanceId: INSTANCE_ID,
  model: "gemini-2.5-pro",
};
const RUNTIME_POLICY: ProviderAdapter.ProviderAdapterRuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
};

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43125),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-idle-timeout-test")),
  getDescriptor: Effect.die("unused"),
});

function makeTestLayer(options: {
  readonly supportsNativeResume?: boolean;
  readonly getCanResumeAfterRestart?: () => boolean;
  readonly idleTimeoutMs?: number;
  readonly idlePinState?: Effect.Effect<ProviderAdapter.ProviderAdapterV2IdlePinState>;
  readonly counters: Ref.Ref<{ readonly opens: number; readonly closes: number }>;
}) {
  const capabilities = {
    ...AcpProviderCapabilities,
    turns: {
      ...AcpProviderCapabilities.turns,
      supportsNativeResume: options.supportsNativeResume ?? false,
    },
  };
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDatabase),
  );
  const layerEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  );
  const layerAdapter = ProviderAdapterRegistry.layerSingle(
    ProviderAdapter.ProviderAdapter.of({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (openInput) =>
        Effect.gen(function* () {
          yield* Ref.update(options.counters, (c) => ({ ...c, opens: c.opens + 1 }));
          const now = yield* DateTime.now;
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Effect.addFinalizer(() =>
            Ref.update(options.counters, (c) => ({ ...c, closes: c.closes + 1 })).pipe(
              Effect.andThen(Queue.shutdown(eventQueue)),
            ),
          );
          const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            providerSessionId: openInput.providerSessionId,
            providerSession: {
              id: openInput.providerSessionId,
              driver: DRIVER,
              providerInstanceId: INSTANCE_ID,
              status: "ready",
              cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
              model: MODEL_SELECTION.model,
              capabilities,
              lastError: null,
              createdAt: now,
              updatedAt: now,
            },
            events: Stream.fromQueue(eventQueue),
            ...(options.idlePinState === undefined ? {} : { idlePinState: options.idlePinState }),
            ensureThread: () => Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
          if (options.getCanResumeAfterRestart !== undefined) {
            const readCanResume = options.getCanResumeAfterRestart;
            Object.defineProperty(runtime, "canResumeAfterRestart", {
              enumerable: true,
              configurable: true,
              get: () => readCanResume(),
            });
          }
          return runtime;
        }),
    }),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    layerStores,
    layerEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    IdAllocator.layer,
    layerMcpRegistry,
    McpProviderSessions.layer,
    ProviderSessionManager.layerWithOptions(
      options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs },
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerAdapter,
          McpProviderSessions.layer,
          ThreadCommandExecutor.layer,
          CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
          layerEventSink,
          IdAllocator.layer,
          layerIngestor,
          layerMcpRegistry,
          layerStores,
          ProviderInstallationGate.layer,
          AgentPullRequestEnds.layer,
          ThreadViewers.layer,
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const seedThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project-idle-timeout"),
    title: "Idle timeout thread",
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: idAllocator.derive.providerThread({
      driver: DRIVER,
      nativeThreadId: `native-${threadId}`,
    }),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        type: "thread.created",
        payload: thread,
      } satisfies OrchestrationV2DomainEvent,
    ],
  });
  return idAllocator.derive.providerSession({
    providerInstanceId: INSTANCE_ID,
  });
});

describe("ProviderSessionManagerV2 resumable ACP idle timeout & dynamic growth guard", () => {
  it.effect(
    "releases a resumable ACP session after 2 minutes even when supportsNativeResume is false",
    () =>
      Effect.gen(function* () {
        const counters = yield* Ref.make({ opens: 0, closes: 0 });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread-acp-resumable-2m");
          const providerSessionId = yield* seedThread(threadId);

          const exposed = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });
          assert.equal(exposed.canResumeAfterRestart, true);

          yield* TestClock.adjust("119 seconds");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("1 second");
          assert.equal((yield* Ref.get(counters)).closes, 1);
          assert.equal(yield* manager.isLive(providerSessionId), false);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              supportsNativeResume: false,
              getCanResumeAfterRestart: () => true,
              counters,
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps non-resumable ACP and non-ACP sessions on the 30-minute idle timeout and preserves optionality on decorated runtimes",
    () =>
      Effect.gen(function* () {
        for (const mode of ["acp-false", "undefined"] as const) {
          const counters = yield* Ref.make({ opens: 0, closes: 0 });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const threadId = ThreadId.make(`thread-non-resumable-${mode}`);
            const providerSessionId = yield* seedThread(threadId);

            const exposed = yield* manager.open({
              threadId,
              providerSessionId,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: RUNTIME_POLICY,
            });
            if (mode === "undefined") {
              assert.equal("canResumeAfterRestart" in exposed, false);
              assert.equal(exposed.canResumeAfterRestart, undefined);
            } else {
              assert.equal(exposed.canResumeAfterRestart, false);
            }

            yield* TestClock.adjust("29 minutes");
            assert.equal((yield* Ref.get(counters)).closes, 0);
            assert.equal(yield* manager.isLive(providerSessionId), true);

            yield* TestClock.adjust("1 minute");
            assert.equal((yield* Ref.get(counters)).closes, 1);
            assert.equal(yield* manager.isLive(providerSessionId), false);
          }).pipe(
            Effect.provide(
              makeTestLayer({
                supportsNativeResume: false,
                ...(mode === "acp-false" ? { getCanResumeAfterRestart: () => false } : {}),
                counters,
              }),
            ),
          );
        }
      }),
  );

  it.effect(
    "forwards live canResumeAfterRestart via decorateRuntime and extends an armed 2-minute timer to 30 minutes on downgrade",
    () =>
      Effect.gen(function* () {
        let resumable = true;
        const counters = yield* Ref.make({ opens: 0, closes: 0 });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread-acp-dynamic-growth");
          const providerSessionId = yield* seedThread(threadId);

          const exposed = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });
          assert.equal(exposed.canResumeAfterRestart, true);

          // Flip to non-resumable while the 2-minute timer is already armed.
          yield* TestClock.adjust("1 minute");
          resumable = false;
          assert.equal(exposed.canResumeAfterRestart, false);

          // At 2 minutes the armed timer wakes up, sees 30m > 2m, and extends by 28m instead of reaping.
          yield* TestClock.adjust("1 minute");
          assert.equal((yield* Ref.get(counters)).closes, 0);
          assert.equal(yield* manager.isLive(providerSessionId), true);

          // Still alive at 29m59s.
          yield* TestClock.adjust("27 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          // Released at 30m.
          yield* TestClock.adjust("1 second");
          assert.equal((yield* Ref.get(counters)).closes, 1);
          assert.equal(yield* manager.isLive(providerSessionId), false);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              supportsNativeResume: false,
              getCanResumeAfterRestart: () => resumable,
              counters,
            }),
          ),
        );
      }),
  );

  it.effect(
    "extends wait to 30 minutes when canResumeAfterRestart flips false during an idle-pin deferral window",
    () =>
      Effect.gen(function* () {
        let resumable = true;
        let pinned = true;
        const counters = yield* Ref.make({ opens: 0, closes: 0 });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread-acp-pin-growth");
          const providerSessionId = yield* seedThread(threadId);

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          // At 2m, idlePinState defers release and sleeps another 2m recheck interval.
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          // Pin clears and resumability drops before the 2m recheck finishes.
          pinned = false;
          resumable = false;

          // At 4m, the recheck sees 30m > 2m and extends by 28m (to 32m total).
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("27 minutes");
          yield* TestClock.adjust("59 seconds");
          assert.equal((yield* Ref.get(counters)).closes, 0);

          yield* TestClock.adjust("1 second");
          assert.equal((yield* Ref.get(counters)).closes, 1);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              supportsNativeResume: false,
              getCanResumeAfterRestart: () => resumable,
              idlePinState: Effect.sync(() => ({ active: pinned })),
              counters,
            }),
          ),
        );
      }),
  );

  it.effect("respects explicit idleTimeoutMs overrides", () =>
    Effect.gen(function* () {
      const counters = yield* Ref.make({ opens: 0, closes: 0 });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-explicit-override");
        const providerSessionId = yield* seedThread(threadId);

        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        yield* TestClock.adjust("9 seconds");
        assert.equal((yield* Ref.get(counters)).closes, 0);
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Ref.get(counters)).closes, 1);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            supportsNativeResume: false,
            getCanResumeAfterRestart: () => false,
            idleTimeoutMs: 10_000,
            counters,
          }),
        ),
      );
    }),
  );
});
