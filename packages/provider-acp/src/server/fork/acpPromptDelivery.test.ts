import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AcpPromptDelivery } from "@t3tools/contracts/fork/acpPromptDelivery";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import {
  type AcpPromptDeliveryTurnView,
  type AcpPromptHistoryReadMode,
  type AcpPromptHistorySnapshot,
  commitPromptDeliveryOnFinalize,
  createAcpPromptDeliveryController,
  mergeNativeMetadata,
  resolveOptedInPromptDeliveryParts,
  stripAcpPromptDelivery,
  verifyPromptDeliveryOnFinalize,
} from "./acpPromptDelivery.ts";

const antigravityDriver = ProviderDriverKind.make("antigravity");

const baseInstructionState = {
  interactionMode: "default" as const,
  hasT3Mcp: false,
  hasDeviceTools: false,
  hasBrowserTools: false,
  canLinkPullRequests: false,
  canLinkIssues: false,
  supportsPlans: false,
  supportsSubagents: false,
};

const formatAppContext = (entry: { readonly key: string; readonly text: string }) =>
  `<external_${entry.key}>${entry.text}</external_${entry.key}>`;

describe("acpPromptDelivery", () => {
  it("strips acpPromptDelivery and merges nativeMetadata without leaking empty objects", () => {
    const delivery: OrchestrationV2AcpPromptDelivery = {
      historyEpoch: "1:2:-1:0",
      stepCursor: 0,
      historyDigest: "digest-0",
      runtimeInstructionsDigest: "rt-0",
    };
    assert.isNull(stripAcpPromptDelivery(null));
    assert.isNull(stripAcpPromptDelivery({ acpPromptDelivery: delivery }));
    assert.deepEqual(
      stripAcpPromptDelivery({ acpPromptDelivery: delivery, itemIdentityVersion: 2 }),
      { itemIdentityVersion: 2 },
    );
    assert.isNull(mergeNativeMetadata(null, undefined));
    assert.deepEqual(
      mergeNativeMetadata(
        { itemIdentityVersion: 2, title: "old" },
        { title: "new", acpPromptDelivery: delivery },
      ),
      { itemIdentityVersion: 2, title: "new", acpPromptDelivery: delivery },
    );
  });

  it.effect(
    "reuses verified digests on warm turns, resends on change or compaction, and commits/clears on finalize",
    () =>
      Effect.gen(function* () {
        const stored = new Map<string, OrchestrationV2AcpPromptDelivery | null>();
        const compactionMarkers = new Map<string, symbol>();
        const readModes: Array<AcpPromptHistoryReadMode | undefined> = [];

        const readEpoch = (
          _sessionId: string,
          mode?: AcpPromptHistoryReadMode,
        ): Effect.Effect<AcpPromptHistorySnapshot> => {
          readModes.push(mode);
          if (mode === undefined) {
            return Effect.succeed({ kind: "empty" });
          }
          if (mode.kind === "verifyPrompt") {
            return Effect.succeed({
              kind: "present",
              epoch: "1:10:-1:0",
              compacted: false,
              tipIdx: 2,
              verifiedPrompt: {
                stepCursor: 0,
                historyDigest: "hist-1",
                prefixMatches: false,
              },
            });
          }
          return Effect.succeed({
            kind: "present",
            epoch: "1:10:-1:0",
            compacted: false,
            tipIdx: 2,
            cursorStillValid: true,
          });
        };

        // Turn 1: sends runtime instructions and appContext, produces a baseline.
        const turn1 = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-1",
          messageText: "hello",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx-v1" }],
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: readEpoch,
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
        });
        assert.equal(turn1.appContextEntries.length, 1);
        assert.isDefined(turn1.deliveryBaseline);
        assert.deepEqual(readModes, [undefined]);

        const after1 = yield* verifyPromptDeliveryOnFinalize({
          isOptedIn: true,
          readPromptHistoryEpoch: readEpoch,
          nativeThreadId: "sess-1",
          runtime: undefined,
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn1.deliveryBaseline,
        });
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn1.deliveryBaseline,
          currentDeliveryBaseline: turn1.deliveryBaseline,
          after: after1,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        const committed = stored.get("sess-1");
        assert.isNotNull(committed);
        assert.equal(committed?.historyEpoch, "1:10:-1:0");
        assert.equal(committed?.stepCursor, 0);
        assert.equal(committed?.historyDigest, "hist-1");
        assert.isDefined(committed?.runtimeInstructionsDigest);
        assert.isDefined(committed?.appContext?.board);

        // Turn 2 with unchanged runtimeInstructions + appContext omits both.
        const turn2 = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-1",
          messageText: "follow-up",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx-v1" }],
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: readEpoch,
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
        });
        assert.equal(turn2.appContextEntries.length, 0);
        assert.deepEqual(turn2.prompt, [{ type: "text", text: "follow-up" }]);

        // Clean unsteered continuation (promptSequence === 0) leaves stored delivery untouched.
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 0,
          baseline: undefined,
          currentDeliveryBaseline: undefined,
          after: undefined,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        assert.strictEqual(stored.get("sess-1"), committed);

        // Concurrent baseline invalidation (e.g. steer/interrupt) clears stored delivery on commit.
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn2.deliveryBaseline,
          currentDeliveryBaseline: undefined,
          after: after1,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        assert.isNull(stored.get("sess-1"));
      }),
  );

  it.effect(
    "skips DB read on slash commands and drops deliveryBaseline when DB is unreadable",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const stored = new Map<string, OrchestrationV2AcpPromptDelivery | null>();
        const slash = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-2",
          messageText: "/compact",
          isNativeSlashCommand: true,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx" }],
          trimPromptText: true,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: () => {
            reads += 1;
            return Effect.succeed({ kind: "unreadable" });
          },
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: () => undefined,
        });
        assert.equal(reads, 0);
        assert.isUndefined(slash.deliveryBaseline);
        assert.deepEqual(slash.prompt, [{ type: "text", text: "/compact" }]);

        const unreadable = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-2",
          messageText: "hello",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: undefined,
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: () => {
            reads += 1;
            return Effect.succeed({ kind: "unreadable" });
          },
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: () => undefined,
        });
        assert.equal(reads, 1);
        assert.isUndefined(unreadable.deliveryBaseline);
        assert.isNull(stored.get("sess-2"));
      }),
  );

  it.effect(
    "controller leaves non-opted-in flavors untouched and manages opted-in deferral, Ref copy-on-write, and interrupt cutoff",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const sessionId = "sess-ctrl-1";
        const providerSessionId = ProviderSessionId.make("psess-1");
        const providerThreadId = ProviderThreadId.make("pthread-1");
        const providerTurnId = ProviderTurnId.make("pturn-1");
        const threadId = ThreadId.make("thread-1");
        const delivery: OrchestrationV2AcpPromptDelivery = {
          historyEpoch: "1:10:-1:0",
          stepCursor: 0,
          historyDigest: "hist-seed",
          runtimeInstructionsDigest: "rt-seed",
        };
        const makeThread = (): OrchestrationV2ProviderThread => ({
          id: providerThreadId,
          driver: antigravityDriver,
          providerInstanceId: ProviderInstanceId.make("pinst-1"),
          appThreadId: threadId,
          providerSessionId,
          nativeThreadRef: { driver: antigravityDriver, nativeId: sessionId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          contextUsage: null,
          nativeMetadata: { itemIdentityVersion: 2, acpPromptDelivery: delivery },
          goal: null,
          pendingBackgroundTasks: [],
          forkedFrom: null,
          ownerNodeId: null,
          handoffIds: [],
          createdAt: now,
          updatedAt: now,
        });
        type MutableTestTurn = Omit<AcpPromptDeliveryTurnView<undefined>, "finalized"> & {
          finalized: boolean;
        };
        const makeTurn = (providerThread: OrchestrationV2ProviderThread): MutableTestTurn => ({
          input: { threadId, providerThread, runOrdinal: 1 },
          runtime: undefined,
          nativeThreadId: sessionId,
          interrupted: false,
          interruptRequested: false,
          finalized: false,
          promptSequence: 1,
          contextUsage: null,
          nativeMetadata: null,
        });
        const makeRunningTurn = (): OrchestrationV2ProviderTurn => ({
          id: providerTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-1"),
          runAttemptId: null,
          nativeTurnRef: { driver: antigravityDriver, nativeId: "nturn-1", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        });

        // 1. Non-opted-in controller does not intercept publish or strip acpPromptDelivery.
        const nonOptedEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const nonOpted = createAcpPromptDeliveryController<
          AcpPromptDeliveryTurnView<undefined>,
          undefined
        >({
          driver: antigravityDriver,
          isOptedIn: false,
          readPromptHistoryEpoch: undefined,
          activeTurn: yield* Ref.make<AcpPromptDeliveryTurnView<undefined> | null>(null),
          stoppedRunQuarantine: yield* Ref.make(false),
          runtimeRestartRequired: yield* Ref.make(false),
          contextUsageBySessionId: yield* Ref.make(new Map<string, ThreadTokenUsageSnapshot>()),
          nativeMetadataBySessionId: yield* Ref.make(
            new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
          ),
          providerThreadByNativeSessionId: yield* Ref.make(
            new Map<string, OrchestrationV2ProviderThread>(),
          ),
          compactionMarkers: yield* Ref.make(new Map<string, symbol>()),
          events: nonOptedEvents,
          getForegroundIdleOverlay: () => undefined,
        });
        const baseThread = makeThread();
        assert.isFalse(nonOpted.shouldInterceptThreadPublish());
        assert.strictEqual(nonOpted.overlayProviderThread(sessionId, baseThread), baseThread);
        assert.deepEqual(
          nonOpted.mergeSessionInfoMetadata(undefined, { acpPromptDelivery: delivery }),
          { acpPromptDelivery: delivery },
        );

        // 2. Opted-in controller defers publish during startTurn, flushes on failure, and keeps Ref snapshots immutable.
        const activeTurn = yield* Ref.make<AcpPromptDeliveryTurnView<undefined> | null>(null);
        const stoppedRunQuarantine = yield* Ref.make(true);
        const runtimeRestartRequired = yield* Ref.make(false);
        const contextUsageBySessionId = yield* Ref.make(
          new Map<string, ThreadTokenUsageSnapshot>(),
        );
        const nativeMetadataBySessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
        );
        const providerThreadByNativeSessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>([[sessionId, baseThread]]),
        );
        const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const controller = createAcpPromptDeliveryController<
          AcpPromptDeliveryTurnView<undefined>,
          undefined
        >({
          driver: antigravityDriver,
          isOptedIn: true,
          readPromptHistoryEpoch: (_sid, mode) =>
            Effect.succeed(
              mode?.kind === "verifyPrompt"
                ? {
                    kind: "present",
                    epoch: "1:10:-1:0",
                    compacted: false,
                    tipIdx: 2,
                    verifiedPrompt: {
                      stepCursor: 0,
                      historyDigest: "hist-verified",
                      prefixMatches: false,
                    },
                  }
                : { kind: "empty" },
            ),
          activeTurn,
          stoppedRunQuarantine,
          runtimeRestartRequired,
          contextUsageBySessionId,
          nativeMetadataBySessionId,
          providerThreadByNativeSessionId,
          compactionMarkers,
          events,
          getForegroundIdleOverlay: () => undefined,
        });

        assert.isTrue(controller.shouldInterceptThreadPublish());
        controller.seedFromThread(sessionId, baseThread);

        // Deferral while starting turn: publish is suppressed until finishStartingTurn flushes it.
        const priorThreadsSnapshot = yield* Ref.get(providerThreadByNativeSessionId);
        controller.beginStartingTurn(sessionId);
        yield* controller.publishProviderThreadState(sessionId);
        assert.deepEqual(yield* Queue.clear(events), []);
        yield* controller.finishStartingTurn();
        const flushedEvents = yield* Queue.clear(events);
        assert.equal(flushedEvents.length, 1);
        assert.equal(flushedEvents[0]?.type, "provider_thread.updated");
        // Copy-on-write Ref update left priorThreadsSnapshot untouched.
        assert.notStrictEqual(
          yield* Ref.get(providerThreadByNativeSessionId),
          priorThreadsSnapshot,
        );

        // Start turn commits atomically with stripped cached nativeMetadata and overlaid acpPromptDelivery.
        const turn1Parts = yield* controller.resolvePromptParts({
          sessionId,
          runtime: undefined,
          messageText: "hello",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: undefined,
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
        });
        const turn1 = makeTurn(baseThread);
        const priorMetadataSnapshot = yield* Ref.get(nativeMetadataBySessionId);
        controller.beginStartingTurn(sessionId);
        yield* controller.commitStartedTurn({
          context: turn1,
          sessionId,
          providerSessionId,
          startedAt: now,
          goalCommand: null,
          deliveryBaseline: turn1Parts.deliveryBaseline,
          runningTurnPayload: makeRunningTurn,
        });
        assert.strictEqual(yield* Ref.get(activeTurn), turn1);
        assert.isFalse(yield* Ref.get(stoppedRunQuarantine));
        assert.notStrictEqual(yield* Ref.get(nativeMetadataBySessionId), priorMetadataSnapshot);
        assert.isUndefined(
          (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId)?.acpPromptDelivery,
        );
        yield* Queue.clear(events);

        // Finalize verifies and commits digest; publish while finalized && !threadStateFinalized is suppressed.
        turn1.finalized = true;
        yield* controller.publishProviderThreadState(sessionId);
        assert.deepEqual(yield* Queue.clear(events), []);

        const verification = yield* controller.verifyOnFinalize(turn1, "completed", "reusable");
        yield* controller.commitFinalizedTurn({
          context: turn1,
          settledStatus: "completed",
          threadDisposition: "reusable",
          verification,
          providerSessionId,
          pendingBackgroundTasks: [],
          threadUpdatedAt: now,
          terminalEvent: {
            type: "turn.terminal",
            driver: antigravityDriver,
            providerThreadId,
            providerTurnId,
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        });
        const finalEvents = yield* Queue.clear(events);
        assert.equal(finalEvents.length, 2);
        assert.equal(finalEvents[0]?.type, "provider_thread.updated");
        assert.equal(finalEvents[1]?.type, "turn.terminal");
        const finalThreadEvent = finalEvents[0] as Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { type: "provider_thread.updated" }
        >;
        assert.equal(
          finalThreadEvent.providerThread.nativeMetadata?.acpPromptDelivery?.historyDigest,
          "hist-verified",
        );

        // Same-millisecond post-finalize usage report advances updatedAt past the closing snapshot.
        yield* Ref.update(contextUsageBySessionId, (current) =>
          new Map(current).set(sessionId, {
            usedTokens: 1200,
            maxTokens: 10000,
          }),
        );
        yield* controller.publishProviderThreadState(sessionId);
        const lateUsageEvents = yield* Queue.clear(events);
        assert.equal(lateUsageEvents.length, 1);
        const lateUsageEvent = lateUsageEvents[0] as Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { type: "provider_thread.updated" }
        >;
        assert.isTrue(lateUsageEvent.sessionScoped);
        assert.isTrue(
          DateTime.isGreaterThan(
            lateUsageEvent.providerThread.updatedAt,
            finalThreadEvent.providerThread.updatedAt,
          ),
        );

        // Late interrupt after commitFinalizedTurn preserves the verified digest.
        controller.onInterruptRequested(turn1);
        const overlaidAfterLateInterrupt = controller.overlayProviderThread(sessionId, baseThread);
        assert.equal(
          overlaidAfterLateInterrupt.nativeMetadata?.acpPromptDelivery?.historyDigest,
          "hist-verified",
        );
      }),
  );
});
