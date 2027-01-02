import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  DELIVER_SECRET_TOOL_NAME,
  DeliverSecretInput,
  SECRET_DELIVERY_MAX_BYTES,
  SECRET_DELIVERY_TTL_MS,
} from "@t3tools/contracts/fork/secretDelivery";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Tool from "effect/ai/Tool";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SecretDeliveryService from "./SecretDeliveryService.ts";
import * as SecretDeliveryTools from "./SecretDeliveryTools.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const decodeDeliverSecretInput = Schema.decodeEffect(DeliverSecretInput);
const threadId = ThreadId.make("thread-secret-delivery");
const projectId = ProjectId.make("project-1");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const providerSessionId = ProviderSessionId.make("session-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const runId = RunId.make("run-1");
const rootNodeId = NodeId.make("node-root");
const attemptId = RunAttemptId.make("attempt-1");
const providerTurnId = ProviderTurnId.make("provider-turn-1");

const stubAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("SecretDeliveryService.test does not open provider sessions"),
};

const withService = <A, E>(
  body: (input: {
    readonly service: SecretDeliveryService.SecretDeliveryService["Service"];
    readonly tempDir: string;
    readonly secretsDir: string;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Path.Path
    | SecretDeliveryService.SecretDeliveryService
    | ThreadManagementService.ThreadManagementService
  >,
  options: {
    readonly runStatus?: "running" | "completed";
    readonly failedRecords?: number;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly onBeforeRecord?: (
      fs: FileSystem.FileSystem,
      tempDir: string,
      projections: ProjectionStore.ProjectionStoreV2["Service"],
    ) => Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const secretsDir = yield* fs.makeTempDirectoryScoped({ prefix: "secret-delivery-store-" });
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "secret-delivery-files-" });
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let failedRecords = options.failedRecords ?? 0;

    const layerServerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, secretsDir })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "secret-delivery-test-" })),
    );

    const layerDb = SqlitePersistence.layerMemory;
    const layerSettings = ServerSettings.layerTest();
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDb),
    );
    const layerCore = ProviderReplayHarness.layerWithRegistry(
      { name: "secret-delivery" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerRealThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(layerCore),
      Layer.provide(
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
      ),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
      Layer.provideMerge(layerSettings),
    );
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.gen(function* () {
        const real = yield* ThreadManagementService.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        return ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) => {
            if (command.type === "secret_delivery.record" && failedRecords > 0) {
              failedRecords -= 1;
              return Effect.fail(
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("orchestrator unavailable"),
                }),
              );
            }
            if (command.type === "secret_delivery.record" && options.onBeforeRecord !== undefined) {
              dispatched.push(command);
              return options
                .onBeforeRecord(fs, tempDir, projections)
                .pipe(Effect.andThen(real.dispatch(command)));
            }
            dispatched.push(command);
            return real.dispatch(command);
          },
        });
      }),
    ).pipe(Layer.provide(Layer.merge(layerRealThreads, layerProjection)));

    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerDeps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      layerSecretStore,
      layerCore,
      layerProjection,
      layerThreads,
    );
    const layerAll = SecretDeliveryService.layer.pipe(Layer.provideMerge(layerDeps));

    return yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runStatus = options.runStatus ?? "running";
      yield* projections.apply({
        id: EventId.make("seed:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId,
          title: "Secret delivery thread",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: options.runtimeMode ?? "full-access",
          interactionMode: options.interactionMode ?? "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          activeProviderThreadId: providerThreadId,
          lineage: {
            rootThreadId: threadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:provider-session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message-1"),
          rootNodeId,
          activeAttemptId: attemptId,
          status: runStatus,
          requestedAt: now,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:node"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: runStatus,
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:attempt"),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: "turn-1", strength: "strong" },
          ordinal: 1,
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });

      const service = yield* SecretDeliveryService.SecretDeliveryService;
      return yield* body({ service, tempDir, secretsDir, dispatched });
    }).pipe(Effect.provide(layerAll));
  }).pipe(Effect.provide(NodeServices.layer));

