import {
  idleCompactionOf,
  isDelegatedAppThread,
  OrchestrationV2AppThreadJson,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import { isDelegatedTaskMessageId } from "@t3tools/contracts/fork/sessionViews";
import { isSilentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import {
  type MessageId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import type {
  ProjectionTimelinePage,
  ProjectionTimelinePageOptions,
} from "../../orchestration-v2/ProjectionStore.ts";
import { DEFERRED_WORK_ITEM_TYPES } from "../../orchestration-v2/threadHistoryPaging.ts";
import { isHiddenInternalUserRecord } from "./internalUserRecord.ts";

export interface SessionTimelineIndexRow {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: {
    readonly type: OrchestrationV2TurnItem["type"];
    readonly runId?: RunId | null | undefined;
    readonly messageId?: MessageId | undefined;
  };
  readonly synthetic?: OrchestrationV2TurnItem | undefined;
}

const BATCH_MAX_SIZE = 128;
const CLASSIC_MESSAGE_TYPES = new Set(["user_message", "assistant_message", "proposed_plan"]);
const TRACE_OMITTED_TYPES = new Set(["reasoning", "checkpoint", "todo_list"]);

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
const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const TimelineKeySchema = Schema.Struct({
  ordinal: Schema.Number,
  turn_item_id: Schema.String,
});
type TimelineKey = typeof TimelineKeySchema.Type;
const encodeTimelineIntervals = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        from: Schema.optionalKey(TimelineKeySchema),
        to: TimelineKeySchema,
      }),
    ),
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

type LocalMatchedItem = {
  readonly ordinal: number;
  readonly turn_item_id: string;
  readonly item: OrchestrationV2TurnItem;
};

const readLocalTotalItems = (sql: SqlClient.SqlClient, threadId: ThreadId, hiddenCount: number) =>
  sql<{ readonly count: number }>`
    SELECT COALESCE(SUM(item_count), 0) AS count
    FROM orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = ${threadId} AND level = 1
  `.pipe(Effect.map((rows) => Math.max(0, (rows[0]?.count ?? 0) - hiddenCount)));

const readLocalFilteredTotalItems = (sql: SqlClient.SqlClient, allItems: Statement.Fragment) =>
  sql<{ readonly count: number }>`SELECT COUNT(*) AS count ${allItems}`.pipe(
    Effect.map((rows) => Math.max(0, rows[0]?.count ?? 0)),
  );

const lookupLocalBoundary = (
  sql: SqlClient.SqlClient,
  allItems: Statement.Fragment,
  totalItems: number,
  edge: number,
) => {
  const nearerEnd = edge >= totalItems / 2;
  const order = sql.literal(nearerEnd ? "DESC" : "ASC");
  return sql<TimelineKey>`
    SELECT ordinal, turn_item_id ${allItems}
    ORDER BY ordinal ${order}, turn_item_id ${order}
    LIMIT 1 OFFSET ${nearerEnd ? totalItems - 1 - edge : edge}
  `.pipe(Effect.map((rows) => rows[0]));
};

const buildLocalPositionedItems = Effect.fn("SessionViews.buildLocalPositionedItems")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  allItems: Statement.Fragment,
  selected: ReadonlyArray<LocalMatchedItem>,
  descending: boolean,
  startEdge: number,
  startBoundary: TimelineKey | undefined,
) {
  if (selected.length === 0) return [] as ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  const past = sql.literal(descending ? "<" : ">");
  const through = sql.literal(descending ? ">=" : "<=");
  const intervals = selected.map((to, index) => {
    const prev = selected[index - 1];
    const from =
      prev !== undefined
        ? { ordinal: prev.ordinal, turn_item_id: prev.turn_item_id }
        : startBoundary;
    return {
      ...(from === undefined ? {} : { from }),
      to: { ordinal: to.ordinal, turn_item_id: to.turn_item_id },
    };
  });
  const distances = yield* sql<{ readonly distance: number }>`
    SELECT (
      SELECT COUNT(*) ${allItems}
        AND (ordinal, turn_item_id) ${past} (
          COALESCE(json_extract(gap.value, '$.from.ordinal'), ${descending ? Number.POSITIVE_INFINITY : -1}),
          json_extract(gap.value, '$.from.turn_item_id'))
        AND (ordinal, turn_item_id) ${through} (
          json_extract(gap.value, '$.to.ordinal'), json_extract(gap.value, '$.to.turn_item_id'))
    ) AS distance
    FROM json_each(${yield* encodeTimelineIntervals(intervals)}) AS gap
    ORDER BY gap.key
  `;
  let position = startEdge;
  const items: Array<OrchestrationV2ProjectedTurnItem> = [];
  for (const [index, entry] of selected.entries()) {
    position += (descending ? -1 : 1) * (distances[index]?.distance ?? 1);
    items.push({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(entry.turn_item_id),
      item: entry.item,
    });
  }
  if (descending) items.reverse();
  return items;
});

