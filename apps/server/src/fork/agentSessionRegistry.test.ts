import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { wrapEventSinkLayer } from "./agentSessionRegistry.ts";

const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("agentSessionRegistry", (it) => {
  it.effect(
    "publishes Claude, Codex, Antigravity, scheduledFresh, and adopted session IDs via EventSink",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const digest = yield* Digest.Digest;
        const now = yield* DateTime.now;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-" });
        const threadId = ThreadId.make("thread-1");
        const runId = RunId.make("run-1");
        const messageId = MessageId.make("msg-1");

        const baseSink = {
          write: (input: Parameters<EventSink.EventSinkV2Shape["write"]>[0]) =>
            Effect.succeed(
              input.events.map((event, index): OrchestrationV2StoredEvent => ({
                sequence: index + 1,
                commandId: null,
                event,
              })),
            ),
        } as unknown as EventSink.EventSinkV2Shape;

        const run = {
          id: runId,
          ordinal: 1,
          freshContext: true,
          userMessageId: messageId,
        } as OrchestrationV2Run;
        const turnItems = [
          {
            id: TurnItemId.make("item-1"),
            type: "user_message",
            runId,
            ordinal: 1,
            messageId,
            scheduledTaskId: ScheduledTaskId.make("sched-1"),
          } as OrchestrationV2TurnItem,
        ];
        const projections = {
          getThreadRecords: () => Effect.succeed({ runs: [run], turnItems }),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape;

        const wrappedSinkLayer = wrapEventSinkLayer(
          Layer.succeed(EventSink.EventSinkV2, baseSink),
        ).pipe(
          Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
        );

        const makeProviderThread = (
          id: string,
          driverName: string,
          sessionId: string,
          lastRunOrdinal: number | null,
          ownerNodeId: NodeId | null = null,
        ): OrchestrationV2ProviderThread => {
          const driver = ProviderDriverKind.make(driverName);
          return {
            id: ProviderThreadId.make(id),
            driver,
            providerInstanceId: ProviderInstanceId.make(driverName),
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId,
            nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: lastRunOrdinal,
            lastRunOrdinal,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            createdAt: now,
            updatedAt: now,
          };
        };

        const emit = (providerThread: OrchestrationV2ProviderThread) =>
          Effect.flatMap(EventSink.EventSinkV2, (sink) =>
            sink.write({
              events: [
                {
                  id: EventId.make(
                    `evt-${providerThread.id}-${providerThread.nativeThreadRef?.nativeId ?? "none"}`,
                  ),
                  type: "provider-thread.updated",
                  threadId,
                  driver: providerThread.driver,
                  providerInstanceId: providerThread.providerInstanceId,
                  occurredAt: now,
                  payload: providerThread,
                },
              ],
            }),
          );

        yield* Effect.gen(function* () {
          yield* emit(makeProviderThread("pt-claude", "claudeAgent", "claude-sid-1", 1));
          yield* emit(makeProviderThread("pt-claude", "claudeAgent", "claude-sid-2", 1));
          yield* emit(makeProviderThread("pt-codex", "codex", "codex-sid-1", 1));
          yield* emit(makeProviderThread("pt-agy", "antigravity", "agy-sid-1", null));
          yield* emit(makeProviderThread("pt-pi", "pi", "pi-sid-1", 1));
          yield* emit(
            makeProviderThread("pt-sub", "claudeAgent", "sub-sid-1", 1, NodeId.make("node-1")),
          );
        }).pipe(Effect.provide(wrappedSinkLayer));

        const sessionsDir = path.join(baseDir, "public", "sessions");
        const files = yield* fs.readDirectory(sessionsDir);
        assert.strictEqual(files.length, 4);

        for (const [agent, sessionId, scheduledFresh] of [
          ["claude", "claude-sid-1", true],
          ["claude", "claude-sid-2", true],
          ["codex", "codex-sid-1", true],
          ["agy", "agy-sid-1", false],
        ] as const) {
          const hash = Hex.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
          );
          const parsed = yield* decodeUnknownJson(
            yield* fs.readFileString(path.join(sessionsDir, `${agent}-${hash}.json`)),
          );
          assert.deepStrictEqual(parsed, {
            v: 1,
            sessionId,
            threadId,
            scheduledFresh,
          });
        }
      }),
  );

  it.effect("skips publishing when run lookup fails or the referenced run is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const now = yield* DateTime.now;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-sessions-err-" });
      const threadId = ThreadId.make("thread-2");

      const baseSink = {
        write: (input: Parameters<EventSink.EventSinkV2Shape["write"]>[0]) =>
          Effect.succeed(
            input.events.map((event, index): OrchestrationV2StoredEvent => ({
              sequence: index + 1,
              commandId: null,
              event,
            })),
          ),
      } as unknown as EventSink.EventSinkV2Shape;

      let failRead = true;
      const projections = {
        getThreadRecords: () =>
          failRead
            ? Effect.fail("transient read failure")
            : Effect.succeed({ runs: [], turnItems: [] }),
      } as unknown as ProjectionStore.ProjectionStoreV2Shape;

      const wrappedSinkLayer = wrapEventSinkLayer(
        Layer.succeed(EventSink.EventSinkV2, baseSink),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
      );

      const driver = ProviderDriverKind.make("codex");
      const emit = (sessionId: string) =>
        Effect.flatMap(EventSink.EventSinkV2, (sink) =>
          sink.write({
            events: [
              {
                id: EventId.make(`evt-${sessionId}`),
                type: "provider-thread.updated",
                threadId,
                driver,
                providerInstanceId: ProviderInstanceId.make("codex"),
                occurredAt: now,
                payload: {
                  id: ProviderThreadId.make("pt-codex"),
                  driver,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: sessionId, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  contextUsage: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          }),
        );

      yield* Effect.gen(function* () {
        yield* emit("codex-fail-1");
        failRead = false;
        yield* emit("codex-missing-run-1");
      }).pipe(Effect.provide(wrappedSinkLayer));

      const exists = yield* fs.exists(path.join(baseDir, "public", "sessions"));
      assert.strictEqual(exists, false);
    }),
  );
});
