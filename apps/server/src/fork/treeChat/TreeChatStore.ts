import {
  RunId,
  ThreadId,
  TreeChatError,
  TreeChatReactionEmoji,
  TreeNodeId,
  type TreeChatDoneOverride,
  type TreeChatNode,
  type TreeChatReaction,
  type TreeNodeRole,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  planTreeChatDeletion,
  resolveEditedParents,
  sameParentList,
  type TreeChatGraphNode,
} from "./treeChatGraph.ts";

const isTreeChatError = Schema.is(TreeChatError);
const isReactionEmoji = Schema.is(TreeChatReactionEmoji);
const encodeParentsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(TreeNodeId)));

interface TreeChatNodeRow {
  readonly id: string;
  readonly thread_id: string;
  readonly parents_json: string;
  readonly role: string;
  readonly text: string;
  readonly quote: string | null;
  readonly source_run_id: string | null;
  readonly edited_from_id: string | null;
  readonly created_at: string;
  readonly seq: number;
  readonly done_override: string | null;
}

interface TreeChatReactionRow {
  readonly node_id: string;
  readonly actor: string;
  readonly emoji: string;
  readonly created_at: string;
}

export const ensureTreeChatSchema = Effect.fn("TreeChatStore.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_tree_chat_nodes (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      parents_json TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      quote TEXT,
      source_run_id TEXT,
      edited_from_id TEXT,
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL,
      client_request_id TEXT,
      done_override TEXT
    )
  `;
  const nodeColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(fork_tree_chat_nodes)
  `;
  if (!nodeColumns.some((column) => column.name === "done_override")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN done_override TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS fork_tree_chat_nodes_thread_seq_idx
      ON fork_tree_chat_nodes (thread_id, seq)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS fork_tree_chat_nodes_thread_req_idx
      ON fork_tree_chat_nodes (thread_id, client_request_id)
      WHERE client_request_id IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_tree_chat_reactions (
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      emoji TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, node_id, actor, emoji)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_tree_chat_sequences (
      thread_id TEXT PRIMARY KEY,
      latest_seq INTEGER NOT NULL
    )
  `;
});

function parseParentsJson(raw: string): ReadonlyArray<TreeNodeId> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => TreeNodeId.make(entry));
  } catch {
    return [];
  }
}

function parseDoneOverride(raw: string | null | undefined): TreeChatDoneOverride | null {
  return raw === "done" || raw === "undone" ? raw : null;
}

function rowToNode(row: TreeChatNodeRow, reactions: ReadonlyArray<TreeChatReaction>): TreeChatNode {
  return {
    id: TreeNodeId.make(row.id),
    threadId: ThreadId.make(row.thread_id),
    parents: parseParentsJson(row.parents_json),
    role: row.role === "assistant" ? "assistant" : "user",
    text: row.text,
    quote: row.quote,
    sourceRunId: row.source_run_id === null ? null : RunId.make(row.source_run_id),
    editedFromId: row.edited_from_id === null ? null : TreeNodeId.make(row.edited_from_id),
    createdAt: row.created_at,
    seq: row.seq,
    reactions,
    doneOverride: parseDoneOverride(row.done_override),
  };
}

function mapReactionRows(
  rows: ReadonlyArray<TreeChatReactionRow>,
): Map<TreeNodeId, Array<TreeChatReaction>> {
  const byNodeId = new Map<TreeNodeId, Array<TreeChatReaction>>();
  for (const row of rows) {
    if (!isReactionEmoji(row.emoji)) continue;
    const nodeId = TreeNodeId.make(row.node_id);
    const list = byNodeId.get(nodeId) ?? [];
    list.push({
      actor: row.actor === "assistant" ? "assistant" : "user",
      emoji: row.emoji,
      createdAt: row.created_at,
    });
    byNodeId.set(nodeId, list);
  }
  return byNodeId;
}

const listReactionsForNodeIds = Effect.fn("TreeChatStore.listReactionsForNodeIds")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  nodeIds: ReadonlyArray<TreeNodeId>,
) {
  if (nodeIds.length === 0) return new Map<TreeNodeId, Array<TreeChatReaction>>();
  const uniqueIds = [...new Set(nodeIds)];
  const rows = yield* sql<TreeChatReactionRow>`
    SELECT node_id, actor, emoji, created_at
    FROM fork_tree_chat_reactions
    WHERE thread_id = ${threadId}
      AND node_id IN ${sql.in(uniqueIds)}
    ORDER BY created_at ASC, emoji ASC, actor ASC
  `;
  return mapReactionRows(rows);
});

function mapStoreError<A, E, R>(
  action: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, TreeChatError, R> {
  return Effect.mapError(effect, (error) =>
    isTreeChatError(error)
      ? error
      : new TreeChatError({
          code: "internal",
          message: `Failed to ${action}: ${String(error)}`,
        }),
  );
}

export interface InsertTreeChatNodeInput {
  readonly id: TreeNodeId;
  readonly threadId: ThreadId;
  readonly parents: ReadonlyArray<TreeNodeId>;
  readonly role: TreeNodeRole;
  readonly text: string;
  readonly quote: string | null;
  readonly sourceRunId: RunId | null;
  readonly editedFromId: TreeNodeId | null;
  readonly createdAt: string;
  readonly clientRequestId: string | null;
}

export interface InsertTreeChatNodeResult {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly created: boolean;
}

export interface UpdateTreeChatNodeResult {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly changed: boolean;
  readonly previousText: string;
}

export interface SetTreeChatReactionStoreInput {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly actor: TreeNodeRole;
  readonly emoji: TreeChatReactionEmoji;
  readonly active: boolean;
  readonly createdAt: string;
}

export interface SetTreeChatReactionStoreResult {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly changed: boolean;
}

export interface SetTreeChatDoneOverrideStoreInput {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly doneOverride: TreeChatDoneOverride | null;
}

export interface SetTreeChatDoneOverrideStoreResult {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly changed: boolean;
}

export interface UpdateTreeChatNodeInput {
  readonly threadId: ThreadId;
  readonly nodeId: TreeNodeId;
  readonly text?: string | undefined;
  readonly quote?: string | null | undefined;
  readonly parentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly addParentIds?: ReadonlyArray<TreeNodeId> | undefined;
  readonly removeParentIds?: ReadonlyArray<TreeNodeId> | undefined;
}

export interface DeleteTreeChatNodesStoreInput {
  readonly threadId: ThreadId;
  readonly nodeIds: ReadonlyArray<TreeNodeId>;
  readonly cascade?: boolean | undefined;
}

export interface DeleteTreeChatNodesStoreResult {
  readonly deletedIds: ReadonlyArray<TreeNodeId>;
  readonly updatedNodes: ReadonlyArray<TreeChatNode>;
  readonly latestSeq: number;
}

export const listTreeChatNodes = Effect.fn("TreeChatStore.listNodes")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options?: { readonly afterSeq?: number | undefined },
) {
  const afterSeq = options?.afterSeq ?? 0;
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
      AND seq > ${afterSeq}
    ORDER BY seq ASC
  `;
  if (rows.length === 0) return [] as ReadonlyArray<TreeChatNode>;
  const nodeIds = rows.map((row) => TreeNodeId.make(row.id));
  const reactionsByNodeId = yield* listReactionsForNodeIds(sql, threadId, nodeIds);
  return rows.map((row) => rowToNode(row, reactionsByNodeId.get(TreeNodeId.make(row.id)) ?? []));
});

