import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { makeFakeAcpRuntime, type FakeAcpRuntimeController } from "../testing.ts";
import { AcpProviderCapabilities, makeAcpAdapter, type AcpAdapterFlavor } from "./adapter.ts";
import type { AcpToolCallState } from "./runtimeModel.ts";

const testProviderHostLayer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-provider-acp-test-" })
      .pipe(Effect.orDie);
    const stateDir = path.join(baseDir, "userdata");
    const providerStatusCacheDir = path.join(baseDir, "caches");
    const attachmentsDir = path.join(stateDir, "attachments");
    for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
      yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
    }
    return ProviderHost.ProviderHost.of({
      compatibility: noCompatibilityPolicy,
      paths: {
        cwd: process.cwd(),
        baseDir,
        stateDir,
        providerStatusCacheDir,
        attachmentsDir,
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(true),
      resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
      credentials: () =>
        Effect.succeed({
          binding: { owner: "t3", key: "test" },
          get: Effect.succeedNone,
          set: () => Effect.void,
          remove: Effect.void,
        }),
    });
  }),
);

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  testProviderHostLayer.pipe(Layer.provide(NodeServices.layer)),
);

const isDaemonInput = (tool: AcpToolCallState): boolean =>
  tool.kind === "execute" &&
  Predicate.isObject(tool.data.rawInput) &&
  tool.data.rawInput.IsDaemon === true;

const isAwaitedCommand = (tool: AcpToolCallState): boolean =>
  tool.kind === "execute" && !isDaemonInput(tool);

