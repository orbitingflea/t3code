import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { SpokenCallClientId, type SpokenCallStreamEvent } from "@t3tools/contracts/fork/spokenCall";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SpokenCallService from "./SpokenCallService.ts";

const THREAD_ID = ThreadId.make("thread-spoken-call-1");
const CLIENT_ID = SpokenCallClientId.make("client-1");

function makeServiceLayer(getLatestUserMessageId: () => MessageId | undefined) {
  return SpokenCallService.layerWithOptions({
    resolveLatestUserMessageId: () => Effect.sync(getLatestUserMessageId),
  });
}

describe("SpokenCallService", () => {
  it.effect("rejects speech without playing when a newer user message arrived", () =>
    Effect.gen(function* () {
      const service = yield* SpokenCallService.SpokenCallService;
      const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
      const subFiber = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(events)).toEqual({ type: "ready" });

      const exit = yield* Effect.exit(
        service.speak({
          threadId: THREAD_ID,
          text: "Stale reply.",
          afterMessageId: MessageId.make("msg-1"),
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("newer user message");
      expect(String(exit)).not.toContain("msg-2");
      expect(yield* Queue.size(events)).toBe(0);

      yield* Fiber.interrupt(subFiber);
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-2")))),
  );

  it.effect("rejects speech without playing when the user is currently speaking", () =>
    Effect.gen(function* () {
      const latest = MessageId.make("msg-1");
      const service = yield* SpokenCallService.SpokenCallService;
      const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
      const subFiber = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(events)).toEqual({ type: "ready" });

      yield* service.reportClientState({
        threadId: THREAD_ID,
        clientId: CLIENT_ID,
        userSpeaking: true,
      });

      const exit = yield* Effect.exit(
        service.speak({
          threadId: THREAD_ID,
          text: "Do not talk over user.",
          afterMessageId: latest,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("currently speaking");
      expect(yield* Queue.size(events)).toBe(0);

      yield* Fiber.interrupt(subFiber);
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it.effect("delivers play events and returns exact heard cutoff on barge-in interruption", () =>
    Effect.gen(function* () {
      const latest = MessageId.make("msg-1");
      const service = yield* SpokenCallService.SpokenCallService;
      const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
      const subFiber = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(events)).toEqual({ type: "ready" });

      const text = "第一句说完了。第二句正在读。第三句还没开始。";
      const speakFiber = yield* service
        .speak({
          threadId: THREAD_ID,
          text,
          afterMessageId: latest,
        })
        .pipe(Effect.forkChild);

      const playEvent = yield* Queue.take(events);
      expect(playEvent.type).toBe("play");
      if (playEvent.type !== "play") throw new Error("Expected play event");
      expect(playEvent.sentences).toEqual(["第一句说完了。", "第二句正在读。", "第三句还没开始。"]);

      yield* service.reportPlayback({
        threadId: THREAD_ID,
        clientId: CLIENT_ID,
        utteranceId: playEvent.utteranceId,
        outcome: "interrupted",
        spokenSentenceCount: 1,
        interruptReason: "barge_in",
      });

      const result = yield* Fiber.join(speakFiber);
      expect(result.spokenMessage).toEqual({
        status: "interrupted",
        text,
        heardCount: 1,
        totalSentences: 3,
        cutoffCharIndex: "第一句说完了。".length,
        interruptReason: "barge_in",
      });
      expect(result.message).toContain("1 of 3 sentences");
      expect(result.message).toContain("end your turn");

      yield* Fiber.interrupt(subFiber);
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it.effect("resolves pending playback as hang_up when the subscriber disconnects", () =>
    Effect.gen(function* () {
      const latest = MessageId.make("msg-1");
      const service = yield* SpokenCallService.SpokenCallService;
      const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
      const subFiber = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(events)).toEqual({ type: "ready" });

      const speakFiber = yield* service
        .speak({
          threadId: THREAD_ID,
          text: "Hello there. Still talking.",
          afterMessageId: latest,
        })
        .pipe(Effect.forkChild);

      const playEvent = yield* Queue.take(events);
      expect(playEvent.type).toBe("play");

      yield* Fiber.interrupt(subFiber);

      const result = yield* Fiber.join(speakFiber);
      expect(result.spokenMessage.status).toBe("interrupted");
      expect(result.spokenMessage.interruptReason).toBe("hang_up");
      expect(result.spokenMessage.heardCount).toBe(0);
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it.effect("returns no_active_call when no subscriber is connected", () =>
    Effect.gen(function* () {
      const service = yield* SpokenCallService.SpokenCallService;
      const exit = yield* Effect.exit(
        service.speak({
          threadId: THREAD_ID,
          text: "Nobody is on the call.",
          afterMessageId: MessageId.make("msg-1"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("No active live voice call");
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it.effect("rejects overlapping voice_speak without discarding active playback progress", () =>
    Effect.gen(function* () {
      const latest = MessageId.make("msg-1");
      const service = yield* SpokenCallService.SpokenCallService;
      const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
      const subFiber = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild,
      );
      expect(yield* Queue.take(events)).toEqual({ type: "ready" });

      const firstFiber = yield* service
        .speak({
          threadId: THREAD_ID,
          text: "First sentence. Second sentence.",
          afterMessageId: latest,
        })
        .pipe(Effect.forkChild);

      const playEvent = yield* Queue.take(events);
      if (playEvent.type !== "play") throw new Error("Expected play event");

      const secondExit = yield* Effect.exit(
        service.speak({
          threadId: THREAD_ID,
          text: "Overlapping call.",
          afterMessageId: latest,
        }),
      );
      expect(Exit.isFailure(secondExit)).toBe(true);
      expect(String(secondExit)).toContain("already playing");

      yield* service.reportPlayback({
        threadId: THREAD_ID,
        clientId: CLIENT_ID,
        utteranceId: playEvent.utteranceId,
        outcome: "interrupted",
        spokenSentenceCount: 1,
        interruptReason: "barge_in",
      });

      const firstResult = yield* Fiber.join(firstFiber);
      expect(firstResult.spokenMessage.heardCount).toBe(1);

      yield* Fiber.interrupt(subFiber);
    }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it.effect(
    "sends cancel before ending stream on client takeover and isolates reconnect cleanup",
    () =>
      Effect.gen(function* () {
        const latest = MessageId.make("msg-1");
        const service = yield* SpokenCallService.SpokenCallService;
        const eventsA = yield* Queue.unbounded<SpokenCallStreamEvent>();
        const subA = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
          Stream.runForEach((event) => Queue.offer(eventsA, event)),
          Effect.forkChild,
        );
        expect(yield* Queue.take(eventsA)).toEqual({ type: "ready" });

        const firstSpeak = yield* service
          .speak({ threadId: THREAD_ID, text: "Old client audio.", afterMessageId: latest })
          .pipe(Effect.forkChild);
        const firstPlay = yield* Queue.take(eventsA);
        if (firstPlay.type !== "play") throw new Error("Expected play event");

        const eventsB = yield* Queue.unbounded<SpokenCallStreamEvent>();
        const subB = yield* service.subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID }).pipe(
          Stream.runForEach((event) => Queue.offer(eventsB, event)),
          Effect.forkChild,
        );
        expect(yield* Queue.take(eventsB)).toEqual({ type: "ready" });
        expect(yield* Queue.take(eventsA)).toEqual({
          type: "cancel",
          utteranceId: firstPlay.utteranceId,
        });

        const firstResult = yield* Fiber.join(firstSpeak);
        expect(firstResult.spokenMessage.interruptReason).toBe("superseded");

        const secondSpeak = yield* service
          .speak({ threadId: THREAD_ID, text: "New client audio.", afterMessageId: latest })
          .pipe(Effect.forkChild);
        const secondPlay = yield* Queue.take(eventsB);
        if (secondPlay.type !== "play") throw new Error("Expected play event");

        yield* Fiber.join(subA);

        yield* service.reportPlayback({
          threadId: THREAD_ID,
          clientId: CLIENT_ID,
          utteranceId: secondPlay.utteranceId,
          outcome: "completed",
          spokenSentenceCount: 1,
        });
        const secondResult = yield* Fiber.join(secondSpeak);
        expect(secondResult.spokenMessage.status).toBe("completed");

        yield* Fiber.interrupt(subB);
      }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-1")))),
  );

  it("ignores human user messages whose queued runs were cancelled", () => {
    const msg1 = {
      id: MessageId.make("msg-1"),
      role: "user" as const,
      createdBy: "user" as const,
      createdAt: DateTime.makeUnsafe("2026-12-24T00:00:01.000Z"),
    };
    const msg2 = {
      id: MessageId.make("msg-2"),
      role: "user" as const,
      createdBy: "user" as const,
      createdAt: DateTime.makeUnsafe("2026-12-24T00:00:02.000Z"),
    };
    expect(
      SpokenCallService.selectLatestHumanUserMessageId(
        [msg1, msg2],
        [
          { userMessageId: msg1.id, status: "running" },
          { userMessageId: msg2.id, status: "cancelled" },
        ],
      ),
    ).toBe(msg1.id);
  });

  it.effect(
    "resolves latest human user message via targeted SQL matching projection semantics across non-human, cancelled, tied, forked, and missing threads",
    () => {
      const sqlLayer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer);
      const testLayer = Layer.mergeAll(ProjectionStore.layer, SpokenCallService.layer).pipe(
        Layer.provideMerge(sqlLayer),
      );

      return Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* SpokenCallService.SpokenCallService;
        const codex = ProviderInstanceId.make("codex");
        const projectId = ProjectId.make("project:spoken-sql");
        let seq = 0;
        const ts = (second: number) =>
          DateTime.makeUnsafe(Date.parse("2026-12-24T00:00:00.000Z") + second * 1_000);
        const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
          store
            .apply({ ...event, id: EventId.make(`ev:${seq++}`) } as OrchestrationV2DomainEvent)
            .pipe(Effect.orDie);

        const seedThread = (
          id: ThreadId,
          forkedFrom: {
            readonly type: "run";
            readonly threadId: ThreadId;
            readonly runId: RunId;
          } | null = null,
        ) =>
          apply({
            type: "thread.created",
            threadId: id,
            occurredAt: ts(0),
            payload: {
              createdBy: "user",
              creationSource: "web",
              id,
              projectId,
              title: id,
              providerInstanceId: codex,
              modelSelection: { instanceId: codex, model: "model" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: forkedFrom
                ? {
                    parentThreadId: forkedFrom.threadId,
                    relationshipToParent: "fork",
                    rootThreadId: forkedFrom.threadId,
                  }
                : { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
              forkedFrom,
              createdAt: ts(0),
              updatedAt: ts(0),
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

        const makeRun = (
          tId: ThreadId,
          ordinal: number,
          userMessageId: MessageId,
          status: OrchestrationV2Run["status"],
          second: number,
        ): OrchestrationV2Run => ({
          id: RunId.make(`run:${tId}:${ordinal}`),
          threadId: tId,
          ordinal,
          providerInstanceId: codex,
          modelSelection: { instanceId: codex, model: "model" },
          providerThreadId: null,
          userMessageId,
          rootNodeId: NodeId.make(`node:${tId}:${ordinal}`),
          activeAttemptId: null,
          status,
          requestedAt: ts(second),
          startedAt: status === "cancelled" ? null : ts(second),
          completedAt: status === "running" ? null : ts(second),
          checkpointId: null,
          contextHandoffId: null,
        });

        const makeMessage = (
          tId: ThreadId,
          id: MessageId,
          runId: RunId | null,
          second: number,
          overrides: Partial<OrchestrationV2ConversationMessage> = {},
        ): OrchestrationV2ConversationMessage => ({
          id,
          threadId: tId,
          runId,
          nodeId: null,
          role: "user",
          text: `text ${id}`,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: ts(second),
          updatedAt: ts(second),
          ...overrides,
        });

        const assertSpeaksOnlyFor = (tId: ThreadId, expectedMessageId: MessageId | undefined) =>
          Effect.gen(function* () {
            const projection = yield* store.getThreadProjection(tId).pipe(Effect.orDie);
            expect(
              SpokenCallService.selectLatestHumanUserMessageId(
                projection.messages,
                projection.runs,
              ),
            ).toBe(expectedMessageId);

            const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
            const subFiber = yield* service.subscribe({ threadId: tId, clientId: CLIENT_ID }).pipe(
              Stream.runForEach((ev) => Queue.offer(events, ev)),
              Effect.forkChild,
            );
            expect(yield* Queue.take(events)).toEqual({ type: "ready" });

            if (expectedMessageId !== undefined) {
              const speakFiber = yield* service
                .speak({ threadId: tId, text: "Hello.", afterMessageId: expectedMessageId })
                .pipe(Effect.forkChild);
              const play = yield* Queue.take(events);
              expect(play.type).toBe("play");
              if (play.type !== "play") throw new Error("expected play");
              yield* service.reportPlayback({
                threadId: tId,
                clientId: CLIENT_ID,
                utteranceId: play.utteranceId,
                outcome: "completed",
                spokenSentenceCount: 1,
              });
              const result = yield* Fiber.join(speakFiber);
              expect(result.spokenMessage.status).toBe("completed");
            }

            const mismatch = yield* Effect.exit(
              service.speak({
                threadId: tId,
                text: "Hello.",
                afterMessageId: MessageId.make("msg:definitely-wrong"),
              }),
            );
            expect(Exit.isFailure(mismatch)).toBe(true);
            expect(String(mismatch)).toContain("newer user message");

            yield* Fiber.interrupt(subFiber);
          });

        // 1. Thread with same-ms tie (ordinal decides), cancelled-only, cancelled+delivered, and non-human messages
        const mainThread = ThreadId.make("thread:spoken-main");
        yield* seedThread(mainThread);
        const m1 = MessageId.make("msg:1");
        const mTieEarly = MessageId.make("msg:tie-z");
        const mTieLate = MessageId.make("msg:tie-a");
        const mCancelledOnly = MessageId.make("msg:cancelled-only");
        const mCancelledAndRetried = MessageId.make("msg:cancelled-and-retried");
        const mAgent = MessageId.make("msg:agent");
        const mScheduled = MessageId.make("msg:scheduled");
        const mSilent = silentTriggerMessageId(MessageId.make("silent-1"));

        const r1 = makeRun(mainThread, 1, m1, "completed", 1);
        const rTie1 = makeRun(mainThread, 2, mTieEarly, "completed", 5);
        const rTie2 = makeRun(mainThread, 3, mTieLate, "completed", 5);
        const rCancelled = makeRun(mainThread, 4, mCancelledOnly, "cancelled", 10);
        const rRetriedCancelled = makeRun(mainThread, 5, mCancelledAndRetried, "cancelled", 6);
        const rRetriedActive = makeRun(mainThread, 6, mCancelledAndRetried, "running", 7);

        for (const r of [r1, rTie1, rTie2, rCancelled, rRetriedCancelled, rRetriedActive]) {
          yield* apply({
            type: "run.created",
            threadId: mainThread,
            occurredAt: r.requestedAt,
            payload: r,
          });
        }
        // First test same-ms tie before mCancelledAndRetried arrives
        for (const m of [
          makeMessage(mainThread, m1, r1.id, 1),
          makeMessage(mainThread, mTieEarly, rTie1.id, 5),
          makeMessage(mainThread, mTieLate, rTie2.id, 5),
          // Cancelled-only message whose runId points at another active run (steer-promoted shape) must still be ignored
          makeMessage(mainThread, mCancelledOnly, r1.id, 10),
          makeMessage(mainThread, mAgent, null, 11, { createdBy: "agent" }),
          makeMessage(mainThread, mScheduled, null, 12, {
            scheduledTaskId: ScheduledTaskId.make("task:1"),
          }),
          makeMessage(mainThread, mSilent, null, 13),
        ]) {
          yield* apply({
            type: "message.updated",
            threadId: mainThread,
            occurredAt: m.createdAt,
            payload: m,
          });
        }
        // Give mTieLate a higher turn-item ordinal than mTieEarly despite alphabetically smaller id
        for (const [idx, mId, rId] of [
          [10, mTieEarly, rTie1.id],
          [20, mTieLate, rTie2.id],
        ] as const) {
          yield* apply({
            type: "turn-item.updated",
            threadId: mainThread,
            occurredAt: ts(5),
            payload: {
              id: TurnItemId.make(`item:${mId}`),
              threadId: mainThread,
              runId: rId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: idx,
              title: null,
              startedAt: ts(5),
              completedAt: ts(5),
              updatedAt: ts(5),
              type: "user_message",
              status: "completed",
              messageId: mId,
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "web",
              text: "hi",
              attachments: [],
            } as OrchestrationV2TurnItem,
          });
        }

        yield* assertSpeaksOnlyFor(mainThread, mTieLate);

        // Adding a message that has both a cancelled and an active run selects it as latest
        yield* apply({
          type: "message.updated",
          threadId: mainThread,
          occurredAt: ts(7),
          payload: makeMessage(mainThread, mCancelledAndRetried, rRetriedActive.id, 7),
        });
        yield* assertSpeaksOnlyFor(mainThread, mCancelledAndRetried);

        // 2. Forked thread with no local human messages resolves undefined (ignores parent messages)
        const forkThread = ThreadId.make("thread:spoken-fork");
        yield* seedThread(forkThread, { type: "run", threadId: mainThread, runId: r1.id });
        yield* assertSpeaksOnlyFor(forkThread, undefined);

        // Once the fork has its own human message, it selects that local message
        const forkMsg = MessageId.make("msg:fork-1");
        yield* apply({
          type: "message.updated",
          threadId: forkThread,
          occurredAt: ts(20),
          payload: makeMessage(forkThread, forkMsg, null, 20),
        });
        yield* assertSpeaksOnlyFor(forkThread, forkMsg);

        // 3. Missing thread fails with unavailable
        const missingThread = ThreadId.make("thread:spoken-missing");
        const missingEvents = yield* Queue.unbounded<SpokenCallStreamEvent>();
        const missingSub = yield* service
          .subscribe({ threadId: missingThread, clientId: CLIENT_ID })
          .pipe(
            Stream.runForEach((ev) => Queue.offer(missingEvents, ev)),
            Effect.forkChild,
          );
        expect(yield* Queue.take(missingEvents)).toEqual({ type: "ready" });
        const missingExit = yield* Effect.exit(
          service.speak({
            threadId: missingThread,
            text: "Hello.",
            afterMessageId: MessageId.make("msg:1"),
          }),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);
        expect(String(missingExit)).toContain("Could not verify latest thread messages");
        yield* Fiber.interrupt(missingSub);
      }).pipe(Effect.provide(testLayer));
    },
  );
});