it.effect(
  "delivers a single secret from a file, deletes the source file, and keeps plaintext out of turn items",
  () =>
    withService(({ service, tempDir, dispatched }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const secretFile = path.join(tempDir, "api-token.txt");
        yield* fs.writeFileString(secretFile, "sk-generated-secret-value\n");

        const delivered = yield* service.deliver({
          threadId,
          providerInstanceId: instanceId,
          input: {
            label: "API Key",
            reason: "Generated key for your dashboard",
            file: secretFile,
            url: "https://example.com/settings",
          },
        });

        assert.strictEqual(delivered.status, "delivered");
        assert.strictEqual(delivered.sourceFilesDeleted, true);
        assert.strictEqual(yield* fs.exists(secretFile), false);

        const recordCmd = dispatched.find((cmd) => cmd.type === "secret_delivery.record");
        assert.isDefined(recordCmd);
        assert.strictEqual(JSON.stringify(recordCmd).includes("sk-generated-secret-value"), false);
        assert.strictEqual(JSON.stringify(recordCmd).includes(secretFile), false);

        const read = yield* service.read({ threadId, turnItemId: delivered.turnItemId });
        assert.deepStrictEqual(read.values, { "": "sk-generated-secret-value" });
        assert.strictEqual(read.expiresAt, delivered.expiresAt);
      }),
    ),
);

it.effect(
  "preserves multi-line PEM keys, keeps source files when keepFile is true, and supports multi-field cards",
  () =>
    withService(({ service, tempDir }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userFile = path.join(tempDir, "user.txt");
        const keyFile = path.join(tempDir, "private.pem");
        const pem = "-----BEGIN KEY-----\nLINE1\nLINE2\n-----END KEY-----";
        yield* fs.writeFileString(userFile, "admin-user\n");
        yield* fs.writeFileString(keyFile, `${pem}\n`);

        const delivered = yield* service.deliver({
          threadId,
          providerInstanceId: instanceId,
          input: {
            label: "SSH Credentials",
            reason: "Generated deploy credentials",
            fields: [
              { label: "Username", file: userFile },
              { label: "Private Key", file: keyFile },
            ],
            keepFile: true,
          },
        });

        assert.strictEqual(delivered.sourceFilesDeleted, false);
        assert.strictEqual(yield* fs.exists(userFile), true);
        assert.strictEqual(yield* fs.exists(keyFile), true);

        const read = yield* service.read({ threadId, turnItemId: delivered.turnItemId });
        assert.deepStrictEqual(read.values, { "0": "admin-user", "1": `${pem}\n` });
      }),
    ),
);

it.effect("expires delivered secrets after 24 hours and removes them from the store", () =>
  withService(({ service, tempDir, secretsDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const secretFile = path.join(tempDir, "expiring.txt");
      yield* fs.writeFileString(secretFile, "short-lived-token");

      const delivered = yield* service.deliver({
        threadId,
        providerInstanceId: instanceId,
        input: {
          label: "Expiring Token",
          reason: "Expires in 24h",
          file: secretFile,
        },
      });

      yield* TestClock.adjust(`${SECRET_DELIVERY_TTL_MS + 1_000} millis`);

      const err = yield* service
        .read({ threadId, turnItemId: delivered.turnItemId })
        .pipe(Effect.flip);
      assert.strictEqual(err.reason, "expired");

      const remaining = (yield* fs.readDirectory(secretsDir)).filter(
        (name) => name.startsWith("secret-delivery-") && name !== "secret-delivery-salt.bin",
      );
      assert.deepStrictEqual(remaining, []);
    }),
  ),
);

