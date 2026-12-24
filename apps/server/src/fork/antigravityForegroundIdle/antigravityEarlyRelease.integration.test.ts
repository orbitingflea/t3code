// oxlint-disable effecttsgo/node-builtin-import -- integration test creates temporary SQLite and filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAdapter } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapter foreground-idle early release integration", () => {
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
          const adapter = yield* makeAntigravityAdapter({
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

          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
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
          const adapter = yield* makeAntigravityAdapter({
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

          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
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

  const withCompactWakeFixture = <A, E, R>(
    name: string,
    body: (fx: {
      readonly sid: string;
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly modelSelection: {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
      };
      readonly runtimePolicy: {
        readonly runtimeMode: "full-access";
        readonly interactionMode: "default";
        readonly cwd: string;
      };
      readonly session: Effect.Success<
        ReturnType<Effect.Success<ReturnType<typeof makeAntigravityAdapter>>["openSession"]>
      >;
      readonly thread: Effect.Success<
        ReturnType<
          Effect.Success<
            ReturnType<Effect.Success<ReturnType<typeof makeAntigravityAdapter>>["openSession"]>
          >["ensureThread"]
        >
      >;
      readonly eventsLog: Array<ProviderAdapter.ProviderAdapterEvent>;
      readonly promptResponses: Array<
        Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
      >;
      readonly promptDispatchedQueue: Queue.Queue<number>;
      readonly getContinuationOffers: () => number;
      readonly emitUpdate: (
        update: EffectAcpSchema.SessionNotification["update"],
      ) => ReturnType<
        Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
      >;
      readonly takeTerminal: Effect.Effect<
        Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
      >;
      readonly awaitToolCompleted: (nativeToolId: string) => Effect.Effect<void>;
      readonly writeDisk: (
        summary: { status: string; notFullyIdle: number; stepCount: number },
        transcriptTail: unknown,
        steps: ReadonlyArray<{
          idx: number;
          stepType: number;
          status: number;
          payload?: string | null;
        }>,
      ) => void;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const profileDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `agy-int-${name}-`)),
      );
      const sid = `sess-int-${name}`;
      const base = NodePath.join(profileDir, "antigravity-acp");
      const convDir = NodePath.join(base, "conversations");
      const logsDir = NodePath.join(base, "brain", sid, ".system_generated", "logs");
      NodeFS.mkdirSync(convDir, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });

      const writeDisk = (
        summary: { status: string; notFullyIdle: number; stepCount: number },
        transcriptTail: unknown,
        steps: ReadonlyArray<{
          idx: number;
          stepType: number;
          status: number;
          payload?: string | null;
        }>,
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
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const row of steps) {
            ins.run(
              row.idx,
              row.stepType,
              row.status,
              row.payload == null ? null : Buffer.from(row.payload, "utf8"),
            );
          }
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
        let continuationOffers = 0;
        const init: EffectAcpSchema.InitializeResponse = {
          protocolVersion: 1,
          agentInfo: { name: "agy", version: "1.5.29" },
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
              if (opts?.dispatched !== undefined) {
                yield* Deferred.succeed(opts.dispatched, undefined);
              }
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

        const instanceId = ProviderInstanceId.make(`agy-int-${name}`);
        const selfInvocation = yield* resolveSelfInvocation();
        const adapter = yield* makeAntigravityAdapter({
          instanceId,
          selfInvocation,
          makeRuntime: () => Effect.succeed(runtime),
          withProcess: (_close, effect) => effect,
          defaultModel: Effect.succeed("gemini-test"),
          profileDirectory: profileDir,
          continuationRequests: {
            offer: () =>
              Effect.sync(() => {
                continuationOffers += 1;
              }),
          },
        });

        const modelSelection = { instanceId, model: "gemini-test" } as const;
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: profileDir,
        };
        const threadId = ThreadId.make(`thread-int-${name}`);
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`psess-int-${name}`),
          modelSelection,
          runtimePolicy,
        });

        const eventsLog: Array<ProviderAdapter.ProviderAdapterEvent> = [];
        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* session.events.pipe(
          Stream.runForEach((e) =>
            Effect.sync(() => {
              eventsLog.push(e);
            }).pipe(Effect.andThen(Queue.offer(eventQueue, e)), Effect.asVoid),
          ),
          Effect.forkScoped,
        );
        const thread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const takeTerminal = Effect.gen(function* () {
          while (true) {
            const e = yield* Queue.take(eventQueue);
            if (e.type === "turn.terminal") return e;
          }
        });
        const awaitToolCompleted = (nativeToolId: string) =>
          Effect.gen(function* () {
            while (true) {
              const e = yield* Queue.take(eventQueue);
              if (e.type === "turn.terminal") {
                assert.fail(`Unexpected turn.terminal before tool ${nativeToolId} completed`);
              }
              if (
                e.type === "turn_item.updated" &&
                e.turnItem.nativeItemRef?.nativeId === nativeToolId &&
                e.turnItem.status === "completed"
              ) {
                return;
              }
            }
          });

        yield* updateHandler!({
          sessionId: sid,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact conversation" }],
          },
        });

        return yield* body({
          sid,
          threadId,
          instanceId,
          modelSelection,
          runtimePolicy,
          session,
          thread,
          eventsLog,
          promptResponses,
          promptDispatchedQueue,
          getContinuationOffers: () => continuationOffers,
          emitUpdate: (update) => updateHandler!({ sessionId: sid, update }),
          takeTerminal,
          awaitToolCompleted,
          writeDisk,
        });
      } finally {
        NodeFS.rmSync(profileDir, { recursive: true, force: true });
      }
    });

  it.live(
    "hands off open /compact to a continuation run on the first wake frame after CHECKPOINT, not on tool_call_update alone",
    () =>
      withCompactWakeFixture("compact-wake", (fx) =>
        Effect.gen(function* () {
          const now = DateTime.makeUnsafe(0);
          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 1,
              messageText: "run async build",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 1);

          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 4 },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
            ],
          );

          yield* fx.emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "cmd-int-wake-1",
            kind: "execute",
            title: "Run command",
            status: "in_progress",
            rawInput: { IsDaemon: false },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Build started." },
          });

          const term1 = yield* fx.takeTerminal;
          assert.strictEqual(term1.status, "completed");

          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 2,
              messageText: "/compact",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 2);
          yield* Deferred.succeed(fx.promptResponses[0]!, { stopReason: "end_turn" });

          // Background command finishes before CHECKPOINT is written: /compact must stay open.
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1, stepCount: 5 },
            { step_index: 4, type: "USER_INPUT", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-int-wake-1",
            status: "completed",
          });
          yield* fx.awaitToolCompleted("cmd-int-wake-1");
          assert.isFalse(
            fx.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 2),
          );
          assert.strictEqual(fx.getContinuationOffers(), 0);

          // CHECKPOINT completes on disk while conversation_summaries.db remains RUNNING, then wake frames arrive.
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1, stepCount: 6 },
            { step_index: 5, type: "CHECKPOINT", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              { idx: 5, stepType: 23, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Reviewing build result." },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Build succeeded." },
          });

          const term2 = yield* fx.takeTerminal.pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(term2) && term2.value.status === "completed");
          assert.strictEqual(fx.getContinuationOffers(), 1);
          assert.isFalse(
            fx.eventsLog.some(
              (e) =>
                e.type === "message.updated" &&
                e.message.runId === RunId.make(`run:${fx.threadId}:2`) &&
                e.message.role === "assistant",
            ),
          );

          // Start continuation run and settle the held /compact wire prompt cleanly.
          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 3,
              messageText: "Background task completed.",
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
            }),
          );
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0, stepCount: 8 },
            { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              { idx: 5, stepType: 23, status: 3 },
              { idx: 6, stepType: 101, status: 3 },
              { idx: 7, stepType: 15, status: 3 },
            ],
          );
          yield* Deferred.succeed(fx.promptResponses[1]!, { stopReason: "end_turn" });
          const term3 = yield* fx.takeTerminal.pipe(Effect.timeoutOption("5 seconds"));
          assert.isTrue(Option.isSome(term3) && term3.value.status === "completed");
          assert.isTrue(
            fx.eventsLog.some(
              (e) =>
                e.type === "message.updated" &&
                e.message.runId === RunId.make(`run:${fx.threadId}:3`) &&
                e.message.text.includes("Build succeeded."),
            ),
          );
        }),
      ).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "keeps /compact open on pre-CHECKPOINT tool_call_update so a compaction failure surfaces on /compact",
    () =>
      withCompactWakeFixture("compact-fail", (fx) =>
        Effect.gen(function* () {
          const now = DateTime.makeUnsafe(0);
          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 1,
              messageText: "run async job",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 1);

          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 4 },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "cmd-int-fail-1",
            kind: "execute",
            title: "Run command",
            status: "in_progress",
            rawInput: { IsDaemon: false },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Job started." },
          });
          assert.strictEqual((yield* fx.takeTerminal).status, "completed");

          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 2,
              messageText: "/compact",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 2);
          yield* Deferred.succeed(fx.promptResponses[0]!, { stopReason: "end_turn" });

          // Background command finishes while /compact has no DONE CHECKPOINT yet, then /compact fails.
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1, stepCount: 5 },
            { step_index: 4, type: "USER_INPUT", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-int-fail-1",
            status: "completed",
          });
          yield* fx.awaitToolCompleted("cmd-int-fail-1");
          assert.isFalse(
            fx.eventsLog.some((e) => e.type === "turn.terminal" && e.runOrdinal === 2),
          );
          assert.strictEqual(fx.getContinuationOffers(), 0);

          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 0, stepCount: 6 },
            { step_index: 5, type: "ERROR_MESSAGE", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              {
                idx: 5,
                stepType: 17,
                status: 3,
                payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
              },
            ],
          );
          yield* Deferred.succeed(fx.promptResponses[1]!, { stopReason: "end_turn" });

          const term2 = yield* fx.takeTerminal.pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(term2) && term2.value.status === "failed");
          if (Option.isSome(term2)) {
            assert.strictEqual(term2.value.failure?.class, "usage_limit");
          }
          assert.isFalse(
            fx.eventsLog.some(
              (e) =>
                e.type === "turn_item.updated" &&
                e.turnItem.runId === RunId.make(`run:${fx.threadId}:2`) &&
                e.turnItem.type === "compaction" &&
                e.turnItem.status === "completed",
            ),
          );
          assert.strictEqual(fx.getContinuationOffers(), 0);
        }),
      ).pipe(Effect.provide(layerSession)),
  );

  it.live(
    "surfaces a pre-compaction B1 error on /compact when a clean wake arrives after CHECKPOINT",
    () =>
      withCompactWakeFixture("compact-b1", (fx) =>
        Effect.gen(function* () {
          const now = DateTime.makeUnsafe(0);
          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 1,
              messageText: "run async job",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 1);

          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 4 },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "cmd-int-b1-1",
            kind: "execute",
            title: "Run command",
            status: "in_progress",
            rawInput: { IsDaemon: false },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Job started." },
          });
          assert.strictEqual((yield* fx.takeTerminal).status, "completed");

          yield* fx.session.startTurn(
            makeTurnInput({
              threadId: fx.threadId,
              providerThread: fx.thread,
              instanceId: fx.instanceId,
              modelSelection: fx.modelSelection,
              runtimePolicy: fx.runtimePolicy,
              now,
              ordinal: 2,
              messageText: "/compact",
            }),
          );
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 2);
          yield* Deferred.succeed(fx.promptResponses[0]!, { stopReason: "end_turn" });

          // Pre-compaction B1 error at idx 4 landed before /compact USER_INPUT (5) + CHECKPOINT (6),
          // followed by a clean wake after CHECKPOINT while the held wire prompt stays open.
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1, stepCount: 9 },
            { step_index: 8, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [] },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 3 },
              { idx: 3, stepType: 15, status: 3 },
              {
                idx: 4,
                stepType: 17,
                status: 3,
                payload: "RESOURCE_EXHAUSTED (code 429): Quota exhausted. reason:QUOTA_EXHAUSTED",
              },
              { idx: 5, stepType: 14, status: 3 },
              { idx: 6, stepType: 23, status: 3 },
              { idx: 7, stepType: 101, status: 3 },
              { idx: 8, stepType: 15, status: 3 },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-int-b1-1",
            status: "completed",
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Later wake succeeded cleanly." },
          });

          const term2 = yield* fx.takeTerminal.pipe(Effect.timeoutOption("2 seconds"));
          assert.isTrue(Option.isSome(term2) && term2.value.status === "failed");
          if (Option.isSome(term2)) {
            assert.strictEqual(term2.value.failure?.class, "usage_limit");
          }
        }),
      ).pipe(Effect.provide(layerSession)),
  );
});