const readLocalTracePage = Effect.fn("SessionViews.readLocalTracePage")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: ProjectionTimelinePageOptions,
  hiddenIds: ReadonlyArray<string>,
): Effect.fn.Return<ProjectionTimelinePage, SqlError.SqlError | Schema.SchemaError> {
  const visiblePlain =
    hiddenIds.length === 0
      ? sql``
      : sql`AND turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(hiddenIds)}))`;
  const runFilter = options.runId === undefined ? sql`` : sql`AND run_id = ${options.runId}`;
  const allItems = sql`FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} ${runFilter} ${visiblePlain}`;
  const totalItems =
    options.runId === undefined
      ? yield* readLocalTotalItems(sql, threadId, hiddenIds.length)
      : yield* readLocalFilteredTotalItems(sql, allItems);
  if (totalItems === 0) {
    return { items: [], totalItems: 0, hasMore: false, hasEarlier: false };
  }
  const traceExcludedTypes = sql.literal(
    `(${[...TRACE_OMITTED_TYPES].map((type) => `'${type}'`).join(", ")})`,
  );
  const matches = sql`${allItems} AND type NOT IN ${traceExcludedTypes}`;
  const hasAny = (filter: Statement.Fragment) =>
    sql`SELECT 1 ${matches} ${filter} LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

  const after = options.afterPosition ?? -1;
  const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
  const limit = Math.max(0, options.limit);
  const descending = options.beforePosition !== undefined;

  if (after >= totalItems - 1) {
    return { items: [], totalItems, hasMore: false, hasEarlier: yield* hasAny(sql``) };
  }
  if (descending && before <= 0) {
    return { items: [], totalItems, hasMore: yield* hasAny(sql``), hasEarlier: false };
  }

  const afterBoundary =
    after < 0 ? undefined : yield* lookupLocalBoundary(sql, allItems, totalItems, after);
  const beforeBoundary =
    !descending || before >= totalItems
      ? undefined
      : yield* lookupLocalBoundary(sql, allItems, totalItems, before);
  const lowerFilter =
    afterBoundary === undefined
      ? sql``
      : sql`AND (ordinal, turn_item_id) > (${afterBoundary.ordinal}, ${afterBoundary.turn_item_id})`;
  const upperFilter =
    beforeBoundary === undefined
      ? sql``
      : sql`AND (ordinal, turn_item_id) < (${beforeBoundary.ordinal}, ${beforeBoundary.turn_item_id})`;
  const hasEarlierAtBoundary =
    afterBoundary !== undefined &&
    (yield* hasAny(
      sql`AND (ordinal, turn_item_id) <= (${afterBoundary.ordinal}, ${afterBoundary.turn_item_id})`,
    ));

  if (!descending && limit === 0) {
    return {
      items: [],
      totalItems,
      hasMore: yield* hasAny(lowerFilter),
      hasEarlier: hasEarlierAtBoundary,
    };
  }

  const order = sql.literal(descending ? "DESC" : "ASC");
  const rows = yield* sql<{
    readonly ordinal: number;
    readonly turn_item_id: string;
    readonly payload_json: string;
  }>`
    SELECT ordinal, turn_item_id, payload_json ${matches}
      ${lowerFilter}
      ${upperFilter}
    ORDER BY ordinal ${order}, turn_item_id ${order}
    LIMIT ${limit + 1}
  `;
  const selected: Array<LocalMatchedItem> = [];
  for (const row of rows.slice(0, limit)) {
    selected.push({
      ordinal: row.ordinal,
      turn_item_id: row.turn_item_id,
      item: yield* decodeTurnItem(row.payload_json),
    });
  }
  const items = yield* buildLocalPositionedItems(
    sql,
    threadId,
    allItems,
    selected,
    descending,
    descending ? Math.min(before, totalItems) : after,
    descending ? beforeBoundary : afterBoundary,
  );
  if (!descending) {
    return {
      items,
      totalItems,
      hasMore: rows.length > limit,
      hasEarlier: hasEarlierAtBoundary,
    };
  }
  const hasMore =
    beforeBoundary !== undefined &&
    (yield* hasAny(
      sql`AND (ordinal, turn_item_id) >= (${beforeBoundary.ordinal}, ${beforeBoundary.turn_item_id})`,
    ));
  return {
    items,
    totalItems,
    hasMore,
    hasEarlier: rows.length > limit || hasEarlierAtBoundary,
  };
});

const readLocalClassicMessagesPage = Effect.fn("SessionViews.readLocalClassicMessagesPage")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
    subagent: SubagentOpenerContext,
    hiddenIds: ReadonlyArray<string>,
  ): Effect.fn.Return<ProjectionTimelinePage, SqlError.SqlError | Schema.SchemaError> {
    const visiblePlain =
      hiddenIds.length === 0
        ? sql``
        : sql`AND turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(hiddenIds)}))`;
    const visibleItem =
      hiddenIds.length === 0
        ? sql``
        : sql`AND item.turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(hiddenIds)}))`;
    const runFilterPlain = options.runId === undefined ? sql`` : sql`AND run_id = ${options.runId}`;
    const runFilterItem =
      options.runId === undefined ? sql`` : sql`AND item.run_id = ${options.runId}`;
    const allItems = sql`FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} ${runFilterPlain} ${visiblePlain}`;
    const totalItems =
      options.runId === undefined
        ? yield* readLocalTotalItems(sql, threadId, hiddenIds.length)
        : yield* readLocalFilteredTotalItems(sql, allItems);
    if (totalItems === 0) {
      return { items: [], totalItems: 0, hasMore: false, hasEarlier: false };
    }
    const conversationExcludedTypes = sql.literal(
      `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
    );
    const indexHint =
      options.runId === undefined
        ? sql`INDEXED BY orchestration_v2_projection_turn_items_conversation_idx`
        : sql``;

    const lookupBoundary = (edge: number) => lookupLocalBoundary(sql, allItems, totalItems, edge);

    const collectLocal = Effect.fn("SessionViews.collectLocalClassicMessages")(function* (
      direction: "ASC" | "DESC",
      lower: (TimelineKey & { readonly inclusive: boolean }) | undefined,
      upper: (TimelineKey & { readonly inclusive: boolean }) | undefined,
      targetCount: number,
    ) {
      const collected: Array<LocalMatchedItem> = [];
      if (targetCount <= 0) return collected;
      const dirSql = sql.literal(direction);
      let cursor: TimelineKey | undefined = undefined;
      let batchSize = Math.min(Math.max(targetCount, 1), BATCH_MAX_SIZE);
      type LocalBatchRow = {
        readonly ordinal: number;
        readonly turn_item_id: string;
        readonly item_payload_json: string;
        readonly message_payload_json: string | null;
      };
      while (collected.length < targetCount) {
        const lowerSql =
          direction === "ASC" && cursor !== undefined
            ? sql`AND (item.ordinal, item.turn_item_id) > (${cursor.ordinal}, ${cursor.turn_item_id})`
            : lower === undefined
              ? sql``
              : lower.inclusive
                ? sql`AND (item.ordinal, item.turn_item_id) >= (${lower.ordinal}, ${lower.turn_item_id})`
                : sql`AND (item.ordinal, item.turn_item_id) > (${lower.ordinal}, ${lower.turn_item_id})`;
        const upperSql =
          direction === "DESC" && cursor !== undefined
            ? sql`AND (item.ordinal, item.turn_item_id) < (${cursor.ordinal}, ${cursor.turn_item_id})`
            : upper === undefined
              ? sql``
              : upper.inclusive
                ? sql`AND (item.ordinal, item.turn_item_id) <= (${upper.ordinal}, ${upper.turn_item_id})`
                : sql`AND (item.ordinal, item.turn_item_id) < (${upper.ordinal}, ${upper.turn_item_id})`;
        const rows: ReadonlyArray<LocalBatchRow> = yield* sql<LocalBatchRow>`
          SELECT
            item.ordinal,
            item.turn_item_id,
            item.payload_json AS item_payload_json,
            msg.payload_json AS message_payload_json
          FROM orchestration_v2_projection_turn_items AS item
            ${indexHint}
          LEFT JOIN orchestration_v2_projection_messages AS msg
            ON item.type = 'user_message'
            AND msg.thread_id = item.thread_id
            AND msg.message_id = json_extract(item.payload_json, '$.messageId')
          WHERE item.thread_id = ${threadId}
            ${runFilterItem}
            ${visibleItem}
            AND item.type NOT IN ${conversationExcludedTypes}
            AND item.type IN ('user_message', 'assistant_message', 'proposed_plan')
            ${lowerSql}
            ${upperSql}
          ORDER BY item.ordinal ${dirSql}, item.turn_item_id ${dirSql}
          LIMIT ${batchSize}
        `;
        if (rows.length === 0) break;
        for (const row of rows) {
          const item = yield* decodeTurnItem(row.item_payload_json);
          const message =
            row.message_payload_json === null
              ? null
              : yield* decodeConversationMessage(row.message_payload_json);
          const syntheticRow: SessionTimelineIndexRow = {
            sourceThreadId: threadId,
            sourceItemId: TurnItemId.make(row.turn_item_id),
            visibility: "local",
            item: { type: item.type },
          };
          if (!isClassicVisibleMessageItem(syntheticRow, item, message, subagent)) continue;
          collected.push({ ordinal: row.ordinal, turn_item_id: row.turn_item_id, item });
          if (collected.length >= targetCount) break;
        }
        if (rows.length < batchSize) break;
        const last = rows.at(-1)!;
        cursor = { ordinal: last.ordinal, turn_item_id: last.turn_item_id };
        batchSize = Math.min(batchSize * 2, BATCH_MAX_SIZE);
      }
      return collected;
    });

    const buildPositionedItems = (
      selected: ReadonlyArray<LocalMatchedItem>,
      descending: boolean,
      startEdge: number,
      startBoundary: TimelineKey | undefined,
    ) =>
      buildLocalPositionedItems(
        sql,
        threadId,
        allItems,
        selected,
        descending,
        startEdge,
        startBoundary,
      );

    const after = options.afterPosition ?? -1;
    const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
    const limit = Math.max(0, options.limit);
    const descending = options.beforePosition !== undefined;

    if (!descending) {
      if (after >= totalItems - 1) {
        const hasEarlier = (yield* collectLocal("DESC", undefined, undefined, 1)).length > 0;
        return { items: [], totalItems, hasMore: false, hasEarlier };
      }
      const afterBoundary = after < 0 ? undefined : yield* lookupBoundary(after);
      const lower =
        afterBoundary === undefined ? undefined : { ...afterBoundary, inclusive: false };
      if (limit === 0) {
        const hasMore = (yield* collectLocal("ASC", lower, undefined, 1)).length > 0;
        const hasEarlier =
          afterBoundary !== undefined &&
          (yield* collectLocal("DESC", undefined, { ...afterBoundary, inclusive: true }, 1))
            .length > 0;
        return { items: [], totalItems, hasMore, hasEarlier };
      }
      const collected = yield* collectLocal("ASC", lower, undefined, limit + 1);
      const items = yield* buildPositionedItems(
        collected.slice(0, limit),
        false,
        after,
        afterBoundary,
      );
      const hasEarlier =
        afterBoundary !== undefined &&
        (yield* collectLocal("DESC", undefined, { ...afterBoundary, inclusive: true }, 1)).length >
          0;
      return { items, totalItems, hasMore: collected.length > limit, hasEarlier };
    }

    if (before <= 0) {
      const hasMore = (yield* collectLocal("ASC", undefined, undefined, 1)).length > 0;
      return { items: [], totalItems, hasMore, hasEarlier: false };
    }
    if (after >= totalItems - 1) {
      const hasEarlier = (yield* collectLocal("DESC", undefined, undefined, 1)).length > 0;
      return { items: [], totalItems, hasMore: false, hasEarlier };
    }
    const afterBoundary = after < 0 ? undefined : yield* lookupBoundary(after);
    const beforeBoundary = before >= totalItems ? undefined : yield* lookupBoundary(before);
    const lower = afterBoundary === undefined ? undefined : { ...afterBoundary, inclusive: false };
    const upper =
      beforeBoundary === undefined ? undefined : { ...beforeBoundary, inclusive: false };
    const collectedDesc = yield* collectLocal("DESC", lower, upper, limit + 1);
    const items = yield* buildPositionedItems(
      collectedDesc.slice(0, limit),
      true,
      Math.min(before, totalItems),
      beforeBoundary,
    );
    const hasEarlier =
      collectedDesc.length > limit ||
      (afterBoundary !== undefined &&
        (yield* collectLocal("DESC", undefined, { ...afterBoundary, inclusive: true }, 1)).length >
          0);
    const hasMore =
      beforeBoundary !== undefined &&
      (yield* collectLocal("ASC", { ...beforeBoundary, inclusive: true }, undefined, 1)).length > 0;
    return { items, totalItems, hasMore, hasEarlier };
  },
);

