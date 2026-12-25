// oxlint-disable effecttsgo/node-builtin-import -- integration tests spawn mock ACP child scripts and temp files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAdapter } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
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
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const INSTANCE_ID = ProviderInstanceId.make("antigravity-graceful-exit-test");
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
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43129),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-graceful-exit-test")),
  getDescriptor: Effect.die("unused"),
});

const MOCK_ACP_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");

const mode = process.env.MOCK_ACP_MODE || "clean-eof";
const markerPath = process.env.MOCK_ACP_MARKER;
const log = (line) => {
  if (markerPath) fs.appendFileSync(markerPath, line + "\\n", "utf8");
};

process.on("SIGTERM", () => {
  log("sigterm");
  process.exit(143);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy", version: "1.5.24" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "sess-eof-1",
        configOptions: [
          {
            type: "select",
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-2.5-pro",
            options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
          },
        ],
      },
    });
  } else if (req.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: [] } });
  } else if (req.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/prompt") {
    log("prompt-started");
  }
});

rl.on("close", () => {
  log("stdin-eof");
  if (mode === "clean-eof") {
    // Close stdout BEFORE finishing flush to prove onTermination does not SIGTERM mid-flush.
    process.stdout.end();
    setTimeout(() => {
      log("clean-flush-complete");
      process.exit(0);
    }, 80);
  } else if (mode === "hang-on-eof") {
    setInterval(() => {}, 1000);
  }
});
`;

const layerAdapterDeps = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

function makeManagerTestLayer(options: {
  readonly waitForCloseBeforeReopen?: boolean;
  readonly onOpenSession: (openIndex: number) => Effect.Effect<void>;
  readonly closeGateForOpen: (openIndex: number) => Deferred.Deferred<void> | undefined;
}) {
  const openCount = Ref.makeUnsafe(0);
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
      getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (openInput) =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(openCount, (n) => n + 1);
          yield* options.onOpenSession(index);
          const now = yield* DateTime.now;
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const gate = options.closeGateForOpen(index);
          yield* Effect.addFinalizer(() =>
            (gate === undefined ? Effect.void : Deferred.await(gate)).pipe(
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
              capabilities: AcpProviderCapabilities,
              lastError: null,
              createdAt: now,
              updatedAt: now,
            },
            ...(options.waitForCloseBeforeReopen === undefined
              ? {}
              : { waitForCloseBeforeReopen: options.waitForCloseBeforeReopen }),
            events: Stream.fromQueue(eventQueue),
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
    ProviderSessionManager.layerWithOptions({}).pipe(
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
    projectId: ProjectId.make("project-graceful-exit"),
    title: "Graceful Exit Test",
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
      },
    ],
  });
  return threadId;
});

describe("Antigravity graceful stdin-EOF exit & exit-confirmed reopen", () => {
  it.live("flushes cleanly on stdin EOF even when stdout closes before process exit", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-eof-clean-")),
      );
      const scriptPath = NodePath.join(tempDir, "mock-acp.cjs");
      const markerPath = NodePath.join(tempDir, "marker.log");
      NodeFS.writeFileSync(scriptPath, MOCK_ACP_SCRIPT, "utf8");
      try {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const selfInvocation = yield* resolveSelfInvocation();
        const adapter = yield* makeAntigravityAdapter({
          instanceId: INSTANCE_ID,
          profileDirectory: tempDir,
          selfInvocation,
          withProcess: (_close, effect) => effect,
          defaultModel: Effect.succeed("gemini-2.5-pro"),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner: spawner,
              spawn: {
                command: process.execPath,
                args: [scriptPath],
                env: {
                  ...process.env,
                  MOCK_ACP_MODE: "clean-eof",
                  MOCK_ACP_MARKER: markerPath,
                },
              },
              gracefulStdinEofExitTimeout: "2 seconds",
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const sessionScope = yield* Scope.make();
        const session = yield* adapter
          .openSession({
            threadId: ThreadId.make("thread-eof-1"),
            providerSessionId: ProviderSessionId.make("ps-eof-1"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));

        assert.isTrue(session.waitForCloseBeforeReopen);
        yield* Scope.close(sessionScope, Exit.void);

        const lines = NodeFS.readFileSync(markerPath, "utf8").trim().split("\n");
        assert.deepEqual(lines, ["stdin-eof", "clean-flush-complete"]);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.live("falls back to bounded SIGTERM when child hangs after stdin EOF", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-eof-hang-")),
      );
      const scriptPath = NodePath.join(tempDir, "mock-acp.cjs");
      const markerPath = NodePath.join(tempDir, "marker.log");
      NodeFS.writeFileSync(scriptPath, MOCK_ACP_SCRIPT, "utf8");
      try {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const selfInvocation = yield* resolveSelfInvocation();
        const adapter = yield* makeAntigravityAdapter({
          instanceId: INSTANCE_ID,
          profileDirectory: tempDir,
          selfInvocation,
          withProcess: (_close, effect) => effect,
          defaultModel: Effect.succeed("gemini-2.5-pro"),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner: spawner,
              spawn: {
                command: process.execPath,
                args: [scriptPath],
                env: {
                  ...process.env,
                  MOCK_ACP_MODE: "hang-on-eof",
                  MOCK_ACP_MARKER: markerPath,
                },
              },
              gracefulStdinEofExitTimeout: "150 millis",
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
        });

        const sessionScope = yield* Scope.make();
        yield* adapter
          .openSession({
            threadId: ThreadId.make("thread-eof-hang"),
            providerSessionId: ProviderSessionId.make("ps-eof-hang"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));

        yield* Scope.close(sessionScope, Exit.void);

        const lines = NodeFS.readFileSync(markerPath, "utf8").trim().split("\n");
        assert.include(lines, "stdin-eof");
        assert.include(lines, "sigterm");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.live(
    "skips gracefulShutdown when closing a session mid-turn and omits it when unconfigured",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-eof-midturn-")),
        );
        const scriptPath = NodePath.join(tempDir, "mock-acp.cjs");
        const markerPath = NodePath.join(tempDir, "marker.log");
        NodeFS.writeFileSync(scriptPath, MOCK_ACP_SCRIPT, "utf8");
        try {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const crypto = yield* SecureRandom.SecureRandom;
          const selfInvocation = yield* resolveSelfInvocation();

          // Unconfigured runtime omits gracefulShutdown.
          const plainScope = yield* Scope.make();
          const plainRuntime = yield* Layer.build(
            AcpSessionRuntime.layer({
              spawn: { command: process.execPath, args: [scriptPath] },
              cwd: tempDir,
              clientInfo: { name: "t3-code", version: "0.0.0" },
            }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner))),
          ).pipe(
            Effect.flatMap((ctx) =>
              Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(ctx)),
            ),
            Effect.provideService(Scope.Scope, plainScope),
          );
          assert.isUndefined(plainRuntime.gracefulShutdown);
          yield* Scope.close(plainScope, Exit.void);

          // Mid-turn Antigravity session skips gracefulShutdown (does not wait for graceful EOF).
          let gracefulShutdownCalls = 0;
          const adapter = yield* makeAntigravityAdapter({
            instanceId: INSTANCE_ID,
            profileDirectory: tempDir,
            selfInvocation,
            withProcess: (_close, effect) => effect,
            defaultModel: Effect.succeed("gemini-2.5-pro"),
            makeRuntime: (input) =>
              makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner: spawner,
                spawn: {
                  command: process.execPath,
                  args: [scriptPath],
                  env: {
                    ...process.env,
                    MOCK_ACP_MODE: "clean-eof",
                    MOCK_ACP_MARKER: markerPath,
                  },
                },
                gracefulStdinEofExitTimeout: "5 seconds",
              }).pipe(
                Effect.provideService(SecureRandom.SecureRandom, crypto),
                Effect.map((runtime) => ({
                  ...runtime,
                  ...(runtime.gracefulShutdown === undefined
                    ? {}
                    : {
                        gracefulShutdown: Effect.sync(() => {
                          gracefulShutdownCalls += 1;
                        }).pipe(Effect.andThen(runtime.gracefulShutdown)),
                      }),
                })),
              ),
          });

          const sessionScope = yield* Scope.make();
          const threadId = ThreadId.make("thread-eof-midturn");
          const providerSessionId = ProviderSessionId.make("ps-eof-midturn");
          const session = yield* adapter
            .openSession({
              threadId,
              providerSessionId,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: RUNTIME_POLICY,
            })
            .pipe(Effect.provideService(Scope.Scope, sessionScope));
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
            providerSessionId,
          });
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId: INSTANCE_ID,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: RUNTIME_POLICY,
              now: DateTime.makeUnsafe(0),
              ordinal: 1,
              messageText: "hold open",
            }),
          );

          yield* Scope.close(sessionScope, Exit.void);

          const content = NodeFS.existsSync(markerPath)
            ? NodeFS.readFileSync(markerPath, "utf8")
            : "";
          assert.equal(gracefulShutdownCalls, 0);
          assert.notInclude(content, "clean-flush-complete");
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.effect(
    "ProviderSessionManager waits for closing scope before reopening when waitForCloseBeforeReopen is true",
    () =>
      Effect.gen(function* () {
        const firstCloseGate = yield* Deferred.make<void>();
        const secondOpenStarted = yield* Deferred.make<void>();
        const events = yield* Ref.make<Array<string>>([]);

        const layer = makeManagerTestLayer({
          waitForCloseBeforeReopen: true,
          onOpenSession: (index) =>
            Ref.update(events, (list) => [...list, `open-${index}`]).pipe(
              Effect.andThen(
                index === 2
                  ? Deferred.succeed(secondOpenStarted, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          closeGateForOpen: (index) => (index === 1 ? firstCloseGate : undefined),
        });

        yield* Effect.gen(function* () {
          const threadId = yield* seedThread(ThreadId.make("thread-reopen-gated"));
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const providerSessionId = ProviderSessionId.make("ps-reopen-gated");

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          const releaseFiber = yield* manager
            .release({ providerSessionId, reason: "idle_timeout" })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const reopenFiber = yield* manager
            .open({
              threadId,
              providerSessionId,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: RUNTIME_POLICY,
            })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          assert.isFalse(yield* Deferred.isDone(secondOpenStarted));
          assert.deepEqual(yield* Ref.get(events), ["open-1"]);

          yield* Ref.update(events, (list) => [...list, "release-gate-opened"]);
          yield* Deferred.succeed(firstCloseGate, undefined);
          yield* Fiber.join(releaseFiber);
          yield* Fiber.join(reopenFiber);

          assert.isTrue(yield* Deferred.isDone(secondOpenStarted));
          assert.deepEqual(yield* Ref.get(events), ["open-1", "release-gate-opened", "open-2"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "ProviderSessionManager does not wait for closing scope when waitForCloseBeforeReopen is omitted",
    () =>
      Effect.gen(function* () {
        const firstCloseGate = yield* Deferred.make<void>();
        const secondOpenStarted = yield* Deferred.make<void>();

        const layer = makeManagerTestLayer({
          onOpenSession: (index) =>
            index === 2
              ? Deferred.succeed(secondOpenStarted, undefined).pipe(Effect.asVoid)
              : Effect.void,
          closeGateForOpen: (index) => (index === 1 ? firstCloseGate : undefined),
        });

        yield* Effect.gen(function* () {
          const threadId = yield* seedThread(ThreadId.make("thread-reopen-ungated"));
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const providerSessionId = ProviderSessionId.make("ps-reopen-ungated");

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          const releaseFiber = yield* manager
            .release({ providerSessionId, reason: "idle_timeout" })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });
          assert.isTrue(yield* Deferred.isDone(secondOpenStarted));

          yield* Deferred.succeed(firstCloseGate, undefined);
          yield* Fiber.join(releaseFiber);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "ProviderSessionManager clears closing registration if releaseUnlessBusy keeps the session",
    () =>
      Effect.gen(function* () {
        const openCount = yield* Ref.make(0);
        const layer = makeManagerTestLayer({
          waitForCloseBeforeReopen: true,
          onOpenSession: () => Ref.update(openCount, (n) => n + 1),
          closeGateForOpen: () => undefined,
        });

        yield* Effect.gen(function* () {
          const threadId = yield* seedThread(ThreadId.make("thread-reopen-kept"));
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const providerSessionId = ProviderSessionId.make("ps-reopen-kept");

          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          const released = yield* manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [],
            throughRunOrdinal: 0,
            keepIf: Effect.succeed(true),
            reason: "idle_timeout",
          });
          assert.isFalse(released);
          assert.isTrue(yield* manager.isLive(providerSessionId));

          yield* manager.release({ providerSessionId, reason: "idle_timeout" });
          yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });
          assert.equal(yield* Ref.get(openCount), 2);
        }).pipe(Effect.provide(layer));
      }),
  );
});
