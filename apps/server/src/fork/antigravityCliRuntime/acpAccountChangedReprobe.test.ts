import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilities, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import {
  acpTransportError,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
} from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DocumentText from "../../provider/DocumentText.ts";

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  layerHost,
);

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");

describe("AcpAdapter fork accountChanged swap re-probe", () => {
  it.live(
    "re-probes the replacement runtime when a swap commits during an in-flight accountChanged read",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const path = yield* Path.Path;
        const nodePath = yield* HostProcess.ExecutablePath;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const firstProbeStarted = yield* Deferred.make<void>();
        const releaseFirstProbe = yield* Deferred.make<void>();
        const probedOrdinals: Array<number> = [];
        let runtimeOrdinal = 0;

        const instanceId = ProviderInstanceId.make("acp-test-account-swap-reprobe");
        const adapter = yield* makeAcpAdapter({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                const ordinal = ++runtimeOrdinal;
                const context = yield* Layer.build(
                  AcpSessionRuntime.layer({
                    ...runtimeInput,
                    spawn: {
                      command: nodePath,
                      args: [mockAgentPath],
                      cwd: runtimeInput.cwd,
                      env: {
                        T3_ACP_SESSION_LIFECYCLE: "1",
                      },
                    },
                    authMethodId: "test",
                  }).pipe(
                    Layer.provide(
                      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                    ),
                  ),
                );
                const inner = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                  Effect.provide(context),
                );
                return {
                  ...inner,
                  accountChanged:
                    ordinal === 1
                      ? Effect.gen(function* () {
                          probedOrdinals.push(1);
                          yield* Deferred.succeed(firstProbeStarted, undefined);
                          yield* Deferred.await(releaseFirstProbe);
                          return true;
                        })
                      : Effect.sync(() => {
                          probedOrdinals.push(ordinal);
                          return false;
                        }),
                };
              }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-account-swap-reprobe");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-account-swap-reprobe"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.isDefined(runtime.accountChanged);

        const probeFiber = yield* Effect.forkChild(runtime.accountChanged!);
        yield* Deferred.await(firstProbeStarted);

        yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-acp-account-swap-reprobe-2"),
          modelSelection,
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
          forceNewNativeThread: true,
        });
        yield* Deferred.succeed(releaseFirstProbe, undefined);

        assert.isFalse(
          yield* Fiber.join(probeFiber),
          "stale runtime 1 result discarded for runtime 2",
        );
        assert.deepEqual(probedOrdinals, [1, 2]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tracks accountChanged across ACP runtime replacement and termination", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      let account = Option.some("account-a");
      const controllers: Array<FakeAcpRuntimeController> = [];
      const adapter = yield* makeAcpAdapter({
        instanceId: ProviderInstanceId.make("acp-test-account-changed"),
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: (runtimeInput) =>
            Effect.gen(function* () {
              const baseline = account;
              const fake = yield* makeFakeAcpRuntime({
                sessionId: "acp-session-account-changed",
                initializeResult: defaultAcpInitializeResult({
                  agentCapabilities: { loadSession: true },
                }),
                onPrompt: () => Effect.succeed({ stopReason: "end_turn" }),
              });
              controllers.push(fake.controller);
              yield* Effect.addFinalizer(() => fake.controller.close());
              return {
                ...fake.attach(runtimeInput),
                accountChanged: Effect.sync(
                  () =>
                    Option.isSome(account) &&
                    (Option.isNone(baseline) || account.value !== baseline.value),
                ),
              };
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-account-changed");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const modelSelection = {
        instanceId: ProviderInstanceId.make("acp-test-account-changed"),
        model: "default",
      };
      const harness = yield* AdapterHarness.open(adapter, {
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* harness.ensureThread({ modelSelection, runtimePolicy });
      const accountChanged = harness.session.accountChanged;
      assert.isDefined(accountChanged);
      assert.isFalse(yield* accountChanged!, "unchanged");

      account = Option.some("account-b");
      assert.isTrue(yield* accountChanged!, "changed after spawn");
      yield* controllers[0]!.terminate(acpTransportError("Injected unexpected writer termination"));
      const t1 = yield* thread.turn("turn after termination");
      assert.equal(t1.terminal.status, "completed");
      assert.lengthOf(controllers, 2);
      assert.isFalse(yield* accountChanged!, "restarted process read the new account");

      account = Option.some("account-c");
      yield* harness.session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...thread.currentProviderThread(), nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.lengthOf(controllers, 3);
      assert.isFalse(yield* accountChanged!, "replacement process read the new account");
      account = Option.none();
      assert.isFalse(yield* accountChanged!, "unreadable");
    }).pipe(Effect.provide(layerTest)),
  );
});
