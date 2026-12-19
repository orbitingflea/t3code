import { type OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { isScheduledFreshRun } from "../orchestration-v2/contextBoundary.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const DRIVER_TO_AGENT: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "agy",
};

const MAX_REMEMBERED_THREADS = 4096;

const encodePublicAgentSessionRecord = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      sessionId: Schema.String,
      threadId: ThreadId,
      scheduledFresh: Schema.Boolean,
    }),
  ),
);

export const wrapEventSinkLayer = <E, R>(
  base: Layer.Layer<EventSink.EventSinkV2, E, R>,
): Layer.Layer<
  EventSink.EventSinkV2,
  E,
  | R
  | FileSystem.FileSystem
  | Path.Path
  | Digest.Digest
  | ServerConfig.ServerConfig
  | ProjectionStore.ProjectionStoreV2
> =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const lastPublishedByProviderThread = new Map<string, string>();

      const publishStoredEvents = Effect.fn("AgentSessionRegistry.publishStoredEvents")(function* (
        storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
      ) {
        for (const { event } of storedEvents) {
          if (event.type !== "provider-thread.updated") continue;
          const providerThread = event.payload;
          const agent = DRIVER_TO_AGENT[providerThread.driver];
          const sessionId = providerThread.nativeThreadRef?.nativeId;
          if (agent === undefined || providerThread.ownerNodeId !== null || sessionId == null) {
            continue;
          }
          const threadId = providerThread.appThreadId ?? event.threadId;
          const signature = `${agent}:${sessionId}:${threadId}:${providerThread.lastRunOrdinal ?? ""}`;
          if (lastPublishedByProviderThread.get(providerThread.id) === signature) {
            continue;
          }
          const scheduledFresh =
            providerThread.lastRunOrdinal === null
              ? false
              : yield* projections.getThreadRecords(threadId, ["runs", "turnItems"]).pipe(
                  Effect.map(({ runs, turnItems }) => {
                    const run = runs.find(
                      (candidate) => candidate.ordinal === providerThread.lastRunOrdinal,
                    );
                    return run !== undefined && isScheduledFreshRun(run, turnItems);
                  }),
                  Effect.catch((error) =>
                    Effect.logWarning("Failed to read run context for public agent session", {
                      threadId,
                      error: String(error),
                    }).pipe(Effect.as(false)),
                  ),
                );
          const hash = Hex.encode(
            yield* digest
              .digest(Digest.sha256, new TextEncoder().encode(sessionId))
              .pipe(Effect.orDie),
          );
          const filePath = path.join(baseDir, "public", "sessions", `${agent}-${hash}.json`);
          const wrote = yield* encodePublicAgentSessionRecord({
            v: 1,
            sessionId,
            threadId,
            scheduledFresh,
          }).pipe(
            Effect.flatMap((encoded) =>
              writeFileStringAtomically({
                filePath,
                contents: `${encoded}\n`,
              }),
            ),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Failed to publish public agent session file", {
                filePath,
                driver: providerThread.driver,
                error: String(error),
              }).pipe(Effect.as(false)),
            ),
          );
          if (wrote) {
            if (lastPublishedByProviderThread.size >= MAX_REMEMBERED_THREADS) {
              lastPublishedByProviderThread.clear();
            }
            lastPublishedByProviderThread.set(providerThread.id, signature);
          }
        }
      });

      return EventSink.EventSinkV2.of({
        ...sink,
        write: Effect.fn("AgentSessionRegistry.EventSink.write")(function* (input) {
          const events = yield* sink.write(input);
          yield* publishStoredEvents(events);
          return events;
        }),
        writeWithEffects: Effect.fn("AgentSessionRegistry.EventSink.writeWithEffects")(
          function* (input) {
            const events = yield* sink.writeWithEffects(input);
            yield* publishStoredEvents(events);
            return events;
          },
        ),
        writeIfRunCurrent: Effect.fn("AgentSessionRegistry.EventSink.writeIfRunCurrent")(
          function* (input) {
            const result = yield* sink.writeIfRunCurrent(input);
            yield* publishStoredEvents(result.storedEvents);
            return result;
          },
        ),
        writeIfProviderThreadOwner: Effect.fn(
          "AgentSessionRegistry.EventSink.writeIfProviderThreadOwner",
        )(function* (input) {
          const result = yield* sink.writeIfProviderThreadOwner(input);
          yield* publishStoredEvents(result.storedEvents);
          return result;
        }),
        writeIfProviderThreadUnchanged: Effect.fn(
          "AgentSessionRegistry.EventSink.writeIfProviderThreadUnchanged",
        )(function* (input) {
          const result = yield* sink.writeIfProviderThreadUnchanged(input);
          yield* publishStoredEvents(result.storedEvents);
          return result;
        }),
        commitCommand: Effect.fn("AgentSessionRegistry.EventSink.commitCommand")(function* (input) {
          const result = yield* sink.commitCommand(input);
          yield* publishStoredEvents(result.storedEvents);
          return result;
        }),
      });
    }),
  ).pipe(Layer.provide(base));
