import { describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SpokenCallClientId,
  SpokenCallError,
  type SpokenCallStreamEvent,
} from "@t3tools/contracts/fork/spokenCall";
import { SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/threadSendOptions";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { VoiceDuplexService } from "../voiceDuplex/VoiceDuplexService.ts";
import * as SpokenCallService from "./SpokenCallService.ts";
import * as SpokenCallTools from "./SpokenCallTools.ts";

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

  it.effect(
    "delivers speech when gateOnUserSpeech is false despite newer user messages or active speech",
    () =>
      Effect.gen(function* () {
        const service = yield* SpokenCallService.SpokenCallService;
        const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
        const subFiber = yield* service
          .subscribe({ threadId: THREAD_ID, clientId: CLIENT_ID })
          .pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkChild,
          );
        expect(yield* Queue.take(events)).toEqual({ type: "ready" });

        yield* service.reportClientState({
          threadId: THREAD_ID,
          clientId: CLIENT_ID,
          userSpeaking: true,
        });

        const speakFiber = yield* service
          .speak({
            threadId: THREAD_ID,
            text: "Meeting answer.",
            afterMessageId: MessageId.make("msg-1"),
            gateOnUserSpeech: false,
          })
          .pipe(Effect.forkChild);

        const playEvent = yield* Queue.take(events);
        expect(playEvent.type).toBe("play");
        if (playEvent.type !== "play") throw new Error("Expected play event");
        yield* service.reportPlayback({
          threadId: THREAD_ID,
          clientId: CLIENT_ID,
          utteranceId: playEvent.utteranceId,
          outcome: "completed",
          spokenSentenceCount: 1,
        });

        const result = yield* Fiber.join(speakFiber);
        expect(result.spokenMessage.status).toBe("completed");
        expect(result.spokenMessage.text).toBe("Meeting answer.");

        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(makeServiceLayer(() => MessageId.make("msg-2")))),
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
      yield* TestClock.adjust("2 seconds");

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
          .speak({
            threadId: THREAD_ID,
            text: "Old client audio. More of it.",
            afterMessageId: latest,
          })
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

        yield* service.reportPlayback({
          threadId: THREAD_ID,
          clientId: CLIENT_ID,
          utteranceId: firstPlay.utteranceId,
          outcome: "interrupted",
          spokenSentenceCount: 1,
          interruptReason: "superseded",
        });
        const firstResult = yield* Fiber.join(firstSpeak);
        expect(firstResult.spokenMessage).toMatchObject({
          interruptReason: "superseded",
          heardCount: 1,
          totalSentences: 2,
        });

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
});

const layerSqlBackedService = SpokenCallService.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const insertThread = (sql: SqlClient.SqlClient, threadId: string, forkedFrom?: string) =>
  sql`INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
    interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
  ) VALUES (
    ${threadId}, 'proj-1', 'Test', 'codex', 'codex', 'full-access', 'default', ${null},
    '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', ${null}, ${null},
    ${JSON.stringify({ id: threadId, forkedFrom: forkedFrom ? { type: "run", threadId: forkedFrom, runId: "run-1" } : null })}
  )`;

const insertMsg = (
  sql: SqlClient.SqlClient,
  threadId: string,
  id: string,
  createdAt: string,
  extra: Record<string, unknown> = {},
) => {
  const role = (extra.role as string | undefined) ?? "user";
  const payload = { id, role, createdBy: "user", createdAt, ...extra };
  return sql`INSERT INTO orchestration_v2_projection_messages (
    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
  ) VALUES (${id}, ${threadId}, ${extra.runId ?? null}, ${null}, ${role}, 0, ${createdAt}, ${createdAt}, ${JSON.stringify(payload)})`;
};

const insertRun = (
  sql: SqlClient.SqlClient,
  threadId: string,
  runId: string,
  ordinal: number,
  status: string,
  startedAt: string | null = null,
) =>
  sql`INSERT INTO orchestration_v2_projection_runs (
    run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
    status, requested_at, completed_at, payload_json
  ) VALUES (
    ${runId}, ${threadId}, ${ordinal}, 'codex', 'codex', ${null},
    ${status}, '2026-12-25T00:00:00.000Z', ${null}, ${JSON.stringify({ id: runId, startedAt })}
  )`;

const insertUserItem = (
  sql: SqlClient.SqlClient,
  threadId: string,
  itemId: string,
  messageId: string,
  ordinal: number,
) =>
  sql`INSERT INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json
  ) VALUES (
    ${itemId}, ${threadId}, ${null}, ${null}, ${null}, ${null}, ${null},
    ${ordinal}, 'user_message', 'completed', '2026-12-25T00:00:00.000Z',
    ${JSON.stringify({ id: itemId, type: "user_message", messageId })}
  )`;