export const getTreeChatLatestSeq = Effect.fn("TreeChatStore.getLatestSeq")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly latest_seq: number }>`
    SELECT MAX(val) AS latest_seq
    FROM (
      SELECT COALESCE(MAX(seq), 0) AS val
      FROM fork_tree_chat_nodes
      WHERE thread_id = ${threadId}
      UNION ALL
      SELECT latest_seq AS val
      FROM fork_tree_chat_sequences
      WHERE thread_id = ${threadId}
    )
  `;
  return rows[0]?.latest_seq ?? 0;
});

const advanceTreeChatLatestSeq = Effect.fn("TreeChatStore.advanceLatestSeq")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const latestSeq = yield* getTreeChatLatestSeq(sql, threadId);
  const nextSeq = latestSeq + 1;
  yield* sql`
    INSERT INTO fork_tree_chat_sequences (thread_id, latest_seq)
    VALUES (${threadId}, ${nextSeq})
    ON CONFLICT(thread_id) DO UPDATE
    SET latest_seq = MAX(fork_tree_chat_sequences.latest_seq, excluded.latest_seq)
  `;
  return nextSeq;
});

export const getTreeChatNodesByIds = Effect.fn("TreeChatStore.getNodesByIds")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  ids: ReadonlyArray<TreeNodeId>,
) {
  if (ids.length === 0) return [] as ReadonlyArray<TreeChatNode>;
  const uniqueIds = [...new Set(ids)];
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
      AND id IN ${sql.in(uniqueIds)}
    ORDER BY seq ASC
  `;
  if (rows.length === 0) return [] as ReadonlyArray<TreeChatNode>;
  const reactionsByNodeId = yield* listReactionsForNodeIds(
    sql,
    threadId,
    rows.map((row) => TreeNodeId.make(row.id)),
  );
  return rows.map((row) => rowToNode(row, reactionsByNodeId.get(TreeNodeId.make(row.id)) ?? []));
});

export const insertTreeChatNode = Effect.fn("TreeChatStore.insertNode")(function* (
  sql: SqlClient.SqlClient,
  input: InsertTreeChatNodeInput,
): Effect.fn.Return<InsertTreeChatNodeResult, TreeChatError> {
  const dedupedParents = [...new Set(input.parents)];
  return yield* mapStoreError(
    "store Tree Chat card",
    sql.withTransaction(
      Effect.gen(function* () {
        if (input.clientRequestId !== null) {
          const existingRows = yield* sql<TreeChatNodeRow>`
            SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
            FROM fork_tree_chat_nodes
            WHERE thread_id = ${input.threadId}
              AND client_request_id = ${input.clientRequestId}
            LIMIT 1
          `;
          const existing = existingRows[0];
          if (existing !== undefined) {
            const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
            const existingId = TreeNodeId.make(existing.id);
            const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, [
              existingId,
            ]);
            return {
              node: rowToNode(existing, reactionsByNodeId.get(existingId) ?? []),
              latestSeq,
              created: false,
            };
          }
        }

        const referencedIds = [
          ...dedupedParents,
          ...(input.editedFromId === null ? [] : [input.editedFromId]),
        ];
        if (referencedIds.length > 0) {
          const found = yield* getTreeChatNodesByIds(sql, input.threadId, referencedIds);
          const foundIds = new Set(found.map((node) => node.id));
          for (const parentId of dedupedParents) {
            if (!foundIds.has(parentId)) {
              return yield* new TreeChatError({
                code: "not_found",
                message: `Parent card ${parentId} was not found in thread ${input.threadId}.`,
              });
            }
          }
          if (input.editedFromId !== null && !foundIds.has(input.editedFromId)) {
            return yield* new TreeChatError({
              code: "not_found",
              message: `Edited source card ${input.editedFromId} was not found in thread ${input.threadId}.`,
            });
          }
        }

        const nextSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
        const parentsJson = encodeParentsJson(dedupedParents);

        yield* sql`
          INSERT INTO fork_tree_chat_nodes (
            id,
            thread_id,
            parents_json,
            role,
            text,
            quote,
            source_run_id,
            edited_from_id,
            created_at,
            seq,
            client_request_id
          ) VALUES (
            ${input.id},
            ${input.threadId},
            ${parentsJson},
            ${input.role},
            ${input.text},
            ${input.quote},
            ${input.sourceRunId},
            ${input.editedFromId},
            ${input.createdAt},
            ${nextSeq},
            ${input.clientRequestId}
          )
        `;

        const node: TreeChatNode = {
          id: input.id,
          threadId: input.threadId,
          parents: dedupedParents,
          role: input.role,
          text: input.text,
          quote: input.quote,
          sourceRunId: input.sourceRunId,
          editedFromId: input.editedFromId,
          createdAt: input.createdAt,
          seq: nextSeq,
          reactions: [],
          doneOverride: null,
        };
        return { node, latestSeq: nextSeq, created: true };
      }),
    ),
  );
});

export const updateTreeChatUserNode = Effect.fn("TreeChatStore.updateUserNode")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly text: string;
  },
): Effect.fn.Return<UpdateTreeChatNodeResult, TreeChatError> {
  const trimmedText = input.text.trim();
  if (trimmedText.length === 0) {
    return yield* new TreeChatError({
      code: "invalid_request",
      message: "Tree Chat card text cannot be empty.",
    });
  }
  return yield* mapStoreError(
    "update Tree Chat user card",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
            AND id = ${input.nodeId}
          LIMIT 1
        `;
        const existing = rows[0];
        if (existing === undefined) {
          return yield* new TreeChatError({
            code: "not_found",
            message: `Tree Chat card ${input.nodeId} was not found in thread ${input.threadId}.`,
          });
        }
        if (existing.role !== "user") {
          return yield* new TreeChatError({
            code: "invalid_request",
            message: `Tree Chat card ${input.nodeId} is not a user card.`,
          });
        }

        const changed = existing.text !== trimmedText;
        if (changed) {
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET text = ${trimmedText}
            WHERE thread_id = ${input.threadId}
              AND id = ${input.nodeId}
          `;
        }
        const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, [
          input.nodeId,
        ]);
        return {
          node: rowToNode(
            { ...existing, text: trimmedText },
            reactionsByNodeId.get(input.nodeId) ?? [],
          ),
          latestSeq,
          changed,
          previousText: existing.text,
        };
      }),
    ),
  );
});

function normalizeQuoteUpdate(
  existingQuote: string | null,
  quote: string | null | undefined,
): string | null {
  if (quote === undefined) return existingQuote;
  if (quote === null) return null;
  const trimmed = quote.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export const updateTreeChatNode = Effect.fn("TreeChatStore.updateNode")(function* (
  sql: SqlClient.SqlClient,
  input: UpdateTreeChatNodeInput,
): Effect.fn.Return<UpdateTreeChatNodeResult, TreeChatError> {
  const trimmedText = input.text === undefined ? undefined : input.text.trim();
  const hasParentEdit =
    input.parentIds !== undefined ||
    (input.addParentIds !== undefined && input.addParentIds.length > 0) ||
    (input.removeParentIds !== undefined && input.removeParentIds.length > 0);
  const hasQuoteEdit = input.quote !== undefined;

  if (trimmedText === undefined && !hasQuoteEdit && !hasParentEdit) {
    return yield* new TreeChatError({
      code: "invalid_request",
      message:
        "Provide at least one field to update (text, quote, parentIds, addParentIds, or removeParentIds).",
    });
  }
  if (trimmedText !== undefined && trimmedText.length === 0) {
    return yield* new TreeChatError({
      code: "invalid_request",
      message: "Tree Chat card text cannot be empty.",
    });
  }
  if (
    input.parentIds !== undefined &&
    (input.addParentIds !== undefined || input.removeParentIds !== undefined)
  ) {
    return yield* new TreeChatError({
      code: "invalid_request",
      message: "Cannot combine parentIds with addParentIds or removeParentIds.",
    });
  }

  return yield* mapStoreError(
    "update Tree Chat card",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
            AND id = ${input.nodeId}
          LIMIT 1
        `;
        const existing = rows[0];
        if (existing === undefined) {
          return yield* new TreeChatError({
            code: "not_found",
            message: `Tree Chat card ${input.nodeId} was not found in thread ${input.threadId}.`,
          });
        }

        const existingParents = parseParentsJson(existing.parents_json);
        let nextParents: ReadonlyArray<TreeNodeId> = existingParents;

        if (hasParentEdit) {
          const graphRows = yield* sql<{ readonly id: string; readonly parents_json: string }>`
            SELECT id, parents_json
            FROM fork_tree_chat_nodes
            WHERE thread_id = ${input.threadId}
          `;
          const resolved = resolveEditedParents({
            threadId: input.threadId,
            nodeId: input.nodeId,
            existingParents,
            nodes: graphRows.map((row) => ({
              id: TreeNodeId.make(row.id),
              parents: parseParentsJson(row.parents_json),
            })),
            parentIds: input.parentIds,
            addParentIds: input.addParentIds,
            removeParentIds: input.removeParentIds,
          });
          if (!resolved.ok) {
            return yield* new TreeChatError(resolved.error);
          }
          nextParents = resolved.value;
        }

        const nextText = trimmedText ?? existing.text;
        const nextQuote = normalizeQuoteUpdate(existing.quote, input.quote);
        const nextParentsJson = encodeParentsJson(nextParents);
        const changed =
          nextText !== existing.text ||
          nextQuote !== existing.quote ||
          !sameParentList(existingParents, nextParents);

        if (changed) {
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET text = ${nextText},
                quote = ${nextQuote},
                parents_json = ${nextParentsJson}
            WHERE thread_id = ${input.threadId}
              AND id = ${input.nodeId}
          `;
        }

        const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, [
          input.nodeId,
        ]);
        return {
          node: rowToNode(
            { ...existing, text: nextText, quote: nextQuote, parents_json: nextParentsJson },
            reactionsByNodeId.get(input.nodeId) ?? [],
          ),
          latestSeq,
          changed,
          previousText: existing.text,
        };
      }),
    ),
  );
});

export const deleteTreeChatNodes = Effect.fn("TreeChatStore.deleteNodes")(function* (
  sql: SqlClient.SqlClient,
  input: DeleteTreeChatNodesStoreInput,
): Effect.fn.Return<DeleteTreeChatNodesStoreResult, TreeChatError> {
  return yield* mapStoreError(
    "delete Tree Chat cards",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
          ORDER BY seq ASC
        `;
        const rowById = new Map<TreeNodeId, TreeChatNodeRow>();
        const graphNodes: Array<TreeChatGraphNode> = [];
        for (const row of rows) {
          const id = TreeNodeId.make(row.id);
          rowById.set(id, row);
          graphNodes.push({
            id,
            parents: parseParentsJson(row.parents_json),
            editedFromId: row.edited_from_id === null ? null : TreeNodeId.make(row.edited_from_id),
            seq: row.seq,
          });
        }

        const plan = planTreeChatDeletion({
          threadId: input.threadId,
          targetIds: input.nodeIds,
          cascade: input.cascade ?? false,
          nodes: graphNodes,
        });
        if (!plan.ok) {
          return yield* new TreeChatError(plan.error);
        }

        const { deletedIds, rewiredNodes } = plan.value;
        // Advance monotonic sequence before deleting nodes so pre-existing threads without a
        // fork_tree_chat_sequences row still preserve their pre-delete MAX(seq).
        const latestSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
        yield* sql`
          DELETE FROM fork_tree_chat_reactions
          WHERE thread_id = ${input.threadId}
            AND node_id IN ${sql.in(deletedIds)}
        `;
        yield* sql`
          DELETE FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
            AND id IN ${sql.in(deletedIds)}
        `;

        for (const rewired of rewiredNodes) {
          const parentsJson = encodeParentsJson(rewired.parents);
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET parents_json = ${parentsJson},
                edited_from_id = ${rewired.editedFromId}
            WHERE thread_id = ${input.threadId}
              AND id = ${rewired.id}
          `;
        }

        const rewiredIds = rewiredNodes.map((entry) => entry.id);
        const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, rewiredIds);
        const updatedNodes = rewiredNodes.map((rewired) => {
          const original = rowById.get(rewired.id)!;
          return rowToNode(
            {
              ...original,
              parents_json: encodeParentsJson(rewired.parents),
              edited_from_id: rewired.editedFromId,
            },
            reactionsByNodeId.get(rewired.id) ?? [],
          );
        });

        return {
          deletedIds,
          updatedNodes,
          latestSeq,
        };
      }),
    ),
  );
});

export const setTreeChatReaction = Effect.fn("TreeChatStore.setReaction")(function* (
  sql: SqlClient.SqlClient,
  input: SetTreeChatReactionStoreInput,
): Effect.fn.Return<SetTreeChatReactionStoreResult, TreeChatError> {
  return yield* mapStoreError(
    "update Tree Chat reaction",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
            AND id = ${input.nodeId}
          LIMIT 1
        `;
        const existing = rows[0];
        if (existing === undefined) {
          return yield* new TreeChatError({
            code: "not_found",
            message: `Tree Chat card ${input.nodeId} was not found in thread ${input.threadId}.`,
          });
        }

        const existingReaction = yield* sql<{ readonly emoji: string }>`
          SELECT emoji
          FROM fork_tree_chat_reactions
          WHERE thread_id = ${input.threadId}
            AND node_id = ${input.nodeId}
            AND actor = ${input.actor}
            AND emoji = ${input.emoji}
          LIMIT 1
        `;
        const alreadyPresent = existingReaction.length > 0;
        let changed = false;

        if (input.active && !alreadyPresent) {
          yield* sql`
            INSERT OR IGNORE INTO fork_tree_chat_reactions (
              thread_id,
              node_id,
              actor,
              emoji,
              created_at
            ) VALUES (
              ${input.threadId},
              ${input.nodeId},
              ${input.actor},
              ${input.emoji},
              ${input.createdAt}
            )
          `;
          changed = true;
        } else if (!input.active && alreadyPresent) {
          yield* sql`
            DELETE FROM fork_tree_chat_reactions
            WHERE thread_id = ${input.threadId}
              AND node_id = ${input.nodeId}
              AND actor = ${input.actor}
              AND emoji = ${input.emoji}
          `;
          changed = true;
        }

        const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, [
          input.nodeId,
        ]);
        return {
          node: rowToNode(existing, reactionsByNodeId.get(input.nodeId) ?? []),
          latestSeq,
          changed,
        };
      }),
    ),
  );
});

