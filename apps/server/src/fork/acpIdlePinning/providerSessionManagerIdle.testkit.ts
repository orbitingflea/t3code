import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as AgentPullRequestEnds from "../../orchestration-v2/AgentPullRequestEnds.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { layerRealGit } from "../../../testkit/ProviderTurnStartFixtures.ts";

export function makeIdleSessionHarness(config: {
  readonly instanceId: string;
  readonly envId: string;
  readonly port: number;
  readonly projectId: string;
  readonly title: string;
}) {
  const DRIVER = ProviderDriverKind.make("antigravity");
  const INSTANCE_ID = ProviderInstanceId.make(config.instanceId);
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
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", config.port),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });

  const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(EnvironmentId.make(config.envId)),
    getDescriptor: Effect.die("unused"),
  });

  function makeTestLayer(options: {
    readonly capabilities?: ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"]["capabilities"];
    readonly idleTimeoutMs?: number;
    readonly maxIdlePinMs?: number;
    readonly idlePinState?: Effect.Effect<ProviderAdapter.ProviderAdapterV2IdlePinState>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly accountChanged?: Effect.Effect<boolean>;
    readonly getCanResumeAfterRestart?: () => boolean;
    readonly counters: Ref.Ref<{ readonly opens: number; readonly closes: number }>;
  }) {
    const capabilities = options.capabilities ?? CodexProviderCapabilities;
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
              ...(options.hasPendingBackgroundWork === undefined
                ? {}
                : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
              ...(options.accountChanged === undefined
                ? {}
                : { accountChanged: options.accountChanged }),
              ensureThread: () => Effect.die("unused"),
              resumeThread: () => Effect.die("unused"),
              startTurn: () => Effect.void,
              resumeTurn: () => Effect.void,
              compactThread: () => Effect.void,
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
          ProviderInstanceRegistry.layerEmpty,
          layerEventSink,
          TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
          IdAllocator.layer,
          layerStores,
          ThreadCommandExecutor.layer,
        ).pipe(Layer.provideMerge(layerRealGit)),
      ),
    );
    return Layer.mergeAll(
      layerStores,
      layerEventSink,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      IdAllocator.layer,
      layerMcpRegistry,
      McpProviderSessions.layer,
      ProviderSessionManager.layerWithOptions({
        ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
        ...(options.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: options.maxIdlePinMs }),
      }).pipe(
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
      projectId: ProjectId.make(config.projectId),
      title: config.title,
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
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        } satisfies OrchestrationV2DomainEvent,
      ],
    });
    return idAllocator.derive.providerSession({
      providerInstanceId: INSTANCE_ID,
    });
  });

  return { DRIVER, INSTANCE_ID, MODEL_SELECTION, RUNTIME_POLICY, makeTestLayer, seedThread };
}
