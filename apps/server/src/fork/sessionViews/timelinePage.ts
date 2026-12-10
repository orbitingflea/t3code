import {
  isChatThread,
  isDelegatedAppThread,
  isDelegatedTaskMessageId,
  isSilentTriggerMessageId,
  idleCompactionOf,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type {
  ProjectionTimelinePage,
  ProjectionTimelinePageOptions,
} from "../../orchestration-v2/ProjectionStore.ts";
import { isHiddenInternalUserRecord } from "../chatMode/ChatFilter.ts";
import type { ChatTimelineIndexRow } from "../chatMode/ChatHistory.ts";

export interface SessionTimelineIndexRow extends ChatTimelineIndexRow {
  readonly synthetic?: OrchestrationV2TurnItem | undefined;
}

const BATCH_MAX_SIZE = 128;
const CLASSIC_MESSAGE_TYPES = new Set(["user_message", "assistant_message", "proposed_plan"]);
const TRACE_OMITTED_TYPES = new Set(["reasoning", "checkpoint"]);

const decodeTurnItem = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const decodeConversationMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeThreadMeta = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    OrchestrationV2AppThreadJson.mapFields(({ id, tags, lineage, delegatedFrom, deletedAt }) => ({
      id,
      tags,
      lineage,
      delegatedFrom,
      deletedAt,
    })),
  ),
);
const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, id: Schema.String })),
  ),
);

interface IndexedCandidate {
  readonly position: number;
  readonly row: SessionTimelineIndexRow;
}

interface SubagentOpenerContext {
  readonly threadId: ThreadId;
  readonly isSubagent: boolean;
  readonly parentThreadId: ThreadId | null;
  readonly initialOpenerItemId: TurnItemId | null;
}

function isNonOpenerHiddenUser(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  message: OrchestrationV2ConversationMessage | null,
): boolean {
  if (isSilentTriggerMessageId(item.messageId)) return true;
  if (item.idleCompaction != null) return true;
  if (
    idleCompactionOf({
      id: item.messageId,
      role: "user",
      text: item.text,
      attachments: item.attachments,
      createdBy: item.createdBy,
      creationSource: item.creationSource,
    }) !== undefined
  ) {
    return true;
  }
  if (message?.delegatedCompletion != null || message?.notification != null) return true;
  if (item.createdBy === "system") return true;
  return false;
}

function isClassicVisibleMessageItem(
  row: SessionTimelineIndexRow,
  item: OrchestrationV2TurnItem,
  message: OrchestrationV2ConversationMessage | null,
  subagent: SubagentOpenerContext,
): boolean {
  if (item.type === "assistant_message" || item.type === "proposed_plan") return true;
  if (item.type !== "user_message") return false;
  const hidden = isHiddenInternalUserRecord({
    id: item.messageId,
    text: item.text,
    attachments: item.attachments,
    createdBy: item.createdBy,
    creationSource: item.creationSource,
    idleCompaction: item.idleCompaction,
    senderThreadId: item.senderThreadId,
    scheduledTaskId: item.scheduledTaskId,
    delegatedCompletion: message?.delegatedCompletion,
    notification: message?.notification,
  });
  if (!hidden) return true;
  if (!subagent.isSubagent || row.sourceThreadId !== subagent.threadId) return false;
  if (isNonOpenerHiddenUser(item, message)) return false;
  if (isDelegatedTaskMessageId(item.messageId)) return true;
  if (
    subagent.initialOpenerItemId !== null &&
    item.id === subagent.initialOpenerItemId &&
    (subagent.parentThreadId === null ||
      item.senderThreadId === undefined ||
      item.senderThreadId === subagent.parentThreadId)
  ) {
    return true;
  }
  return false;
}

const findSubagentInitialOpenerItemId = Effect.fn("SessionViews.findSubagentInitialOpenerItemId")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const rows = yield* sql<{
      readonly turn_item_id: string;
      readonly item_payload_json: string;
      readonly message_payload_json: string | null;
    }>`
      SELECT
        item.turn_item_id,
        item.payload_json AS item_payload_json,
        msg.payload_json AS message_payload_json
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_messages AS msg
        ON msg.thread_id = item.thread_id
        AND msg.message_id = json_extract(item.payload_json, '$.messageId')
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_message'
      ORDER BY item.ordinal ASC, item.turn_item_id ASC
      LIMIT 16
    `;
    for (const row of rows) {
      const item = yield* decodeTurnItem(row.item_payload_json);
      if (item.type !== "user_message") continue;
      const message =
        row.message_payload_json === null
          ? null
          : yield* decodeConversationMessage(row.message_payload_json);
      if (!isNonOpenerHiddenUser(item, message)) {
        return TurnItemId.make(row.turn_item_id);
      }
    }
    return null;
  },
);

