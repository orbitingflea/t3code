import { describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SpokenCallClientId, type SpokenCallStreamEvent } from "@t3tools/contracts/fork/spokenCall";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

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
});
