import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import {
  makeAntigravityDiskFixture,
  makeStubAcpSessionRuntime,
  type AntigravityDiskStepRow,
} from "./antigravityForegroundIdle.testkit.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.layer(layerSession)("AntigravityAdapter foreground-idle early release integration", (it) => {
  const withEarlyReleaseFixture = <A, E, R>(
    name: string,
    body: (fx: {
      readonly threadId: ThreadId;
      readonly eventsLog: Array<ProviderAdapter.ProviderAdapterEvent>;
      readonly promptResponses: Array<
        Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
      >;
      readonly promptDispatchedQueue: Queue.Queue<number>;
      readonly scheduledFinalizes: Queue.Queue<Duration.Input>;
      readonly getContinuationOffers: () => number;
      readonly startTurn: (
        ordinal: number,
        messageText: string,
        extra?: Pick<
          Parameters<typeof makeTurnInput>[0],
          "messageCreatedBy" | "messageCreationSource"
        >,
      ) => ReturnType<
        Effect.Success<
          ReturnType<Effect.Success<ReturnType<typeof makeAcpAdapter>>["openSession"]>
        >["startTurn"]
      >;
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
        steps: ReadonlyArray<AntigravityDiskStepRow>,
      ) => void;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const disk = makeAntigravityDiskFixture({ prefix: `agy-int-${name}-` });
      const sid = `sess-int-${name}`;
      const writeDisk = (
        summary: { status: string; notFullyIdle: number; stepCount: number },
        transcriptTail: unknown,
        steps: ReadonlyArray<AntigravityDiskStepRow>,
      ) => {
        disk.writeSummary(sid, summary);
        disk.writeTranscript(sid, [transcriptTail]);
        disk.writeSteps(sid, steps);
      };

      try {
        let updateHandler:
          | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
          | undefined;
        const promptResponses: Array<
          Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
        > = [];
        const promptDispatchedQueue = yield* Queue.unbounded<number>();
        const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
        let continuationOffers = 0;
        const initializeResult: EffectAcpSchema.InitializeResponse = {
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
          initializeResult,
          sessionSetupResult: { sessionId: sid, configOptions },
        };
        const runtime = makeStubAcpSessionRuntime({
          initializeResult,
          configOptions,
          startResult,
          overrides: {
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                updateHandler = handler;
              }),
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
          },
        });

        const instanceId = ProviderInstanceId.make(`agy-int-${name}`);
        const selfInvocation = yield* resolveSelfInvocation();
        const continuationRequests = {
          offer: () =>
            Effect.sync(() => {
              continuationOffers += 1;
            }),
        };
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          selfInvocation,
          makeRuntime: () => Effect.succeed(runtime),
          withProcess: (_close, effect) => effect,
          defaultModel: Effect.succeed("gemini-test"),
          profileDirectory: disk.root,
          continuationRequests,
          random: yield* SecureRandom.SecureRandom,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          host: yield* ProviderHost.ProviderHost,
        });
        const adapter = yield* makeAcpAdapter({
          instanceId,
          flavor,
          selfInvocation,
          continuationRequests,
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          },
        });

        const modelSelection = { instanceId, model: "gemini-test" } as const;
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd: disk.root,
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
        const now = DateTime.makeUnsafe(0);
        const startTurn = (
          ordinal: number,
          messageText: string,
          extra?: Pick<
            Parameters<typeof makeTurnInput>[0],
            "messageCreatedBy" | "messageCreationSource"
          >,
        ) =>
          session.startTurn(
            makeTurnInput({
              threadId,
              providerThread: thread,
              instanceId,
              modelSelection,
              runtimePolicy,
              now,
              ordinal,
              messageText,
              ...extra,
            }),
          );

        yield* updateHandler!({
          sessionId: sid,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact conversation" }],
          },
        });

        return yield* body({
          threadId,
          eventsLog,
          promptResponses,
          promptDispatchedQueue,
          scheduledFinalizes,
          getContinuationOffers: () => continuationOffers,
          startTurn,
          emitUpdate: (update) => updateHandler!({ sessionId: sid, update }),
          takeTerminal,
          awaitToolCompleted,
          writeDisk,
        });
      } finally {
        disk.cleanup();
      }
    });

  /** A checkpoint step as agy stores one: field 1, then field 30 with the summary in field 5. */
  const compactionCheckpoint = (summary: string) => {
    const field = (number: number, bytes: Uint8Array) =>
      Buffer.concat([Buffer.from([...varint((number << 3) | 2), ...varint(bytes.length)]), bytes]);
    const varint = (value: number): ReadonlyArray<number> =>
      value < 128 ? [value] : [(value & 127) | 128, ...varint(value >>> 7)];
    return Buffer.concat([
      Buffer.from([8, 23]),
      field(30, Buffer.concat([field(1, Buffer.from("media")), field(5, Buffer.from(summary))])),
    ]);
  };

  it.effect(
    "early-releases P1 via real Antigravity disk sandwich (SQLite + transcript + inbox) so queued P2 runs while bg work is active",
    () =>
      withEarlyReleaseFixture("basic", (fx) =>
        Effect.gen(function* () {
          // Start P1 (starts run_workflow, writes disk idle-wait state)
          yield* fx.startTurn(1, "run async workflow");
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 1);

          // Simulate agy flushing IDLE + not_fully_idle=1 + DONE PLANNER_RESPONSE on disk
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
            toolCallId: "wf-call-1",
            kind: "other",
            title: "Run run_workflow",
            status: "in_progress",
            rawInput: { WaitMsBeforeAsync: 0 },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Workflow launched." },
          });

          const term1Fiber = yield* Effect.forkChild(fx.takeTerminal);
          yield* TestClock.adjust("300 millis");
          const term1 = yield* Fiber.join(term1Fiber);
          assert.strictEqual(term1.status, "completed");

          // P2 runs immediately while P1's wire prompt is still held open!
          yield* fx.startTurn(2, "second queued message");
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 2);
          assert.strictEqual(fx.promptResponses.length, 2);

          // P1 settles end_turn (~5ms after P2 sent), workflow finishes, P2 settles end_turn cleanly!
          yield* Deferred.succeed(fx.promptResponses[0]!, { stopReason: "end_turn" });
          fx.writeDisk(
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
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "wf-call-1",
            status: "completed",
          });
          const term2Fiber = yield* Effect.forkChild(fx.takeTerminal);
          yield* Deferred.succeed(fx.promptResponses[1]!, { stopReason: "end_turn" });
          const term2 = yield* Fiber.join(term2Fiber);
          assert.strictEqual(term2.status, "completed");
        }),
      ),
  );

  it.effect(
    "early-releases /compact via real Antigravity CHECKPOINT disk sandwich while Run schedule is active",
    () =>
      withEarlyReleaseFixture("compact", (fx) =>
        Effect.gen(function* () {
          yield* fx.startTurn(1, "schedule timer");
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
            toolCallId: "sched-int-1",
            kind: "other",
            title: "Run schedule",
            status: "in_progress",
            rawInput: { IsDaemon: false },
          });
          yield* fx.emitUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Timer scheduled." },
          });

          yield* TestClock.adjust("300 millis");
          const term1 = yield* fx.takeTerminal;
          assert.strictEqual(term1.status, "completed");

          // Send /compact while Run schedule is still running.
          yield* fx.startTurn(2, "/compact");
          assert.strictEqual(yield* Queue.take(fx.promptDispatchedQueue), 2);
          yield* Deferred.succeed(fx.promptResponses[0]!, { stopReason: "end_turn" });

          // agy writes USER_INPUT (idx 4) + CHECKPOINT DONE (idx 5, step_type 23, status 3) and emits usage_update.
          fx.writeDisk(
            { status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1, stepCount: 6 },
            { step_index: 5, type: "CHECKPOINT", status: "DONE" },
            [
              { idx: 0, stepType: 14, status: 3 },
              { idx: 1, stepType: 15, status: 3 },
              { idx: 2, stepType: 100, status: 2 },
              { idx: 3, stepType: 15, status: 3 },
              { idx: 4, stepType: 14, status: 3 },
              {
                idx: 5,
                stepType: 23,
                status: 3,
                payload: compactionCheckpoint("<summary>\nThe user set a timer.\n</summary>"),
              },
            ],
          );
          yield* fx.emitUpdate({
            sessionUpdate: "usage_update",
            used: 32_000,
            size: 1_000_000,
          });

          yield* TestClock.adjust("300 millis");
          const term2 = yield* fx.takeTerminal;
          assert.strictEqual(term2.status, "completed");
          const compaction = fx.eventsLog.flatMap((e) =>
            e.type === "turn_item.updated" && e.turnItem.type === "compaction" ? [e.turnItem] : [],
          );
          assert.strictEqual(compaction.at(-1)?.summary, "The user set a timer.");

          // Settle the held /compact wire prompt cleanly after timer completes.
          yield* fx.emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "sched-int-1",
            status: "completed",
          });
          yield* Deferred.succeed(fx.promptResponses[1]!, { stopReason: "end_turn" });
        }),
      ),
  );

  it.effect(
    "hands off open /compact to a continuation run on the first wake frame after CHECKPOINT, not on tool_call_update alone",
    () =>
      withEarlyReleaseFixture("compact-wake", (fx) =>
        Effect.gen(function* () {
          yield* fx.startTurn(1, "run async build");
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

          yield* TestClock.adjust("300 millis");
          const term1 = yield* fx.takeTerminal;
          assert.strictEqual(term1.status, "completed");

          yield* fx.startTurn(2, "/compact");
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

          const term2 = yield* fx.takeTerminal;
          assert.strictEqual(term2.status, "completed");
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
          yield* fx.startTurn(3, "Background task completed.", {
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          });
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
          const debounce = yield* Queue.take(fx.scheduledFinalizes);
          yield* TestClock.adjust(debounce);
          const term3 = yield* fx.takeTerminal;
          assert.strictEqual(term3.status, "completed");
          assert.isTrue(
            fx.eventsLog.some(
              (e) =>
                e.type === "message.updated" &&
                e.message.runId === RunId.make(`run:${fx.threadId}:3`) &&
                e.message.text.includes("Build succeeded."),
            ),
          );
        }),
      ),
  );

  it.effect(
    "keeps /compact open on pre-CHECKPOINT tool_call_update so a compaction failure surfaces on /compact",
    () =>
      withEarlyReleaseFixture("compact-fail", (fx) =>
        Effect.gen(function* () {
          yield* fx.startTurn(1, "run async job");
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
          yield* TestClock.adjust("300 millis");
          assert.strictEqual((yield* fx.takeTerminal).status, "completed");

          yield* fx.startTurn(2, "/compact");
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

          const term2 = yield* fx.takeTerminal;
          assert.strictEqual(term2.status, "failed");
          assert.strictEqual(term2.failure?.class, "usage_limit");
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
      ),
  );

  it.effect(
    "surfaces a pre-compaction B1 error on /compact when a clean wake arrives after CHECKPOINT",
    () =>
      withEarlyReleaseFixture("compact-b1", (fx) =>
        Effect.gen(function* () {
          yield* fx.startTurn(1, "run async job");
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
          yield* TestClock.adjust("300 millis");
          assert.strictEqual((yield* fx.takeTerminal).status, "completed");

          yield* fx.startTurn(2, "/compact");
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

          const term2 = yield* fx.takeTerminal;
          assert.strictEqual(term2.status, "failed");
          assert.strictEqual(term2.failure?.class, "usage_limit");
        }),
      ),
  );
});