const collectClassicMessageCandidates = Effect.fn("SessionViews.collectClassicMessageCandidates")(
  function* (
    sql: SqlClient.SqlClient,
    ordered: ReadonlyArray<IndexedCandidate>,
    targetCount: number,
    subagent: SubagentOpenerContext,
  ) {
    const collected: Array<OrchestrationV2ProjectedTurnItem> = [];
    if (targetCount <= 0 || ordered.length === 0) return collected;

    let offset = 0;
    let batchSize = Math.min(Math.max(targetCount, 1), BATCH_MAX_SIZE);
    while (offset < ordered.length && collected.length < targetCount) {
      const remaining = targetCount - collected.length;
      const take = Math.min(ordered.length - offset, Math.max(remaining, batchSize));
      const slice = ordered.slice(offset, offset + take);
      offset += take;

      const nonSynthetic = slice.filter(({ row }) => row.synthetic === undefined);
      const byIdentity = new Map<
        string,
        { readonly itemJson: string; readonly messageJson: string | null }
      >();
      if (nonSynthetic.length > 0) {
        const sourcesJson = yield* encodeTimelineSources(
          nonSynthetic.map(({ row }) => ({
            threadId: row.sourceThreadId,
            id: row.sourceItemId,
          })),
        );
        const payloads = yield* sql<{
          readonly thread_id: string;
          readonly turn_item_id: string;
          readonly item_payload_json: string;
          readonly message_payload_json: string | null;
        }>`
          SELECT
            item.thread_id,
            item.turn_item_id,
            item.payload_json AS item_payload_json,
            msg.payload_json AS message_payload_json
          FROM orchestration_v2_projection_turn_items AS item
          JOIN json_each(${sourcesJson}) AS wanted
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')
          LEFT JOIN orchestration_v2_projection_messages AS msg
            ON item.type = 'user_message'
            AND msg.thread_id = item.thread_id
            AND msg.message_id = json_extract(item.payload_json, '$.messageId')
        `;
        for (const row of payloads) {
          byIdentity.set(`${row.thread_id}:${row.turn_item_id}`, {
            itemJson: row.item_payload_json,
            messageJson: row.message_payload_json,
          });
        }
      }

      for (const { position, row } of slice) {
        if (row.synthetic !== undefined) {
          if (isClassicVisibleMessageItem(row, row.synthetic, null, subagent)) {
            collected.push({
              position,
              visibility: row.visibility,
              sourceThreadId: row.sourceThreadId,
              sourceItemId: row.sourceItemId,
              item: row.synthetic,
            });
          }
        } else {
          const found = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
          if (found === undefined) continue;
          const item = yield* decodeTurnItem(found.itemJson);
          const message =
            found.messageJson === null ? null : yield* decodeConversationMessage(found.messageJson);
          if (!isClassicVisibleMessageItem(row, item, message, subagent)) continue;
          collected.push({
            position,
            visibility: row.visibility,
            sourceThreadId: row.sourceThreadId,
            sourceItemId: row.sourceItemId,
            item,
          });
        }
        if (collected.length >= targetCount) break;
      }
      batchSize = Math.min(batchSize * 2, BATCH_MAX_SIZE);
    }
    return collected;
  },
);

