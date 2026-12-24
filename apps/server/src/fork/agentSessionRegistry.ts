import {
  isProviderNativeSubagentThread,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { isScheduledFreshRun } from "../orchestration-v2/contextBoundary.ts";
import type { StoredEventsCommitHook } from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const DRIVER_TO_AGENT: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "agy",
};

interface PublicAgentSessionRecord {
  readonly agent: string;
  readonly sessionId: string;
  readonly threadId: ThreadId;
  readonly scheduledFresh: boolean;
  readonly runId?: RunId | undefined;
}

const encodePublicAgentSessionRecord = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      sessionId: Schema.String,
      threadId: ThreadId,
      scheduledFresh: Schema.Boolean,
      runId: Schema.optional(RunId),
    }),
  ),
);

export const makeCommitHook = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const quiescence = yield* Quiescence;

  const publishRecords = Effect.fn("AgentSessionRegistry.publishRecords")(
    function* (records: ReadonlyArray<PublicAgentSessionRecord>) {
      for (const { agent, sessionId, threadId, scheduledFresh, runId } of records) {
        yield* Effect.gen(function* () {
          const hash = Hex.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(sessionId)),
          );
          const filePath = path.join(baseDir, "public", "sessions", `${agent}-${hash}.json`);
          const encoded = yield* encodePublicAgentSessionRecord({
            v: 1,
            sessionId,
            threadId,
            scheduledFresh,
            ...(runId === undefined ? {} : { runId }),
          });
          yield* writeFileStringAtomically({
            filePath,
            contents: `${encoded}\n`,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to publish public agent session file", {
              threadId,
              agent,
              error: String(error),
            }),
          ),
        );
      }
    },
    (effect) => quiescence.busy(effect),
  );

  // Untraced: runs inside the enclosing EventSink write span on the active transaction connection.
  const prepare: StoredEventsCommitHook = Effect.fnUntraced(function* (
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    const records: Array<PublicAgentSessionRecord> = [];
    for (const { event } of storedEvents) {
      if (event.type !== "provider-thread.updated") continue;
      const providerThread = event.payload;
      const agent = DRIVER_TO_AGENT[providerThread.driver];
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (agent === undefined || providerThread.ownerNodeId !== null || sessionId == null) {
        continue;
      }
      const threadId = providerThread.appThreadId ?? event.threadId;
      const resolved = yield* Effect.gen(function* () {
        if (providerThread.lastRunOrdinal === null) {
          const { thread } = yield* projections.getThreadRecords(threadId, []);
          return isProviderNativeSubagentThread(thread)
            ? undefined
            : { scheduledFresh: false, runId: undefined };
        }
        const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          runOrdinal: providerThread.lastRunOrdinal,
        });
        if (isProviderNativeSubagentThread(thread)) {
          return undefined;
        }
        const run = runs[0];
        if (run === undefined) {
          return undefined;
        }
        if (run.freshContext !== true) {
          return { scheduledFresh: isScheduledFreshRun(run, []), runId: undefined };
        }
        const { turnItems: runPrompts } = yield* projections.getThreadRecords(
          threadId,
          ["turnItems"],
          {
            turnItemRunId: run.id,
            turnItemTypes: ["user_message"],
          },
        );
        const turnItems =
          runPrompts.length > 0
            ? runPrompts
            : (yield* projections.getThreadRecords(threadId, ["turnItems"], {
                firstUserMessageItemForMessageId: run.userMessageId,
              })).turnItems;
        const scheduledFresh = isScheduledFreshRun(run, turnItems);
        return {
          scheduledFresh,
          runId: scheduledFresh ? run.id : undefined,
        };
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to prepare public agent session file", {
            threadId,
            driver: providerThread.driver,
            error: String(error),
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (resolved === undefined) {
        continue;
      }
      records.push({
        agent,
        sessionId,
        threadId,
        scheduledFresh: resolved.scheduledFresh,
        runId: resolved.runId,
      });
    }
    return records.length === 0 ? Effect.void : publishRecords(records);
  });

  return prepare;
});
