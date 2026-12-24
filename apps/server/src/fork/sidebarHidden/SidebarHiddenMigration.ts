import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import {
  SIDEBAR_HIDDEN_MIGRATION_KEY,
  SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY,
  makeHiddenOrganizeCommand,
  shouldBackfillMigratedHiddenThreadPayload,
  shouldMigrateLegacyThreadPayloadToHidden,
} from "./SidebarHidden.ts";

const LegacyThreadPayloadJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeLegacyThreadPayload = Schema.decodeUnknownOption(LegacyThreadPayloadJson);

export interface SidebarHiddenMigrationResult {
  readonly mode: "skipped" | "fresh" | "backfill";
  readonly candidateCount: number;
  readonly migratedCount: number;
  readonly failedCount: number;
}

export function makeLegacySidebarHiddenMigrationCommandId(threadId: ThreadId): CommandId {
  return CommandId.make(`server:fork:${SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY}:${threadId}`);
}

export const migrateLegacySidebarHiddenThreads = Effect.fn(
  "ForkSidebarHidden.migrateLegacyThreads",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;

  const table = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
  if (table.length === 0) {
    return {
      mode: "skipped",
      candidateCount: 0,
      migratedCount: 0,
      failedCount: 0,
    } satisfies SidebarHiddenMigrationResult;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;

  const appliedRows = yield* sql<{ readonly name: string }>`
    SELECT name FROM fork_migrations
    WHERE name IN (${SIDEBAR_HIDDEN_MIGRATION_KEY}, ${SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY})
  `;
  const appliedNames = new Set(appliedRows.map((row) => row.name));
  if (appliedNames.has(SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY)) {
    return {
      mode: "skipped",
      candidateCount: 0,
      migratedCount: 0,
      failedCount: 0,
    } satisfies SidebarHiddenMigrationResult;
  }

  // Fresh upgrades hide legacy Workers/Settled threads; already-v1 DBs only emit
  // missing events for rows that are still hidden so user-unhid threads stay visible.
  const mode = appliedNames.has(SIDEBAR_HIDDEN_MIGRATION_KEY) ? "backfill" : "fresh";
  const matchesCandidate =
    mode === "backfill"
      ? shouldBackfillMigratedHiddenThreadPayload
      : shouldMigrateLegacyThreadPayloadToHidden;

  const rows = yield* sql<{
    readonly thread_id: string;
    readonly payload_json: string;
  }>`
    SELECT thread_id, payload_json
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
    ORDER BY thread_id ASC
  `;

  const candidateThreadIds: Array<ThreadId> = [];
  for (const row of rows) {
    const decoded = decodeLegacyThreadPayload(row.payload_json);
    if (Option.isNone(decoded)) continue;
    if (!matchesCandidate(decoded.value)) continue;
    candidateThreadIds.push(ThreadId.make(row.thread_id));
  }

  let migratedCount = 0;
  let failedCount = 0;
  for (const threadId of candidateThreadIds) {
    const ok = yield* orchestrator
      .dispatch(
        makeHiddenOrganizeCommand(
          {
            commandId: makeLegacySidebarHiddenMigrationCommandId(threadId),
            threadId,
          },
          "hide",
        ),
      )
      .pipe(
        Effect.as(true),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            Effect.logWarning("Failed to emit sidebar Hidden migration event for thread", {
              threadId,
              mode,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
      );
    if (ok) migratedCount += 1;
    else failedCount += 1;
  }

  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT OR IGNORE INTO fork_migrations (name, applied_at)
        VALUES (${SIDEBAR_HIDDEN_MIGRATION_KEY}, ${appliedAt})
      `;
      yield* sql`
        INSERT OR IGNORE INTO fork_migrations (name, applied_at)
        VALUES (${SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY}, ${appliedAt})
      `;
    }),
  );

  return {
    mode,
    candidateCount: candidateThreadIds.length,
    migratedCount,
    failedCount,
  } satisfies SidebarHiddenMigrationResult;
});

export const migrateStartupSidebarHiddenThreads = migrateLegacySidebarHiddenThreads().pipe(
  Effect.tap((result) =>
    result.migratedCount > 0 || result.failedCount > 0
      ? Effect.logInfo("Completed sidebar Hidden startup migration", result)
      : Effect.void,
  ),
  Effect.asVoid,
  Effect.catchCauseIf(
    (cause) => !Cause.hasInterrupts(cause),
    (cause) =>
      Effect.logWarning("Failed to run sidebar Hidden startup migration.", {
        cause: Cause.pretty(cause),
      }),
  ),
);
