import { type OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { Quiescence } from "@t3tools/shared/Quiescence";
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
import { attachSqlClient, getAttachedSqlClient } from "./workerThreadPrune/sealedWorkerThreads.ts";

const DRIVER_TO_AGENT: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "agy",
};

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
      const quiescence = yield* Quiescence;

      const publishStoredEvents = Effect.fn("AgentSessionRegistry.publishStoredEvents")(
        function* (storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>) {
          for (const { event } of storedEvents) {
            if (event.type !== "provider-thread.updated") continue;
            const providerThread = event.payload;
            const agent = DRIVER_TO_AGENT[providerThread.driver];
            const sessionId = providerThread.nativeThreadRef?.nativeId;
            if (agent === undefined || providerThread.ownerNodeId !== null || sessionId == null) {
              continue;
            }
            const threadId = providerThread.appThreadId ?? event.threadId;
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
            yield* encodePublicAgentSessionRecord({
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
              Effect.catch((error) =>
                Effect.logWarning("Failed to publish public agent session file", {
                  filePath,
                  driver: providerThread.driver,
                  error: String(error),
                }),
              ),
            );
          }
        },
        (effect) => quiescence.busy(effect),
      );

      const wrapped: EventSink.EventSinkV2Shape = {
        ...sink,
        write: (input) => Effect.tap(sink.write(input), publishStoredEvents),
        writeWithEffects: (input) => Effect.tap(sink.writeWithEffects(input), publishStoredEvents),
        writeIfRunCurrent: (input) =>
          Effect.tap(sink.writeIfRunCurrent(input), ({ storedEvents }) =>
            publishStoredEvents(storedEvents),
          ),
        writeIfProviderThreadOwner: (input) =>
          Effect.tap(sink.writeIfProviderThreadOwner(input), ({ storedEvents }) =>
            publishStoredEvents(storedEvents),
          ),
        writeIfProviderThreadUnchanged: (input) =>
          Effect.tap(sink.writeIfProviderThreadUnchanged(input), ({ storedEvents }) =>
            publishStoredEvents(storedEvents),
          ),
        commitCommand: (input) =>
          Effect.tap(sink.commitCommand(input), ({ storedEvents }) =>
            publishStoredEvents(storedEvents),
          ),
      };
      return attachSqlClient(wrapped, getAttachedSqlClient(sink));
    }),
  ).pipe(Layer.provide(base));