export const tryTimelinePage = Effect.fn("SessionViews.tryTimelinePage")(function* <E, E2 = never>(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options: ProjectionTimelinePageOptions,
  readVisible: () => Effect.Effect<ReadonlyArray<SessionTimelineIndexRow>, E>,
  openLocal?: () => Effect.Effect<
    { readonly hidden: ReadonlyArray<{ readonly turn_item_id: string }> } | null,
    E2
  >,
): Effect.fn.Return<
  ProjectionTimelinePage | null,
  SqlError.SqlError | Schema.SchemaError | E | E2
> {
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
  const { afterPosition = -1, beforePosition } = options;
  const canUseLocalTimeline =
    options.attachmentId === undefined &&
    Number.isSafeInteger(options.limit) &&
    options.limit >= 0 &&
    Number.isSafeInteger(afterPosition) &&
    afterPosition >= -1 &&
    (beforePosition === undefined ||
      (options.limit > 0 &&
        beforePosition > afterPosition &&
        (beforePosition === Number.POSITIVE_INFINITY || Number.isSafeInteger(beforePosition))));
  const localTimeline = openLocal !== undefined && canUseLocalTimeline ? yield* openLocal() : null;

  if (options.view === "trace") {
    if (localTimeline !== null) {
      return yield* readLocalTracePage(
        sql,
        threadId,
        options,
        localTimeline.hidden.map((row) => row.turn_item_id),
      );
    }
    const allVisibleRows = yield* readVisible();
    const visibleRows =
      options.runId === undefined
        ? allVisibleRows
        : allVisibleRows.filter((row) => row.item.runId === options.runId);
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
  if (localTimeline !== null) {
    return yield* readLocalClassicMessagesPage(
      sql,
      threadId,
      options,
      subagent,
      localTimeline.hidden.map((row) => row.turn_item_id),
    );
  }

  const allVisibleRows = yield* readVisible();
  const visibleRows =
    options.runId === undefined
      ? allVisibleRows
      : allVisibleRows.filter((row) => row.item.runId === options.runId);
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