it.effect(
  "rejects relative paths, store-directory paths, empty files, oversized files, and cleans up on record failure",
  () =>
    withService(
      ({ service, tempDir, secretsDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const relErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Bad", reason: "Relative", file: "relative.txt" },
            })
            .pipe(Effect.flip);
          assert.strictEqual(relErr.reason, "invalid_path");

          const storeFile = path.join(secretsDir, "inside.txt");
          yield* fs.writeFileString(storeFile, "nope");
          const storeErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Bad", reason: "In store", file: storeFile },
            })
            .pipe(Effect.flip);
          assert.strictEqual(storeErr.reason, "invalid_path");

          const emptyFile = path.join(tempDir, "empty.txt");
          yield* fs.writeFileString(emptyFile, "   \n");
          const emptyErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Bad", reason: "Empty", file: emptyFile },
            })
            .pipe(Effect.flip);
          assert.strictEqual(emptyErr.reason, "empty_file");

          const bigFile = path.join(tempDir, "big.txt");
          yield* fs.writeFileString(bigFile, "a".repeat(SECRET_DELIVERY_MAX_BYTES + 1));
          const bigErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Bad", reason: "Too big", file: bigFile },
            })
            .pipe(Effect.flip);
          assert.strictEqual(bigErr.reason, "file_too_large");

          const goodFile = path.join(tempDir, "good.txt");
          yield* fs.writeFileString(goodFile, "value-when-record-fails");
          const recordErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Fails Record", reason: "Clean rollback", file: goodFile },
            })
            .pipe(Effect.flip);
          assert.strictEqual(recordErr.reason, "record_failed");
          assert.strictEqual(yield* fs.exists(goodFile), true);
          const storedEntries = (yield* fs.readDirectory(secretsDir)).filter(
            (name) => name.startsWith("secret-delivery-") && name !== "secret-delivery-salt.bin",
          );
          assert.deepStrictEqual(storedEntries, []);
        }),
      { failedRecords: 1 },
    ),
);

it.effect(
  "rejects symlinks, preserves trailing-whitespace filenames, and skips deletion when a file is replaced",
  () =>
    withService(
      ({ service, tempDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const target = path.join(tempDir, "real-secret.txt");
          const link = path.join(tempDir, "link-secret.txt");
          yield* fs.writeFileString(target, "real-secret-value");
          yield* fs.symlink(target, link);

          const symErr = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: { label: "Symlink", reason: "Must reject", file: link },
            })
            .pipe(Effect.flip);
          assert.strictEqual(symErr.reason, "invalid_path");
          assert.strictEqual(yield* fs.exists(target), true);
          assert.strictEqual(yield* fs.exists(link), true);

          const spacedPath = path.join(tempDir, "spaced.txt ");
          yield* fs.writeFileString(spacedPath, "spaced-secret-value");
          const decodedInput = yield* decodeDeliverSecretInput({
            label: "Spaced",
            reason: "Preserves trailing whitespace in filename",
            file: spacedPath,
          });
          assert.strictEqual(decodedInput.file, spacedPath);

          const swapped = path.join(tempDir, "swapped.txt");
          yield* fs.writeFileString(swapped, "original");
          const delivered = yield* service.deliver({
            threadId,
            providerInstanceId: instanceId,
            input: { label: "Swapped", reason: "Replaced mid-flight", file: swapped },
          });
          assert.strictEqual(delivered.sourceFilesDeleted, false);
          assert.isDefined(delivered.warning);
          assert.strictEqual(yield* fs.readFileString(swapped), "replacement-content");
          const read = yield* service.read({ threadId, turnItemId: delivered.turnItemId });
          assert.deepStrictEqual(read.values, { "": "original" });
        }),
      {
        onBeforeRecord: (fs, tempDir) =>
          Effect.gen(function* () {
            const swapped = `${tempDir}/swapped.txt`;
            if (yield* fs.exists(swapped).pipe(Effect.orElseSucceed(() => false))) {
              yield* fs.remove(swapped).pipe(Effect.ignore);
              yield* fs.writeFileString(swapped, "replacement-content").pipe(Effect.ignore);
            }
          }),
      },
    ),
);