const withSubscribedCall = <A, E>(
  threadId: ThreadId,
  body: (
    service: SpokenCallService.SpokenCallService["Service"],
    events: Queue.Queue<SpokenCallStreamEvent>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* SpokenCallService.SpokenCallService;
    const events = yield* Queue.unbounded<SpokenCallStreamEvent>();
    const subFiber = yield* service.subscribe({ threadId, clientId: CLIENT_ID }).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild,
    );
    expect(yield* Queue.take(events)).toEqual({ type: "ready" });
    return yield* body(service, events).pipe(Effect.ensuring(Fiber.interrupt(subFiber)));
  });

const assertAccepted = (threadId: ThreadId, afterMessageId: MessageId) =>
  withSubscribedCall(threadId, (service, events) =>
    Effect.gen(function* () {
      const speakFiber = yield* service
        .speak({ threadId, text: "Hello.", afterMessageId })
        .pipe(Effect.forkChild);
      const play = yield* Effect.raceFirst(
        Queue.take(events),
        Fiber.join(speakFiber).pipe(Effect.asVoid),
      );
      expect(play?.type).toBe("play");
      if (play?.type !== "play") throw new Error("Expected play event");
      yield* service.reportPlayback({
        threadId,
        clientId: CLIENT_ID,
        utteranceId: play.utteranceId,
        outcome: "completed",
        spokenSentenceCount: 1,
      });
      expect((yield* Fiber.join(speakFiber)).spokenMessage.status).toBe("completed");
    }),
  );

describe("SpokenCallService SQLite lookup", () => {
  it.effect(
    "filters non-human, silent, and cancelled messages while keeping one sent into the running turn",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-sql-filter");
        yield* insertThread(sql, threadId);
        yield* insertRun(sql, threadId, "run-1", 1, "running");
        yield* insertMsg(sql, threadId, "msg-older", "2026-12-25T00:00:01.000Z", {
          runId: "run-1",
        });
        // Queued on run 2, then sent into run 1: run 2 is cancelled and the message moves.
        yield* insertRun(sql, threadId, "run-2", 2, "cancelled");
        yield* insertMsg(sql, threadId, "msg-steered", "2026-12-25T00:00:02.000Z", {
          runId: "run-1",
        });
        yield* insertRun(sql, threadId, "run-3", 3, "cancelled");
        yield* insertMsg(sql, threadId, "msg-cancelled", "2026-12-25T00:00:03.000Z", {
          runId: "run-3",
        });
        yield* insertMsg(sql, threadId, "msg-agent", "2026-12-25T00:00:04.000Z", {
          createdBy: "agent",
        });
        yield* insertMsg(sql, threadId, "msg-sched", "2026-12-25T00:00:05.000Z", {
          scheduledTaskId: "sched-1",
        });
        yield* insertMsg(sql, threadId, "msg-notif", "2026-12-25T00:00:06.000Z", {
          notification: { kind: "info" },
        });
        yield* insertMsg(sql, threadId, "msg-deleg", "2026-12-25T00:00:07.000Z", {
          delegatedCompletion: { parentRunId: "r", generation: 1, taskIds: [] },
        });
        yield* insertMsg(
          sql,
          threadId,
          `${SILENT_TRIGGER_MESSAGE_ID_PREFIX}1`,
          "2026-12-25T00:00:08.000Z",
        );
        yield* insertMsg(sql, threadId, "msg-asst", "2026-12-25T00:00:09.000Z", {
          role: "assistant",
        });

        yield* assertAccepted(threadId, MessageId.make("msg-steered"));
      }).pipe(Effect.provide(layerSqlBackedService)),
  );

  it.effect("keeps the latest voice message when recovery cancels a started run", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-sql-recovery");
      yield* insertThread(sql, threadId);
      yield* insertMsg(sql, threadId, "msg-older", "2026-12-25T00:00:01.000Z");
      yield* insertRun(sql, threadId, "run-1", 1, "cancelled", "2026-12-25T00:00:02.000Z");
      yield* insertMsg(sql, threadId, "msg-steered", "2026-12-25T00:00:03.000Z", {
        runId: "run-1",
      });
      yield* insertMsg(sql, threadId, "msg-resume", "2026-12-25T00:00:04.000Z", {
        createdBy: "agent",
      });

      yield* assertAccepted(threadId, MessageId.make("msg-steered"));
      const error = yield* withSubscribedCall(threadId, (service) =>
        Effect.flip(
          service.speak({ threadId, text: "Stale.", afterMessageId: MessageId.make("msg-older") }),
        ),
      );
      expect(error.code).toBe("unread_user_message");
    }).pipe(Effect.provide(layerSqlBackedService)),
  );

  it.effect("breaks same-millisecond ties by turn-item ordinal, then message id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-sql-tie");
      const sameTs = "2026-12-25T00:00:10.000Z";
      yield* insertThread(sql, threadId);
      yield* insertMsg(sql, threadId, "msg-z", sameTs);
      yield* insertMsg(sql, threadId, "msg-a", sameTs);
      yield* insertUserItem(sql, threadId, "item-1", "msg-z", 1);
      yield* insertUserItem(sql, threadId, "item-2", "msg-a", 2);
      yield* assertAccepted(threadId, MessageId.make("msg-a"));

      // A third same-ms message without a turn item gets MAX_SAFE_INTEGER ordinal and sorts last.
      yield* insertMsg(sql, threadId, "msg-0", sameTs);
      yield* assertAccepted(threadId, MessageId.make("msg-0"));
    }).pipe(Effect.provide(layerSqlBackedService)),
  );

  it.effect("uses fork-local messages only and maps missing threads to unavailable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const parentId = ThreadId.make("thread-sql-parent");
      const forkId = ThreadId.make("thread-sql-fork");
      yield* insertThread(sql, parentId);
      yield* insertMsg(sql, parentId, "msg-parent", "2026-12-25T00:00:01.000Z");
      yield* insertThread(sql, forkId, parentId);

      const forkExit = yield* withSubscribedCall(forkId, (service) =>
        Effect.exit(
          service.speak({
            threadId: forkId,
            text: "Hello.",
            afterMessageId: MessageId.make("msg-parent"),
          }),
        ),
      );
      expect(Exit.isFailure(forkExit)).toBe(true);
      expect(String(forkExit)).toContain("newer user message");

      const missingId = ThreadId.make("thread-sql-missing");
      const missingExit = yield* withSubscribedCall(missingId, (service) =>
        Effect.exit(
          service.speak({
            threadId: missingId,
            text: "Hello.",
            afterMessageId: MessageId.make("msg-1"),
          }),
        ),
      );
      expect(Exit.isFailure(missingExit)).toBe(true);
      expect(String(missingExit)).toContain("Could not verify latest thread messages");
    }).pipe(Effect.provide(layerSqlBackedService)),
  );
});

