import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import {
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { type AcpAdapterFlavor, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import {
  bindAntigravityRuntimeState,
  makeAntigravitySessionStateRecorder,
  readAntigravityRuntimeState,
  readAntigravitySessionState,
} from "./antigravityCliRuntime.ts";

const withoutProfileHooks = ({
  onTurnRuntimeReady: _onTurnRuntimeReady,
  watchPromptOutcome: _watchPromptOutcome,
  readPromptHistoryEpoch: _readPromptHistoryEpoch,
  subagentsOutlivingPrompt: _subagentsOutlivingPrompt,
  outlivingSubagentsAtWork: _outlivingSubagentsAtWork,
  toolMayChangeOutlivingSubagents: _toolMayChangeOutlivingSubagents,
  readSubagentTranscript: _readSubagentTranscript,
  hasPendingReply: _hasPendingReply,
  executedModel: _executedModel,
  foregroundIdleEarlyRelease: _foregroundIdleEarlyRelease,
  ...profileless
}: AcpAdapterFlavor): AcpAdapterFlavor => profileless;

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapter bound runtime state and session state", () => {
  it.effect(
    "routes all 7 live hooks through bound runtime state and memoizes session state writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const random = yield* SecureRandom.SecureRandom;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-bound-hooks-" });
        const cliRoot = path.join(tmp, "custom-home", ".gemini");
        const cliApp = path.join(cliRoot, "antigravity-cli");
        const sessionId = "7d40e54d-5977-4239-940b-246cdd81a12b";
        const childId = "a357bf2720914589dd1ec49f7a816115";
        const boundState = {
          runtime: "cli" as const,
          root: cliRoot,
          appFolder: "antigravity-cli" as const,
        };

        // Populate CLI conversations + brain files so every hook proves it read from boundState.
        yield* fs.makeDirectory(path.join(cliApp, "conversations"), { recursive: true });
        yield* fs.makeDirectory(
          path.join(cliApp, "brain", sessionId, ".system_generated", "logs"),
          {
            recursive: true,
          },
        );
        yield* fs.makeDirectory(
          path.join(cliApp, "brain", sessionId, ".system_generated", "messages"),
          { recursive: true },
        );
        yield* fs.makeDirectory(
          path.join(cliApp, "brain", sessionId, ".system_generated", "subagents"),
          { recursive: true },
        );
        yield* fs.makeDirectory(path.join(cliApp, "brain", childId, ".system_generated", "logs"), {
          recursive: true,
        });
        yield* fs.makeDirectory(
          path.join(cliApp, "brain", childId, ".system_generated", "messages"),
          { recursive: true },
        );
        const dbPath = path.join(cliApp, "conversations", `${sessionId}.db`);
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(0, 14, 3, Buffer.from("hello"));
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(1, 15, 3, Buffer.from("world"));
        } finally {
          db.close();
        }
        yield* fs.writeFileString(
          path.join(cliApp, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"),
          `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-bound-model", content: "ok" })}\n`,
        );
        yield* fs.writeFileString(
          path.join(cliApp, "brain", sessionId, ".system_generated", "messages", "wake.json"),
          JSON.stringify({ id: "wake", priority: "MESSAGE_PRIORITY_HIGH", sender: "system" }),
        );
        yield* fs.writeFileString(
          path.join(
            cliApp,
            "brain",
            sessionId,
            ".system_generated",
            "subagents",
            `${childId}.json`,
          ),
          JSON.stringify({
            conversationId: childId,
            subagentDescriptor: { typeName: "research", role: "Bound Worker" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* fs.writeFileString(
          path.join(cliApp, "brain", childId, ".system_generated", "messages", "launch.json"),
          JSON.stringify({
            sender: sessionId,
            content: "Check bound",
            sourceMetadata: {
              tool: {
                conversationId: sessionId,
                toolCall: { id: "call_bound", name: "invoke_subagent" },
              },
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(cliApp, "brain", childId, ".system_generated", "logs", "transcript.jsonl"),
          `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "bound child done" })}\n`,
        );

        const baseRuntime = {
          start: () =>
            Effect.succeed({
              sessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId },
              modelConfigId: "model",
            }),
          loadSession: () => Effect.die("unused"),
          resumeSession: () => Effect.die("unused"),
          forkSession: () => Effect.die("unused"),
          closeSession: () => Effect.void,
          setMode: () => Effect.succeed({}),
          getModeState: Effect.undefined,
          getConfigOptions: Effect.succeed([]),
          getEvents: () => Stream.empty,
          drainEvents: Effect.void,
          setModel: () => Effect.void,
          setConfigOption: () => Effect.succeed({ configOptions: [] }),
          prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          cancel: Effect.void,
          handleSessionUpdate: () => Effect.void,
          handleRequestPermission: () => Effect.void,
          handleElicitation: () => Effect.void,
          handleReadTextFile: () => Effect.void,
          handleWriteTextFile: () => Effect.void,
          handleCreateTerminal: () => Effect.void,
          handleTerminalOutput: () => Effect.void,
          handleTerminalWaitForExit: () => Effect.void,
          handleTerminalKill: () => Effect.void,
          handleTerminalRelease: () => Effect.void,
          handleUnknownExtRequest: () => Effect.void,
          extMethod: () => Effect.die("unused"),
          extNotification: () => Effect.die("unused"),
          initialize: () => Effect.succeed({ protocolVersion: 1 }),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const wrappedFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-bound"),
          profileDirectory: path.join(tmp, "unused-profile"),
          // Prove bound runtime state bypasses options.runtimeState completely.
          runtimeState: Effect.die("options.runtimeState must not be evaluated for bound runtimes"),
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: () =>
            Effect.succeed(bindAntigravityRuntimeState({ ...baseRuntime }, boundState)),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          rememberSessionState: yield* makeAntigravitySessionStateRecorder,
          random,
          fileSystem: fs,
          path,
          host,
        });

        const wrappedRuntime = yield* wrappedFlavor.makeRuntime({
          cwd: tmp,
          mcpServers: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: tmp,
          }),
          clientCapabilities: {},
          clientInfo: { name: "t3-test", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
        });
        assert.deepEqual(readAntigravityRuntimeState(wrappedRuntime), boundState);

        // Verify all 7 live hooks read from wrappedRuntime's boundState.
        const epoch = yield* wrappedFlavor.readPromptHistoryEpoch!(
          sessionId,
          undefined,
          wrappedRuntime,
        );
        assert.equal(epoch.kind, "present");
        const checkOutcome = yield* wrappedFlavor.watchPromptOutcome!(
          sessionId,
          undefined,
          wrappedRuntime,
        );
        assert.isUndefined(yield* checkOutcome({ stopReason: "end_turn" }));
        assert.deepEqual(
          yield* wrappedFlavor.subagentsOutlivingPrompt!({
            sessionId,
            nativeTaskIds: ["call_bound"],
            runtime: wrappedRuntime,
          }),
          { atWork: ["call_bound"], parked: [], ended: [] },
        );
        assert.deepEqual(
          yield* wrappedFlavor.outlivingSubagentsAtWork!({
            sessionId,
            runtime: wrappedRuntime,
          }),
          [
            {
              nativeTaskId: "call_bound",
              childSessionId: childId,
              title: "Bound Worker",
              prompt: "Check bound",
              parked: false,
            },
          ],
        );
        const transcript = yield* wrappedFlavor.readSubagentTranscript!({
          sessionId,
          nativeTaskId: "call_bound",
          childSessionId: null,
          launch: { title: "Bound Worker", prompt: "Check bound" },
          siblings: [],
          finalize: true,
          runtime: wrappedRuntime,
        });
        assert.equal(transcript.entries.length, 1);
        assert.isTrue(yield* wrappedFlavor.hasPendingReply!(sessionId, wrappedRuntime));
        assert.equal(
          yield* wrappedFlavor.executedModel!(sessionId, wrappedRuntime),
          "gemini-bound-model",
        );

        // onTurnRuntimeReady persists once, then memoizes subsequent calls (skipping disk I/O).
        yield* wrappedFlavor.onTurnRuntimeReady!({ sessionId, runtime: wrappedRuntime });
        assert.deepEqual(
          yield* readAntigravitySessionState({ stateDir: host.paths.stateDir, sessionId }),
          { _tag: "found", state: { root: boundState.root, appFolder: boundState.appFolder } },
        );
        yield* fs.remove(path.join(host.paths.stateDir, "antigravity-session-states"), {
          recursive: true,
          force: true,
        });
        yield* wrappedFlavor.onTurnRuntimeReady!({ sessionId, runtime: wrappedRuntime });
        assert.deepEqual(
          yield* readAntigravitySessionState({ stateDir: host.paths.stateDir, sessionId }),
          { _tag: "missing" },
        );
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "cleans up quarantine/buffers/waiting approvals on onTurnRuntimeReady refusal and drops live unrouted wakes without corrupting loaded history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const random = yield* SecureRandom.SecureRandom;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-refusal-wake-" });
        const instanceId = ProviderInstanceId.make("antigravity-refusal-test");
        const threadId = ThreadId.make("thread-antigravity-refusal");
        const sessionId = "session-refusal-1";
        let updateHandler:
          | ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>)
          | undefined;
        let permissionHandler:
          | ((
              request: EffectAcpSchema.RequestPermissionRequest,
              context: { readonly requestId: string },
            ) => Effect.Effect<EffectAcpSchema.RequestPermissionResponse>)
          | undefined;
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        let failReady = true;
        let loadReplays = false;

        const makeMockRuntime = (): AcpSessionRuntime.AcpSessionRuntime["Service"] =>
          ({
            start: () =>
              Effect.succeed({
                sessionId,
                initializeResult: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                },
                sessionSetupResult: { sessionId },
                modelConfigId: "model",
              }),
            loadSession: (targetSessionId: string) =>
              Effect.gen(function* () {
                if (loadReplays && updateHandler !== undefined) {
                  yield* updateHandler({
                    sessionId: targetSessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "loaded history reply" },
                    },
                  });
                }
                return {
                  sessionId: targetSessionId,
                  initializeResult: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  },
                  sessionSetupResult: { sessionId: targetSessionId },
                  modelConfigId: "model",
                };
              }),
            resumeSession: (targetSessionId: string) =>
              Effect.succeed({
                sessionId: targetSessionId,
                initializeResult: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                },
                sessionSetupResult: { sessionId: targetSessionId },
                modelConfigId: "model",
              }),
            forkSession: () => Effect.die("unused"),
            closeSession: () => Effect.void,
            setMode: () => Effect.succeed({}),
            getModeState: Effect.undefined,
            getConfigOptions: Effect.succeed([]),
            getEvents: () => Stream.empty,
            drainEvents: Effect.void,
            setModel: () => Effect.void,
            setConfigOption: () => Effect.succeed({ configOptions: [] }),
            prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
            cancel: Effect.void,
            handleSessionUpdate: (handler: NonNullable<typeof updateHandler>) =>
              Effect.sync(() => {
                updateHandler = handler;
              }),
            handleRequestPermission: (handler: NonNullable<typeof permissionHandler>) =>
              Effect.sync(() => {
                permissionHandler = handler;
              }),
            handleElicitation: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            extMethod: () => Effect.die("unused"),
            extNotification: () => Effect.die("unused"),
            initialize: () =>
              Effect.succeed({
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
              }),
          }) as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

        const baseFlavor = withoutProfileHooks(
          makeAntigravityAcpAdapterFlavor({
            instanceId,
            profileDirectory: tmp,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: () => Effect.succeed(makeMockRuntime()),
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
            random,
            fileSystem: fs,
            path,
            host,
          }),
        );

        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          continuationRequests: {
            offer: (request) => Effect.sync(() => void offers.push(request)),
          },
          flavor: {
            ...baseFlavor,
            onTurnRuntimeReady: () =>
              failReady
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: baseFlavor.driver,
                      detail: "simulated persistence refusal",
                    }),
                  )
                : Effect.void,
          },
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: tmp,
        });
        const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-refusal"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        // 1. Live unrouted wake before any turn (lastTurnRoute === null, loadingSessionId === null):
        // must NOT buffer, NOT offer continuation, and NOT misroute into recordLoadedHistory.
        yield* updateHandler!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "stray live unrouted wake" },
          },
        });
        assert.equal(offers.length, 0);
        const beforeLoad = yield* session.readThreadSnapshot!({ providerThread });
        assert.deepEqual(beforeLoad.messages, []);

        // 2. History replay during session/load (loadingSessionId === targetSessionId,
        // lastTurnRoute === null) still records into loaded history intact.
        loadReplays = true;
        const loadedSessionId = "session-loaded-history";
        const loadedProviderThread = {
          ...providerThread,
          nativeThreadRef: {
            ...providerThread.nativeThreadRef!,
            nativeId: loadedSessionId,
          },
        };
        const loaded = yield* session.readThreadSnapshot!({
          providerThread: loadedProviderThread,
        });
        assert.deepEqual(
          loaded.messages.map((message) => message.text),
          ["loaded history reply"],
        );
        loadReplays = false;

        // 3. Detached approval arriving while no turn is active waits on turnAttached, then
        // unblocks as cancelled when onTurnRuntimeReady refuses startTurn.
        const approvalFiber = yield* permissionHandler!(
          {
            sessionId: loadedSessionId,
            toolCall: { toolCallId: "call_wait", title: "Run command" },
            options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
          },
          { requestId: "req-wait-1" },
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        const now = yield* DateTime.now;
        const refusal = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread: loadedProviderThread,
              instanceId,
              now,
              ordinal: 1,
              messageText: "First attempt",
              modelSelection,
              runtimePolicy,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refusal));
        if (Exit.isFailure(refusal)) {
          const refusalErr = Cause.squash(refusal.cause);
          assert.equal(
            (refusalErr as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
            true,
          );
        }
        const approvalOutcome = yield* Fiber.join(approvalFiber);
        assert.equal(approvalOutcome.outcome.outcome, "cancelled");

        // Post-refusal wake frames are dropped by stoppedRunQuarantine.
        yield* updateHandler!({
          sessionId: loadedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "trailing post-refusal wake" },
          },
        });
        assert.equal(offers.length, 0);

        // Explicit session/load while quarantined still records untagged loaded history.
        loadReplays = true;
        const postRefusalSessionId = "session-loaded-after-refusal";
        const postRefusalSnapshot = yield* session.readThreadSnapshot!({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              ...providerThread.nativeThreadRef!,
              nativeId: postRefusalSessionId,
            },
          },
        });
        assert.deepEqual(
          postRefusalSnapshot.messages.map((message) => message.text),
          ["loaded history reply"],
        );
        loadReplays = false;

        // 4. Subsequent valid turn clears stoppedRunQuarantine and succeeds.
        failReady = false;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread: loadedProviderThread,
            instanceId,
            now,
            ordinal: 2,
            messageText: "Second attempt",
            modelSelection,
            runtimePolicy,
          }),
        );
        const terminal = yield* session.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(terminal));
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "updates subagent.task.parentNodeId and subagent.runtime on steering_restart wake",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const random = yield* SecureRandom.SecureRandom;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-steering-subagent-" });
        const instanceId = ProviderInstanceId.make("antigravity-steering-subagent");
        const threadId = ThreadId.make("thread-steering-subagent");
        const sessionId = "session-steering-1";
        let updateHandler:
          | ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>)
          | undefined;
        const spawnedRuntimes: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
        const transcriptRuntimes: Array<
          AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined
        > = [];
        let outlivingIds: ReadonlyArray<string> = [];

        const promptReturned = yield* Queue.unbounded<void>();
        const turnTerminals = yield* Queue.unbounded<void>();
        const makeMockRuntime = (): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
          const mock = {
            start: () =>
              Effect.succeed({
                sessionId,
                initializeResult: { protocolVersion: 1 },
                sessionSetupResult: { sessionId },
                modelConfigId: "model",
              }),
            newSession: () =>
              Effect.succeed({
                sessionId,
                initializeResult: { protocolVersion: 1 },
                sessionSetupResult: { sessionId },
                modelConfigId: "model",
              }),
            loadSession: () => Effect.die("unused"),
            resumeSession: () => Effect.die("unused"),
            forkSession: () => Effect.die("unused"),
            closeSession: () => Effect.void,
            setMode: () => Effect.succeed({}),
            getModeState: Effect.undefined,
            getConfigOptions: Effect.succeed([]),
            configOptionChanges: Stream.empty,
            getEvents: () => Stream.empty,
            drainEvents: Effect.void,
            setModel: () => Effect.void,
            setConfigOption: () => Effect.succeed({ configOptions: [] }),
            prompt: () =>
              Effect.gen(function* () {
                if (spawnedRuntimes.length === 1 && updateHandler !== undefined) {
                  yield* updateHandler({
                    sessionId,
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "call_sub_1",
                      kind: "other",
                      title: "Run invoke_subagent",
                      status: "completed",
                      rawInput: { TypeName: "research", Role: "Worker", Prompt: "Check" },
                    },
                  });
                }
                yield* Queue.offer(promptReturned, undefined);
                return { stopReason: "end_turn" as const };
              }),
            cancel: Effect.void,
            handleSessionUpdate: (handler: NonNullable<typeof updateHandler>) =>
              Effect.sync(() => {
                updateHandler = handler;
              }),
            handleRequestPermission: () => Effect.void,
            handleElicitation: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            extMethod: () => Effect.die("unused"),
            extNotification: () => Effect.die("unused"),
            initialize: () => Effect.succeed({ protocolVersion: 1 }),
          } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          spawnedRuntimes.push(mock);
          return mock;
        };

        const baseFlavor = withoutProfileHooks(
          makeAntigravityAcpAdapterFlavor({
            instanceId,
            profileDirectory: tmp,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: () => Effect.succeed(makeMockRuntime()),
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
            random,
            fileSystem: fs,
            path,
            host,
          }),
        );

        const adapter = yield* makeAcpAdapter({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            ...baseFlavor,
            subagentsOutlivingPrompt: () =>
              Effect.succeed({ atWork: outlivingIds, parked: [], ended: [] }),
            readSubagentTranscript: (input) =>
              Effect.sync(() => {
                transcriptRuntimes.push(input.runtime);
                return { entries: [] };
              }),
          },
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: tmp,
        });
        const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-steering-subagent"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const collected: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const collector = yield* session.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              collected.push(event);
              if (event.type === "turn.terminal") {
                yield* Queue.offer(turnTerminals, undefined);
              }
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Turn 1 (attempt 1): launches subagent then goes idle so it sits in idleOutlivingSubagents.
        const now = yield* DateTime.now;
        const sharedRunId = RunId.make("run-steered-shared");
        const nodeAttempt1 = NodeId.make("node-attempt-1");
        const nodeAttempt2 = NodeId.make("node-attempt-2");
        yield* session.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            now,
            ordinal: 1,
            messageText: "Attempt 1",
            modelSelection,
            runtimePolicy,
          }),
          runId: sharedRunId,
          attemptId: RunAttemptId.make("attempt-1"),
          rootNodeId: nodeAttempt1,
        });
        yield* Queue.take(promptReturned);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(turnTerminals);
        yield* Effect.yieldNow;

        // Turn 2 (steering_restart on SAME runId, NEW rootNodeId): subagent wakes up.
        outlivingIds = ["call_sub_1"];
        yield* session.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            now,
            ordinal: 2,
            messageText: "Steered attempt 2",
            modelSelection,
            runtimePolicy,
          }),
          runId: sharedRunId,
          attemptId: RunAttemptId.make("attempt-2"),
          rootNodeId: nodeAttempt2,
        });
        yield* Queue.take(promptReturned);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        outlivingIds = [];
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(collector);

        const woken = collected.find(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_sub_1" &&
            event.subagent.parentNodeId === nodeAttempt2,
        );
        assert.isDefined(woken);
        assert.isAbove(transcriptRuntimes.length, 0);
        assert.isTrue(transcriptRuntimes.every((rt) => rt !== undefined));
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "omits profile hooks when neither profileDirectory nor runtimeState is provided and attaches them for runtimeState alone",
    () =>
      Effect.gen(function* () {
        const baseOptions = {
          instanceId: ProviderInstanceId.make("antigravity-optional-profile"),
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: () => Effect.die("unused"),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          random: yield* SecureRandom.SecureRandom,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          host: yield* ProviderHost.ProviderHost,
        } satisfies Parameters<typeof makeAntigravityAcpAdapterFlavor>[0];

        const profileless = makeAntigravityAcpAdapterFlavor(baseOptions);
        assert.isUndefined(profileless.onTurnRuntimeReady);
        assert.isUndefined(profileless.watchPromptOutcome);
        assert.isUndefined(profileless.readPromptHistoryEpoch);
        assert.isUndefined(profileless.subagentsOutlivingPrompt);
        assert.isUndefined(profileless.outlivingSubagentsAtWork);
        assert.isUndefined(profileless.toolMayChangeOutlivingSubagents);
        assert.isUndefined(profileless.readSubagentTranscript);
        assert.isUndefined(profileless.hasPendingReply);
        assert.isUndefined(profileless.executedModel);
        assert.isUndefined(profileless.foregroundIdleEarlyRelease);

        const runtimeStateOnly = makeAntigravityAcpAdapterFlavor({
          ...baseOptions,
          runtimeState: Effect.succeed({
            runtime: "cli",
            root: "/tmp/cli-home/.gemini",
            appFolder: "antigravity-cli",
          }),
        });
        assert.isDefined(runtimeStateOnly.onTurnRuntimeReady);
        assert.isDefined(runtimeStateOnly.watchPromptOutcome);
        assert.isDefined(runtimeStateOnly.readPromptHistoryEpoch);
        assert.isDefined(runtimeStateOnly.subagentsOutlivingPrompt);
        assert.isDefined(runtimeStateOnly.outlivingSubagentsAtWork);
        assert.isDefined(runtimeStateOnly.toolMayChangeOutlivingSubagents);
        assert.isDefined(runtimeStateOnly.readSubagentTranscript);
        assert.isDefined(runtimeStateOnly.hasPendingReply);
        assert.isDefined(runtimeStateOnly.executedModel);
        assert.isDefined(runtimeStateOnly.foregroundIdleEarlyRelease);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );
});