it.effect(
  "marks deliver_secret destructive and rejects non-full-access callers before reading files",
  () =>
    withService(
      ({ tempDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const secretFile = path.join(tempDir, "restricted.txt");
          yield* fs.writeFileString(secretFile, "must-not-read");

          const tool = SecretDeliveryTools.SecretDeliveryToolkit.tools[DELIVER_SECRET_TOOL_NAME];
          assert.strictEqual(Context.getOrUndefined(tool.annotations, Tool.Destructive), true);

          const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            requestNamespace: "test",
            thread: {
              threadId,
              providerInstanceId: instanceId,
              providerSessionId,
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          });
          const toolLayer = Layer.mergeAll(
            McpToolAccess.HandlersLayer.layer(SecretDeliveryTools.layerHandlers).pipe(
              Layer.provide(ProviderContinuationRequests.layer),
            ),
            scopeLayer,
            ProviderContinuationRequests.layer,
          );
          const result = yield* Effect.gen(function* () {
            const toolkit = yield* SecretDeliveryTools.SecretDeliveryToolkit;
            return yield* toolkit
              .handle(DELIVER_SECRET_TOOL_NAME, {
                label: "Denied",
                reason: "Auto mode cannot read local files",
                file: secretFile,
              })
              .pipe(Stream.unwrap, Stream.runCollect);
          }).pipe(Effect.provide(toolLayer));
          const outcome = result.at(-1);
          assert.isDefined(outcome);
          assert.strictEqual(outcome.isFailure, true);
          assert.strictEqual(
            (outcome.result as { readonly code?: string }).code,
            "capability_denied",
          );
          assert.strictEqual(yield* fs.exists(secretFile), true);
        }),
      { runtimeMode: "auto" },
    ),
);

it.effect.each(["completed", "rolled_back"] as const)(
  "rejects recording and keeps the source file when the run becomes %s before record dispatch",
  (finalStatus) =>
    withService(
      ({ service, tempDir, secretsDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const secretFile = path.join(tempDir, `${finalStatus}-secret.txt`);
          yield* fs.writeFileString(secretFile, "must-not-delete-after-run-ends");

          const err = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: {
                label: "Late Secret",
                reason: "Run ended before record",
                file: secretFile,
              },
            })
            .pipe(Effect.flip);

          assert.strictEqual(err.reason, "record_failed");
          assert.strictEqual(yield* fs.exists(secretFile), true);
          const storedEntries = (yield* fs.readDirectory(secretsDir)).filter(
            (name) => name.startsWith("secret-delivery-") && name !== "secret-delivery-salt.bin",
          );
          assert.deepStrictEqual(storedEntries, []);
        }),
      {
        onBeforeRecord: (_fs, _tempDir, projections) =>
          projections
            .apply({
              id: EventId.make(`run-${finalStatus}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make("message-1"),
                rootNodeId,
                activeAttemptId: attemptId,
                status: finalStatus,
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            })
            .pipe(Effect.orDie),
      },
    ),
);

it.effect(
  "rejects recording and keeps the source file when Stop was requested on a still-running run",
  () =>
    withService(
      ({ service, tempDir, secretsDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const secretFile = path.join(tempDir, "stopped-secret.txt");
          yield* fs.writeFileString(secretFile, "must-not-delete-while-stopping");

          const err = yield* service
            .deliver({
              threadId,
              providerInstanceId: instanceId,
              input: {
                label: "Stopped Secret",
                reason: "Run was stopped before record",
                file: secretFile,
              },
            })
            .pipe(Effect.flip);

          assert.strictEqual(err.reason, "record_failed");
          assert.strictEqual(yield* fs.exists(secretFile), true);
          const storedEntries = (yield* fs.readDirectory(secretsDir)).filter(
            (name) => name.startsWith("secret-delivery-") && name !== "secret-delivery-salt.bin",
          );
          assert.deepStrictEqual(storedEntries, []);
        }),
      {
        onBeforeRecord: (_fs, _tempDir, projections) =>
          projections
            .apply({
              id: EventId.make("run-stop-requested"),
              type: "turn-item.updated",
              threadId,
              runId,
              nodeId: rootNodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:stop-request:1"),
                threadId,
                runId,
                nodeId: rootNodeId,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: "Stop requested",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "run_interrupt_request",
                message: "Stop requested",
              },
            })
            .pipe(Effect.orDie),
      },
    ),
);