describe("SpokenCallTools", () => {
  const runSpeakTool = (error: SpokenCallError) =>
    Effect.gen(function* () {
      const handlers = yield* SpokenCallTools.SpokenCallToolkit;
      const results = yield* handlers
        .handle("voice_speak", {
          text: "Hold on.",
          afterMessageId: MessageId.make("msg-1"),
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const outcome = results.at(-1);
      expect(outcome).toBeDefined();
      return outcome!;
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(SpokenCallTools.layerHandlers).pipe(
          Layer.provideMerge(
            Layer.succeed(VoiceDuplexService, {
              speak: () => Effect.fail(error),
            } as unknown as VoiceDuplexService["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: "env-1",
              requestNamespace: "test",
              thread: { threadId: THREAD_ID, providerInstanceId: "codex" },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            } as unknown as McpInvocationContext.McpInvocationContext["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(ThreadManagementService.ThreadManagementService, {
              getThreadShell: () =>
                Effect.succeed({
                  id: THREAD_ID,
                  deletedAt: null,
                  archivedAt: null,
                  activeRunId: "run-1",
                  providerInstanceId: "codex",
                  pendingBackgroundTasks: [],
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  lineage: { parentThreadId: null },
                }),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: { id: THREAD_ID, lineage: { parentThreadId: null } },
                }),
            } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
          ),
        ),
      ),
    );

  it.effect("returns a non-error blocked result for normal speech gates", () =>
    Effect.gen(function* () {
      const result = yield* runSpeakTool(
        new SpokenCallError({
          code: "user_speaking",
          message: "Speech blocked: the user is currently speaking.",
        }),
      );
      expect(result.isFailure).toBe(false);
      expect(result.result).toEqual({
        blocked: true,
        reason: "user_speaking",
        message: "Speech blocked: the user is currently speaking.",
      });
    }),
  );

  it.effect("still fails for actual playback errors", () =>
    Effect.gen(function* () {
      const result = yield* runSpeakTool(
        new SpokenCallError({
          code: "playback_error",
          message: "Voice playback failed before audio started.",
        }),
      );
      expect(result.isFailure).toBe(true);
      expect((result.result as { readonly message?: string }).message).toBe(
        "Voice playback failed before audio started.",
      );
    }),
  );
});