const loadTracePageItems = Effect.fn("SessionViews.loadTracePageItems")(function* (
  sql: SqlClient.SqlClient,
  selected: ReadonlyArray<IndexedCandidate>,
) {
  if (selected.length === 0) return [] as ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  const nonSynthetic = selected.filter(({ row }) => row.synthetic === undefined);
  const byIdentity = new Map<string, string>();
  if (nonSynthetic.length > 0) {
    const sourcesJson = yield* encodeTimelineSources(
      nonSynthetic.map(({ row }) => ({
        threadId: row.sourceThreadId,
        id: row.sourceItemId,
      })),
    );
    const payloads = yield* sql<{
      readonly thread_id: string;
      readonly turn_item_id: string;
      readonly payload_json: string;
    }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sourcesJson}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
        AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `;
    for (const row of payloads) {
      byIdentity.set(`${row.thread_id}:${row.turn_item_id}`, row.payload_json);
    }
  }
  const items: Array<OrchestrationV2ProjectedTurnItem> = [];
  for (const { position, row } of selected) {
    if (row.synthetic !== undefined) {
      items.push({
        position,
        visibility: row.visibility,
        sourceThreadId: row.sourceThreadId,
        sourceItemId: row.sourceItemId,
        item: row.synthetic,
      });
      continue;
    }
    const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
    if (payload === undefined) continue;
    items.push({
      position,
      visibility: row.visibility,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: yield* decodeTurnItem(payload),
    });
  }
  return items;
});

function partitionCandidates(
  visibleRows: ReadonlyArray<SessionTimelineIndexRow>,
  after: number,
  before: number,
  predicate: (row: SessionTimelineIndexRow) => boolean,
) {
  const earlier: Array<IndexedCandidate> = [];
  const inRange: Array<IndexedCandidate> = [];
  const afterBefore: Array<IndexedCandidate> = [];
  for (let position = 0; position < visibleRows.length; position += 1) {
    const row = visibleRows[position]!;
    if (!predicate(row)) continue;
    const candidate: IndexedCandidate = { position, row };
    if (position <= after) earlier.push(candidate);
    if (position > after && position < before) inRange.push(candidate);
    if (position >= before) afterBefore.push(candidate);
  }
  return { earlier, inRange, afterBefore };
}

export const tryTimelinePage = Effect.fn("SessionViews.tryTimelinePage")(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: ProjectionTimelinePageOptions,
  readVisible: () => Effect.Effect<ReadonlyArray<SessionTimelineIndexRow>, E>,
): Effect.fn.Return<ProjectionTimelinePage | null, SqlError.SqlError | Schema.SchemaError | E> {
  if (
    options.itemId !== undefined ||
    options.attachmentId !== undefined ||
    options.view === "activity"
  ) {
    return null;
  }
  const [threadRow] = yield* sql<{
    readonly deleted_at: string | null;
    readonly payload_json: string;
  }>`
    SELECT deleted_at, payload_json
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  if (threadRow === undefined || threadRow.deleted_at !== null) return null;
  const thread = yield* decodeThreadMeta(threadRow.payload_json);

  const after = options.afterPosition ?? -1;
  const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
  const limit = Math.max(0, options.limit);

  if (options.view === "trace") {
    const visibleRows = yield* readVisible();
    const { earlier, inRange, afterBefore } = partitionCandidates(
      visibleRows,
      after,
      before,
      (row) => !TRACE_OMITTED_TYPES.has(row.item.type),
    );
    const selected =
      options.beforePosition === undefined
        ? inRange.slice(0, limit)
        : inRange.slice(Math.max(0, inRange.length - limit));
    const items = yield* loadTracePageItems(sql, selected);
    const hasMore =
      options.beforePosition === undefined
        ? inRange.length > selected.length
        : afterBefore.length > 0;
    const hasEarlier =
      options.beforePosition === undefined
        ? earlier.length > 0
        : earlier.length > 0 || inRange.length > selected.length;
    return { items, totalItems: visibleRows.length, hasMore, hasEarlier };
  }

  if (isChatThread(thread)) return null;

  const visibleRows = yield* readVisible();
  const isSubagent = isDelegatedAppThread(thread);
  const initialOpenerItemId = isSubagent
    ? yield* findSubagentInitialOpenerItemId(sql, threadId)
    : null;
  const subagent: SubagentOpenerContext = {
    threadId,
    isSubagent,
    parentThreadId: thread.lineage.parentThreadId,
    initialOpenerItemId,
  };
  const { earlier, inRange, afterBefore } = partitionCandidates(visibleRows, after, before, (row) =>
    CLASSIC_MESSAGE_TYPES.has(row.item.type),
  );
  const hasVisibleIn = (subset: ReadonlyArray<IndexedCandidate>) =>
    collectClassicMessageCandidates(sql, subset, 1, subagent).pipe(
      Effect.map((rows) => rows.length > 0),
    );

  if (options.beforePosition === undefined) {
    const collected = yield* collectClassicMessageCandidates(sql, inRange, limit + 1, subagent);
    return {
      items: collected.slice(0, limit),
      totalItems: visibleRows.length,
      hasMore: collected.length > limit,
      hasEarlier: yield* hasVisibleIn(earlier),
    };
  }

  if (limit === 0) {
    return {
      items: [],
      totalItems: visibleRows.length,
      hasMore: yield* hasVisibleIn(afterBefore),
      hasEarlier: yield* hasVisibleIn(earlier),
    };
  }

  const collectedDesc = yield* collectClassicMessageCandidates(
    sql,
    inRange.toReversed(),
    limit + 1,
    subagent,
  );
  return {
    items: collectedDesc.slice(0, limit).toReversed(),
    totalItems: visibleRows.length,
    hasEarlier: collectedDesc.length > limit ? true : yield* hasVisibleIn(earlier),
    hasMore: yield* hasVisibleIn(afterBefore),
  };
});