export const setTreeChatDoneOverride = Effect.fn("TreeChatStore.setDoneOverride")(function* (
  sql: SqlClient.SqlClient,
  input: SetTreeChatDoneOverrideStoreInput,
): Effect.fn.Return<SetTreeChatDoneOverrideStoreResult, TreeChatError> {
  return yield* mapStoreError(
    "update Tree Chat done override",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, done_override
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${input.threadId}
            AND id = ${input.nodeId}
          LIMIT 1
        `;
        const existing = rows[0];
        if (existing === undefined) {
          return yield* new TreeChatError({
            code: "not_found",
            message: `Tree Chat card ${input.nodeId} was not found in thread ${input.threadId}.`,
          });
        }

        const currentOverride = parseDoneOverride(existing.done_override);
        const changed = currentOverride !== input.doneOverride;
        if (changed) {
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET done_override = ${input.doneOverride}
            WHERE thread_id = ${input.threadId}
              AND id = ${input.nodeId}
          `;
        }

        const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        const reactionsByNodeId = yield* listReactionsForNodeIds(sql, input.threadId, [
          input.nodeId,
        ]);
        return {
          node: rowToNode(
            { ...existing, done_override: input.doneOverride },
            reactionsByNodeId.get(input.nodeId) ?? [],
          ),
          latestSeq,
          changed,
        };
      }),
    ),
  );
});
