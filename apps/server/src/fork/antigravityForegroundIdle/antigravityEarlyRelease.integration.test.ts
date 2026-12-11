// @effect-diagnostics nodeBuiltinImport:off -- integration test creates temporary SQLite and filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import { makeAntigravityAdapterV2 } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapterV2 foreground-idle early release integration", () => {
  it.live(
    "early-releases P1 via real Antigravity disk sandwich (SQLite + transcript + inbox) so queued P2 runs while bg work is active",
    () =>
      Effect.gen(function* () {
        const profileDir = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-int-")),
        );
        const sid = "sess-int-1";
        const base = NodePath.join(profileDir, "antigravity-acp");
        const convDir = NodePath.join(base, "conversations");
        const logsDir = NodePath.join(base, "brain", sid, ".system_generated", "logs");
        NodeFS.mkdirSync(convDir, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const writeDisk = (
          summary: { status: string; notFullyIdle: number; stepCount: number },
          transcriptTail: unknown,
          steps: ReadonlyArray<{ idx: number; stepType: number; status: number }>,
        ) => {
          const sdb = new NodeSqlite.DatabaseSync(NodePath.join(base, "conversation_summaries.db"));
          try {
            sdb.exec(`
              CREATE TABLE IF NOT EXISTS conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                status TEXT NOT NULL DEFAULT "",
                not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0
              );
            `);
            sdb
              .prepare(
                "INSERT OR REPLACE INTO conversation_summaries (conversation_id, status, not_fully_idle, step_count) VALUES (?, ?, ?, ?)",
              )
              .run(sid, summary.status, summary.notFullyIdle, summary.stepCount);
          } finally {
            sdb.close();
          }
          NodeFS.writeFileSync(
            NodePath.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify(transcriptTail)}\n`,
            "utf8",
          );
          const cdb = new NodeSqlite.DatabaseSync(NodePath.join(convDir, `${sid}.db`));
          try {
            cdb.exec(`
              CREATE TABLE IF NOT EXISTS steps (
                idx INTEGER PRIMARY KEY,
                step_type INTEGER NOT NULL,
                status INTEGER,
                step_payload BLOB
              );
              DELETE FROM steps;
            `);
            const ins = cdb.prepare(
              "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, NULL)",
            );
            for (const row of steps) ins.run(row.idx, row.stepType, row.status);
          } finally {
            cdb.close();
          }
        };

        try {
          let updateHandler:
            | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
            | undefined;
          const promptResponses: Array<
            Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
          > = [];
          const promptDispatchedQueue = yield* Queue.unbounded<number>();
          const init: EffectAcpSchema.InitializeResponse = {
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.24" },
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {} },
              promptCapabilities: { image: true },
            },
          };
          const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-test",
              options: [{ value: "gemini-test", name: "Gemini Test" }],
            },
          ];
          const startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
            sessionId: sid,
            modelConfigId: "model",
            initializeResult: init,
            sessionSetupResult: { sessionId: sid, configOptions },
          };

          const runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
            handleRequestPermission: () => Effect.void,
            handleElicitation: () => Effect.void,
            handleMcpConnect: () => Effect.void,
            handleMcpMessage: () => Effect.void,
            handleMcpDisconnect: () => Effect.void,
            handleMcpNotification: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                updateHandler = handler;
              }),
            handleElicitationComplete: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            handleUnknownExtNotification: () => Effect.void,
            handleExtRequest: () => Effect.void,
            handleExtNotification: () => Effect.void,
            initialize: () => Effect.succeed(init),
            newSession: () => Effect.succeed(startResult),
            start: () => Effect.succeed(startResult),
            getEvents: () => Stream.empty,
            drainEvents: Effect.void,
            getModeState: Effect.undefined,
            getConfigOptions: Effect.succeed(configOptions),
            configOptionChanges: Stream.empty,
            loadSession: () => Effect.succeed(startResult),
            resumeSession: () => Effect.succeed(startResult),
            forkSession: () => Effect.succeed(startResult),
            listSessions: () => Effect.succeed({ sessions: [] }),
            closeSession: () => Effect.succeed({}),
            deleteSession: () => Effect.succeed({}),
            listProviders: Effect.succeed({ providers: [] }),
            setProvider: () => Effect.succeed({}),
            disableProvider: () => Effect.succeed({}),
            logout: Effect.succeed({}),
            prompt: (_payload, opts) =>
              Effect.gen(function* () {
                const res = yield* Deferred.make<
                  EffectAcpSchema.PromptResponse,
                  EffectAcpErrors.AcpError
                >();
                promptResponses.push(res);
                yield* Queue.offer(promptDispatchedQueue, promptResponses.length);
                if (opts?.dispatched !== undefined)
                  yield* Deferred.succeed(opts.dispatched, undefined);
                return yield* Deferred.await(res);
              }),
            cancel: Effect.void,
            containAfterClose: Effect.void,
            setMode: () => Effect.succeed({}),
            setSessionModel: () => Effect.succeed({}),
            setConfigOption: () => Effect.succeed({ configOptions }),
            setModel: () => Effect.void,
            request: () => Effect.succeed({}),
            notify: () => Effect.void,
          };

          const selfInvocation = yield* resolveSelfInvocation();
          const adapter = yield* makeAntigravityAdapterV2({
            instanceId: ProviderInstanceId.make("agy-int"),
            selfInvocation,
            makeRuntime: () => Effect.succeed(runtime),
            withProcess: (_close, effect) => effect,
            defaultModel: Effect.succeed("gemini-test"),
            profileDirectory: profileDir,
            continuationRequests: { offer: () => Effect.void },
          });

          const session = yield* adapter.openSession({
            threadId: ThreadId.make("thread-int"),
            providerSessionId: ProviderSessionId.make("psess-int"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("agy-int"),
              model: "gemini-test",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: profileDir,
            },
          });

          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* session.events.pipe(
            Stream.runForEach((e) => Queue.offer(eventQueue, e).pipe(Effect.asVoid)),
            Effect.forkScoped,
          );
          const thread = yield* session.ensureThread({
            threadId: ThreadId.make("thread-int"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("agy-int"),
              model: "gemini-test",
            },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: profileDir,
            },
          });

          const takeTerminal = Effect.gen(function* () {
            while (true) {
              const e = yield* Queue.take(eventQueue);
              if (e.type === "turn.terminal") return e;
            }
          });

          // Start P1 (starts run_workflow, writes disk idle-wait state)
          const now = DateTime.makeUnsafe(0);
          const modelSelection = {
            instanceId: ProviderInstanceId.make("agy-int"),
            model: "gemini-test",
          } as const;
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd: profileDir,
          };
          yield* session.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread-int"),
              providerThread: thread,
              instanceId: ProviderInstanceId.make("agy-int"),
              modelSelection,
              runtimePolicy,
              now,
              ordinal: 1,
              messageText: "run async workflow",
            }),
          );
          assert.strictEqual(yield* Queue.take(promptDispatchedQueue), 1);

          // Simulate agy flushing IDLE + not_fully_idle=1 + DONE PLANNER_RESPONSE on disk
          writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 4 },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
            ],
          );

          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "wf-call-1",
              kind: "other",
              title: "Run run_workflow",
              status: "in_progress",
              rawInput: { WaitMsBeforeAsync: 0 },
            },
          });
          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Workflow launched." },
            },
          });

          const term1Fiber = yield* Effect.forkChild(takeTerminal);
          const term1 = yield* Fiber.join(term1Fiber);
          assert.strictEqual(term1.status, "completed");

          // P2 runs immediately while P1's wire prompt is still held open!
          yield* session.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread-int"),
              providerThread: thread,
              instanceId: ProviderInstanceId.make("agy-int"),
              modelSelection,
              runtimePolicy,
              now,
              ordinal: 2,
              messageText: "second queued message",
            }),
          );
          assert.strictEqual(yield* Queue.take(promptDispatchedQueue), 2);
          assert.strictEqual(promptResponses.length, 2);

          // P1 settles end_turn (~5ms after P2 sent), workflow finishes, P2 settles end_turn cleanly!
          yield* Deferred.succeed(promptResponses[0]!, { stopReason: "end_turn" });
          writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0, stepCount: 6 },
            { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              { idx: 5, stepType: 15, status: 3 },
            ],
          );
          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "wf-call-1",
              status: "completed",
            },
          });
          const term2Fiber = yield* Effect.forkChild(takeTerminal);
          yield* Deferred.succeed(promptResponses[1]!, { stopReason: "end_turn" });
          const term2 = yield* Fiber.join(term2Fiber);
          assert.strictEqual(term2.status, "completed");
        } finally {
          NodeFS.rmSync(profileDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "early-releases /compact via real Antigravity CHECKPOINT disk sandwich while Run schedule is active",
    () =>
      Effect.gen(function* () {
        const profileDir = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-int-compact-")),
        );
        const sid = "sess-int-compact-1";
        const base = NodePath.join(profileDir, "antigravity-acp");
        const convDir = NodePath.join(base, "conversations");
        const logsDir = NodePath.join(base, "brain", sid, ".system_generated", "logs");
        NodeFS.mkdirSync(convDir, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const writeDisk = (
          summary: { status: string; notFullyIdle: number; stepCount: number },
          transcriptTail: unknown,
          steps: ReadonlyArray<{ idx: number; stepType: number; status: number }>,
        ) => {
          const sdb = new NodeSqlite.DatabaseSync(NodePath.join(base, "conversation_summaries.db"));
          try {
            sdb.exec(`
              CREATE TABLE IF NOT EXISTS conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                status TEXT NOT NULL DEFAULT "",
                not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0
              );
            `);
            sdb
              .prepare(
                "INSERT OR REPLACE INTO conversation_summaries (conversation_id, status, not_fully_idle, step_count) VALUES (?, ?, ?, ?)",
              )
              .run(sid, summary.status, summary.notFullyIdle, summary.stepCount);
          } finally {
            sdb.close();
          }
          NodeFS.writeFileSync(
            NodePath.join(logsDir, "transcript.jsonl"),
            `${JSON.stringify(transcriptTail)}\n`,
            "utf8",
          );
          const cdb = new NodeSqlite.DatabaseSync(NodePath.join(convDir, `${sid}.db`));
          try {
            cdb.exec(`
              CREATE TABLE IF NOT EXISTS steps (
                idx INTEGER PRIMARY KEY,
                step_type INTEGER NOT NULL,
                status INTEGER,
                step_payload BLOB
              );
              DELETE FROM steps;
            `);
            const ins = cdb.prepare(
              "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, NULL)",
            );
            for (const row of steps) ins.run(row.idx, row.stepType, row.status);
          } finally {
            cdb.close();
          }
        };

        try {
          let updateHandler:
            | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
            | undefined;
          const promptResponses: Array<
            Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
          > = [];
          const promptDispatchedQueue = yield* Queue.unbounded<number>();
          const init: EffectAcpSchema.InitializeResponse = {
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.28" },
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {} },
              promptCapabilities: { image: true },
            },
          };
          const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-test",
              options: [{ value: "gemini-test", name: "Gemini Test" }],
            },
          ];
          const startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult = {
            sessionId: sid,
            modelConfigId: "model",
            initializeResult: init,
            sessionSetupResult: { sessionId: sid, configOptions },
          };

          const runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
            handleRequestPermission: () => Effect.void,
            handleElicitation: () => Effect.void,
            handleMcpConnect: () => Effect.void,
            handleMcpMessage: () => Effect.void,
            handleMcpDisconnect: () => Effect.void,
            handleMcpNotification: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                updateHandler = handler;
              }),
            handleElicitationComplete: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            handleUnknownExtNotification: () => Effect.void,
            handleExtRequest: () => Effect.void,
            handleExtNotification: () => Effect.void,
            initialize: () => Effect.succeed(init),
            newSession: () => Effect.succeed(startResult),
            start: () => Effect.succeed(startResult),
            getEvents: () => Stream.empty,
            drainEvents: Effect.void,
            getModeState: Effect.undefined,
            getConfigOptions: Effect.succeed(configOptions),
            configOptionChanges: Stream.empty,
            loadSession: () => Effect.succeed(startResult),
            resumeSession: () => Effect.succeed(startResult),
            forkSession: () => Effect.succeed(startResult),
            listSessions: () => Effect.succeed({ sessions: [] }),
            closeSession: () => Effect.succeed({}),
            deleteSession: () => Effect.succeed({}),
            listProviders: Effect.succeed({ providers: [] }),
            setProvider: () => Effect.succeed({}),
            disableProvider: () => Effect.succeed({}),
            logout: Effect.succeed({}),
            prompt: (_payload, opts) =>
              Effect.gen(function* () {
                const res = yield* Deferred.make<
                  EffectAcpSchema.PromptResponse,
                  EffectAcpErrors.AcpError
                >();
                promptResponses.push(res);
                yield* Queue.offer(promptDispatchedQueue, promptResponses.length);
                if (opts?.dispatched !== undefined)
                  yield* Deferred.succeed(opts.dispatched, undefined);
                return yield* Deferred.await(res);
              }),
            cancel: Effect.void,
            containAfterClose: Effect.void,
            setMode: () => Effect.succeed({}),
            setSessionModel: () => Effect.succeed({}),
            setConfigOption: () => Effect.succeed({ configOptions }),
            setModel: () => Effect.void,
            request: () => Effect.succeed({}),
            notify: () => Effect.void,
          };

          const selfInvocation = yield* resolveSelfInvocation();
          const adapter = yield* makeAntigravityAdapterV2({
            instanceId: ProviderInstanceId.make("agy-int-compact"),
            selfInvocation,
            makeRuntime: () => Effect.succeed(runtime),
            withProcess: (_close, effect) => effect,
            defaultModel: Effect.succeed("gemini-test"),
            profileDirectory: profileDir,
            continuationRequests: { offer: () => Effect.void },
          });

          const modelSelection = {
            instanceId: ProviderInstanceId.make("agy-int-compact"),
            model: "gemini-test",
          } as const;
          const runtimePolicy = {
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            cwd: profileDir,
          };

          const session = yield* adapter.openSession({
            threadId: ThreadId.make("thread-int-compact"),
            providerSessionId: ProviderSessionId.make("psess-int-compact"),
            modelSelection,
            runtimePolicy,
          });

          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* session.events.pipe(
            Stream.runForEach((e) => Queue.offer(eventQueue, e).pipe(Effect.asVoid)),
            Effect.forkScoped,
          );
          const thread = yield* session.ensureThread({
            threadId: ThreadId.make("thread-int-compact"),
            modelSelection,
            runtimePolicy,
          });

          const takeTerminal = Effect.gen(function* () {
            while (true) {
              const e = yield* Queue.take(eventQueue);
              if (e.type === "turn.terminal") return e;
            }
          });

          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "compact", description: "Compact conversation" }],
            },
          });

          const now = DateTime.makeUnsafe(0);
          yield* session.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread-int-compact"),
              providerThread: thread,
              instanceId: ProviderInstanceId.make("agy-int-compact"),
              modelSelection,
              runtimePolicy,
              now,
              ordinal: 1,
              messageText: "schedule timer",
            }),
          );
          assert.strictEqual(yield* Queue.take(promptDispatchedQueue), 1);

          writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 4 },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
            ],
          );

          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "sched-int-1",
              kind: "other",
              title: "Run schedule",
              status: "in_progress",
              rawInput: { IsDaemon: false },
            },
          });
          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Timer scheduled." },
            },
          });

          const term1 = yield* takeTerminal;
          assert.strictEqual(term1.status, "completed");

          // Send /compact while Run schedule is still running.
          yield* session.startTurn(
            makeTurnInput({
              threadId: ThreadId.make("thread-int-compact"),
              providerThread: thread,
              instanceId: ProviderInstanceId.make("agy-int-compact"),
              modelSelection,
              runtimePolicy,
              now,
              ordinal: 2,
              messageText: "/compact",
            }),
          );
          assert.strictEqual(yield* Queue.take(promptDispatchedQueue), 2);
          yield* Deferred.succeed(promptResponses[0]!, { stopReason: "end_turn" });

          // agy writes USER_INPUT (idx 4) + CHECKPOINT DONE (idx 5, step_type 23, status 3) and emits usage_update.
          writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 6 },
            { step_index: 5, type: "CHECKPOINT", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              { idx: 5, stepType: 23, status: 3 },
            ],
          );
          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              used: 32_000,
              size: 1_000_000,
            },
          });

          const term2 = yield* takeTerminal.pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(term2) && term2.value.status === "completed");

          // Settle the held /compact wire prompt cleanly after timer completes.
          yield* updateHandler!({
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "sched-int-1",
              status: "completed",
            },
          });
          yield* Deferred.succeed(promptResponses[1]!, { stopReason: "end_turn" });
        } finally {
          NodeFS.rmSync(profileDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(layerSession)),
  );
});