function makeTurnInput(
  thread: OrchestrationV2ProviderThread,
  ordinal: number,
  text: string,
): ProviderAdapter.ProviderAdapterTurnInput {
  const threadId = ThreadId.make("thread-1");
  const instanceId = ProviderInstanceId.make("antigravity");
  const modelSelection = { instanceId, model: "gemini-test" } as const;
  const now = DateTime.makeUnsafe(1_700_000_000_000 + ordinal * 1_000);
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "ACP daemon test",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: thread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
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
    threadId,
    runId: RunId.make(`run:thread-1:${ordinal}`),
    attemptId: RunAttemptId.make(`attempt:thread-1:${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    rootNodeId: NodeId.make(`node:thread-1:${ordinal}`),
    providerThread: thread,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    },
    modelSelection,
    message: {
      messageId: MessageId.make(`msg-${ordinal}`),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
  };
}

function makeDaemonHarness(options: {
  readonly promptInactivityTimeout?: AcpAdapterFlavor["promptInactivityTimeout"];
  readonly unsettledReplyVerifyGrace?: AcpAdapterFlavor["unsettledReplyVerifyGrace"];
  readonly watchPromptOutcome?: AcpAdapterFlavor["watchPromptOutcome"];
  readonly onPrompt: (
    promptIndex: number,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
}) {
  return Effect.gen(function* () {
    let spawnCount = 0;
    let promptIndex = 0;
    let currentController: FakeAcpRuntimeController | undefined;

    const selfInvocation = yield* resolveSelfInvocation();
    const adapter = yield* makeAcpAdapter({
      instanceId: ProviderInstanceId.make("antigravity"),
      selfInvocation,
      flavor: {
        driver: ProviderDriverKind.make("antigravity"),
        capabilities: AcpProviderCapabilities,
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            spawnCount += 1;
            const fake = yield* makeFakeAcpRuntime({
              sessionId: "sess-daemon",
              onPrompt: (_payload, _promptOptions, controller) =>
                options.onPrompt(promptIndex++, controller),
            });
            currentController = fake.controller;
            return fake.attach(runtimeInput);
          }),
        steersWithPrompt: () => true,
        replyEndsWithUsageUpdate: true,
        enablePostSettleContinuation: true,
        deferFinalizeForBackgroundWork: true,
        toolOutlivesPrompt: isAwaitedCommand,
        toolDaemonOutlivesPrompt: isDaemonInput,
        toolKeepsSessionAlive: isDaemonInput,
        postSettleCommandHold: {
          timeout: "30 minutes",
          isCommand: isAwaitedCommand,
        },
        ...(options.promptInactivityTimeout === undefined
          ? {}
          : { promptInactivityTimeout: options.promptInactivityTimeout }),
        ...(options.unsettledReplyVerifyGrace === undefined
          ? {}
          : { unsettledReplyVerifyGrace: options.unsettledReplyVerifyGrace }),
        ...(options.watchPromptOutcome === undefined
          ? {}
          : { watchPromptOutcome: options.watchPromptOutcome }),
      },
    });

    const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    };
    const session = yield* adapter.openSession({
      threadId: ThreadId.make("thread-1"),
      providerSessionId: ProviderSessionId.make("psess-daemon"),
      runtimePolicy,
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-test",
      },
    });

    const eventsLog: Array<ProviderAdapter.ProviderAdapterEvent> = [];
    const terminalQueue =
      yield* Queue.unbounded<
        Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
      >();
    yield* session.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          eventsLog.push(event);
        }).pipe(
          Effect.andThen(
            event.type === "turn.terminal" ? Queue.offer(terminalQueue, event) : Effect.void,
          ),
        ),
      ),
      Effect.forkScoped,
    );

    const thread = yield* session.ensureThread({
      threadId: ThreadId.make("thread-1"),
      runtimePolicy,
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-test",
      },
    });

    return {
      session,
      thread,
      eventsLog,
      takeTerminal: Queue.take(terminalQueue),
      spawnCount: () => spawnCount,
      controller: () => {
        if (currentController === undefined) throw new Error("runtime not started");
        return currentController;
      },
    };
  });
}

describe("AcpAdapter daemon lifecycle", () => {
  it.effect(
    "retires silent prompt after usage_update without restarting runtime when a daemon with cleared rawInput runs",
    () =>
      Effect.gen(function* () {
        const promptGates = [
          yield* Deferred.make<EffectAcpSchema.PromptResponse>(),
          yield* Deferred.make<EffectAcpSchema.PromptResponse>(),
        ] as const;
        const promptStarted = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;

        const h = yield* makeDaemonHarness({
          unsettledReplyVerifyGrace: "2 seconds",
          watchPromptOutcome: () =>
            Effect.succeed((_result, opts) =>
              Effect.succeed(opts?.retired === true ? ("completed" as const) : undefined),
            ),
          onPrompt: (idx) =>
            Deferred.succeed(promptStarted[idx]!, undefined).pipe(
              Effect.andThen(Deferred.await(promptGates[idx]!)),
            ),
        });

        yield* h.session.startTurn(makeTurnInput(h.thread, 1, "start dev server"));
        yield* Deferred.await(promptStarted[0]);

        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "daemon-silent",
          kind: "execute",
          title: "Run dev server",
          status: "in_progress",
          rawInput: { CommandLine: "vite", IsDaemon: true },
        });
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-silent",
          status: "in_progress",
          rawInput: null,
        });
        yield* h.controller().emitText("Dev server started.");
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "usage_update",
          used: 100,
          size: 10_000,
        });
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-silent",
          status: "in_progress",
          rawInput: null,
        });

        const term1Fiber = yield* Effect.forkChild(h.takeTerminal);
        yield* TestClock.adjust("3 seconds");
        const term1 = yield* Fiber.join(term1Fiber);
        assert.strictEqual(term1.status, "completed");
        assert.strictEqual(h.spawnCount(), 1);
        assert.isTrue((yield* h.session.idlePinState!).active);

        const daemonUpdatesAfterT1 = h.eventsLog.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === "daemon-silent",
        );
        assert.isFalse(daemonUpdatesAfterT1.some((e) => e.turnItem.status === "completed"));

        yield* h.session.startTurn(makeTurnInput(h.thread, 2, "follow-up"));
        yield* Deferred.await(promptStarted[1]);
        yield* h.controller().emitText("Still healthy.");
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "usage_update",
          used: 150,
          size: 10_000,
        });
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-silent",
          status: "in_progress",
          rawInput: null,
        });
        const term2Fiber = yield* Effect.forkChild(h.takeTerminal);
        yield* TestClock.adjust("3 seconds");
        const term2 = yield* Fiber.join(term2Fiber);
        assert.strictEqual(term2.status, "completed");
        assert.strictEqual(h.spawnCount(), 1);
        assert.isTrue((yield* h.session.idlePinState!).active);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "fires inactivity timeout when a prompt stalls with only a running daemon whose rawInput was cleared",
    () =>
      Effect.gen(function* () {
        const promptStarted = yield* Deferred.make<void>();
        const neverSettled = yield* Deferred.make<EffectAcpSchema.PromptResponse>();

        const h = yield* makeDaemonHarness({
          promptInactivityTimeout: "5 minutes",
          onPrompt: () =>
            Deferred.succeed(promptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(neverSettled)),
            ),
        });

        yield* h.session.startTurn(makeTurnInput(h.thread, 1, "start dev server"));
        yield* Deferred.await(promptStarted);

        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "daemon-hung",
          kind: "execute",
          title: "Run dev server",
          status: "in_progress",
          rawInput: { CommandLine: "vite", IsDaemon: true },
        });
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-hung",
          status: "in_progress",
          rawInput: null,
        });

        const termFiber = yield* Effect.forkChild(h.takeTerminal);
        yield* TestClock.adjust("2 minutes");
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-hung",
          status: "in_progress",
          rawInput: null,
        });
        yield* TestClock.adjust("2 minutes");
        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-hung",
          status: "in_progress",
          rawInput: null,
        });
        yield* TestClock.adjust("2 minutes");
        const term = yield* Fiber.join(termFiber);
        assert.strictEqual(term.status, "failed");
        const daemonUpdates = h.eventsLog.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "daemon-hung",
        );
        assert.strictEqual(daemonUpdates.at(-1)?.turnItem.status, "failed");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps runtime and detached daemon alive across a reusable provider error when rawInput was cleared",
    () =>
      Effect.gen(function* () {
        let observedHasBackgroundWork: boolean | undefined;
        let failTurn = false;

        const h = yield* makeDaemonHarness({
          watchPromptOutcome: () =>
            Effect.succeed((_result, opts) =>
              Effect.gen(function* () {
                if (!failTurn) return undefined;
                observedHasBackgroundWork =
                  opts?.hasBackgroundWork === undefined ? undefined : yield* opts.hasBackgroundWork;
                return {
                  failure: makeProviderFailure({
                    class: "provider_error",
                    code: "NETWORK_ERROR",
                    message: "transient error",
                    retryable: true,
                  }),
                  threadDisposition: "reusable" as const,
                };
              }),
            ),
          onPrompt: (idx, controller) =>
            Effect.gen(function* () {
              if (idx === 0) {
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "daemon-detached",
                  kind: "execute",
                  title: "Run dev server",
                  status: "in_progress",
                  rawInput: { CommandLine: "vite", IsDaemon: true },
                });
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "daemon-detached",
                  status: "in_progress",
                  rawInput: null,
                });
                yield* controller.emitText("Started.");
              } else if (idx === 2) {
                yield* controller.emitText("Recovered.");
              }
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* h.session.startTurn(makeTurnInput(h.thread, 1, "start daemon"));
        const term1 = yield* h.takeTerminal;
        assert.strictEqual(term1.status, "completed");
        assert.isTrue((yield* h.session.idlePinState!).active);
        assert.isFalse(yield* h.session.hasPendingBackgroundWork!);

        failTurn = true;
        yield* h.session.startTurn(makeTurnInput(h.thread, 2, "fail reusable"));
        const term2 = yield* h.takeTerminal;
        assert.strictEqual(term2.status, "failed");
        assert.strictEqual(term2.threadDisposition, "reusable");
        assert.isTrue(observedHasBackgroundWork);

        failTurn = false;
        yield* h.session.startTurn(makeTurnInput(h.thread, 3, "next turn"));
        const term3 = yield* h.takeTerminal;
        assert.strictEqual(term3.status, "completed");
        assert.strictEqual(h.spawnCount(), 1);
        assert.isTrue((yield* h.session.idlePinState!).active);

        yield* h.controller().emitSessionUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon-detached",
          status: "completed",
        });
        assert.isFalse((yield* h.session.idlePinState!).active);

        failTurn = true;
        yield* h.session.startTurn(makeTurnInput(h.thread, 4, "fail after daemon exit"));
        const term4 = yield* h.takeTerminal;
        assert.strictEqual(term4.status, "failed");
        assert.isFalse(observedHasBackgroundWork);

        failTurn = false;
        yield* h.session.startTurn(makeTurnInput(h.thread, 5, "restarts now"));
        const term5 = yield* h.takeTerminal;
        assert.strictEqual(term5.status, "completed");
        assert.strictEqual(h.spawnCount(), 2);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps runtime and same-turn daemon alive across a reusable provider error and preserves Turn 1 attribution",
    () =>
      Effect.gen(function* () {
        let observedHasBackgroundWork: boolean | undefined;
        let failTurn = true;

        const h = yield* makeDaemonHarness({
          watchPromptOutcome: () =>
            Effect.succeed((_result, opts) =>
              Effect.gen(function* () {
                if (!failTurn) return undefined;
                observedHasBackgroundWork =
                  opts?.hasBackgroundWork === undefined ? undefined : yield* opts.hasBackgroundWork;
                return {
                  failure: makeProviderFailure({
                    class: "provider_error",
                    code: "NETWORK_ERROR",
                    message: "transient error",
                    retryable: true,
                  }),
                  threadDisposition: "reusable" as const,
                };
              }),
            ),
          onPrompt: (idx, controller) =>
            Effect.gen(function* () {
              if (idx === 0) {
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "daemon-same-turn",
                  kind: "execute",
                  title: "Run dev server",
                  status: "in_progress",
                  rawInput: { CommandLine: "vite", IsDaemon: true },
                });
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "daemon-same-turn",
                  status: "in_progress",
                  rawInput: null,
                });
              } else {
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "daemon-same-turn",
                  status: "completed",
                });
                yield* controller.emitText("Done.");
              }
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* h.session.startTurn(makeTurnInput(h.thread, 1, "start daemon and fail"));
        const term1 = yield* h.takeTerminal;
        assert.strictEqual(term1.status, "failed");
        assert.strictEqual(term1.threadDisposition, "reusable");
        assert.isTrue(observedHasBackgroundWork);
        assert.isTrue((yield* h.session.idlePinState!).active);

        const failedDaemonUpdates = h.eventsLog.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === "daemon-same-turn" &&
            e.turnItem.status === "failed",
        );
        assert.strictEqual(failedDaemonUpdates.length, 0);

        failTurn = false;
        yield* h.session.startTurn(makeTurnInput(h.thread, 2, "follow-up"));
        const term2 = yield* h.takeTerminal;
        assert.strictEqual(term2.status, "completed");
        assert.strictEqual(h.spawnCount(), 1);

        const completedDaemon = h.eventsLog.findLast(
          (e): e is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === "daemon-same-turn" &&
            e.turnItem.status === "completed",
        );
        assert.isDefined(completedDaemon);
        assert.strictEqual(completedDaemon.turnItem.runId, RunId.make("run:thread-1:1"));
      }).pipe(Effect.provide(testLayer)),
  );
});
