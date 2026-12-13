import {
  type CommandId,
  HIDDEN_THREAD_TAG,
  type ThreadId,
  isChatThread,
  isHiddenThread,
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { chatThreadInitialTags } from "../chatMode/ChatReplyCommands.ts";

const LegacyThreadPayloadJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeLegacyThreadPayload = Schema.decodeUnknownOption(LegacyThreadPayloadJson);
const encodeLegacyThreadPayload = Schema.encodeOption(LegacyThreadPayloadJson);

export const SIDEBAR_HIDDEN_MIGRATION_KEY = "sidebar_hidden_v1" as const;

export function makeHiddenOrganizeCommand(
  common: { readonly commandId: CommandId; readonly threadId: ThreadId },
  action: "hide" | "unhide",
): Extract<OrchestrationV2Command, { readonly type: "thread.tag.set" }> {
  return {
    ...common,
    type: "thread.tag.set",
    tag: HIDDEN_THREAD_TAG,
    tagged: action === "hide",
  };
}

export function resolveInitialThreadHidden(input: {
  readonly hidden?: boolean | undefined;
  readonly createdBy: OrchestrationV2Actor;
}): boolean {
  return input.hidden ?? input.createdBy === "agent";
}

export function initialForkThreadTags(input: {
  readonly chat?: boolean | undefined;
  readonly hidden?: boolean | undefined;
  readonly createdBy: OrchestrationV2Actor;
}): { readonly tags?: ReadonlyArray<string> } {
  const base = chatThreadInitialTags(input.chat).tags;
  if (!resolveInitialThreadHidden(input)) {
    return base === undefined ? {} : { tags: base };
  }
  return { tags: withHiddenThreadTag(base) };
}

export function applyHiddenTagTransition(
  previous: OrchestrationV2AppThread,
  command: { readonly tag: string; readonly tagged: boolean },
  now: DateTime.Utc,
  next: OrchestrationV2AppThread,
): OrchestrationV2AppThread {
  if (command.tag !== HIDDEN_THREAD_TAG) return next;
  if (command.tagged) {
    const changed =
      !isHiddenThread(previous) ||
      previous.pinnedAt != null ||
      previous.snoozedUntil != null ||
      previous.snoozedAt != null;
    return {
      ...next,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      activeOrderAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      updatedAt: changed ? now : previous.updatedAt,
    };
  }
  const clearsLegacySettled = previous.settledOverride === "settled";
  const wasHidden = isHiddenThread(previous);
  const changed = wasHidden || clearsLegacySettled;
  return {
    ...next,
    ...(clearsLegacySettled
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : wasHidden
        ? { unsettledAt: now }
        : {}),
    updatedAt: changed ? now : previous.updatedAt,
  };
}

export function stripHiddenTagFromPinnedThread(
  previous: OrchestrationV2AppThread,
  next: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  if (!isHiddenThread(previous)) return next;
  return {
    ...next,
    tags: withoutHiddenThreadTag(next.tags),
    updatedAt: now,
  };
}

interface LegacyThreadPayloadShape {
  readonly archivedAt?: unknown;
  readonly deletedAt?: unknown;
  readonly pinnedAt?: unknown;
  readonly snoozedUntil?: unknown;
  readonly settledOverride?: unknown;
  readonly tags?: unknown;
  readonly lineage?: {
    readonly relationshipToParent?: unknown;
    readonly sideChat?: unknown;
    readonly workflowStep?: unknown;
  } | null;
}

function readStringTags(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

export function shouldMigrateLegacyThreadPayloadToHidden(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const thread = payload as LegacyThreadPayloadShape;
  if (thread.deletedAt != null || thread.archivedAt != null) return false;
  const lineage = thread.lineage;
  if (
    lineage?.relationshipToParent === "subagent" ||
    lineage?.sideChat === true ||
    lineage?.workflowStep === true
  ) {
    return false;
  }
  const tags = readStringTags(thread.tags);
  if (isHiddenThread({ tags })) return false;
  if (thread.settledOverride === "settled") return true;
  if (thread.pinnedAt != null || thread.snoozedUntil != null) return false;
  return !isChatThread({ tags });
}

export const migrateLegacySidebarHiddenThreads = Effect.fn(
  "ForkSidebarHidden.migrateLegacyThreads",
)(function* (sql: SqlClient.SqlClient) {
  const table = yield* sql`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
  if (table.length === 0) return;

  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;

  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const existing = yield* sql`
        SELECT 1 FROM fork_migrations WHERE name = ${SIDEBAR_HIDDEN_MIGRATION_KEY}
      `;
      if (existing.length > 0) return;

      const rows = yield* sql<{
        readonly thread_id: string;
        readonly payload_json: string;
      }>`
        SELECT thread_id, payload_json
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL
      `;

      for (const row of rows) {
        const decoded = decodeLegacyThreadPayload(row.payload_json);
        if (Option.isNone(decoded)) continue;
        const parsed = decoded.value;
        if (!shouldMigrateLegacyThreadPayloadToHidden(parsed)) continue;
        const nextTags = withHiddenThreadTag(readStringTags(parsed.tags));
        const encoded = encodeLegacyThreadPayload({ ...parsed, tags: [...nextTags] });
        if (Option.isNone(encoded)) continue;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = ${encoded.value}
          WHERE thread_id = ${row.thread_id}
        `;
      }

      yield* sql`
        INSERT INTO fork_migrations (name, applied_at)
        VALUES (${SIDEBAR_HIDDEN_MIGRATION_KEY}, ${appliedAt})
      `;
    }),
  );
});
