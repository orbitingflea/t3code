import {
  RunId,
  ThreadId,
  TreeChatError,
  TreeChatReactionEmoji,
  TreeNodeId,
  type TreeChatNode,
  type TreeChatReaction,
  type TreeNodeRole,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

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
      client_request_id TEXT
    )
  `;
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

export const listTreeChatNodes = Effect.fn("TreeChatStore.listNodes")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  options?: { readonly afterSeq?: number | undefined },
) {
  const afterSeq = options?.afterSeq ?? 0;
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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
    SELECT COALESCE(MAX(seq), 0) AS latest_seq
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
  `;
  return rows[0]?.latest_seq ?? 0;
});

export const getTreeChatNodesByIds = Effect.fn("TreeChatStore.getNodesByIds")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  ids: ReadonlyArray<TreeNodeId>,
) {
  if (ids.length === 0) return [] as ReadonlyArray<TreeChatNode>;
  const uniqueIds = [...new Set(ids)];
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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
            SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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

        const latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        const nextSeq = latestSeq + 1;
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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

function collectDescendantIds(
  allRows: ReadonlyArray<{ readonly id: string; readonly parents_json: string }>,
  rootId: TreeNodeId,
): Set<TreeNodeId> {
  const childrenByParent = new Map<TreeNodeId, Array<TreeNodeId>>();
  for (const row of allRows) {
    const childId = TreeNodeId.make(row.id);
    for (const parentId of parseParentsJson(row.parents_json)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(childId);
      childrenByParent.set(parentId, list);
    }
  }
  const visited = new Set<TreeNodeId>([rootId]);
  const stack: Array<TreeNodeId> = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        stack.push(childId);
      }
    }
  }
  return visited;
}

export const updateTreeChatAssistantNode = Effect.fn("TreeChatStore.updateAssistantNode")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly threadId: ThreadId;
      readonly nodeId: TreeNodeId;
      readonly text?: string | undefined;
      readonly addParentIds?: ReadonlyArray<TreeNodeId> | undefined;
    },
  ): Effect.fn.Return<UpdateTreeChatNodeResult, TreeChatError> {
    const trimmedText = input.text === undefined ? undefined : input.text.trim();
    const dedupedAddParents =
      input.addParentIds === undefined ? [] : [...new Set(input.addParentIds)];

    if (trimmedText === undefined && dedupedAddParents.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Provide updated text, addParentIds, or both.",
      });
    }
    if (trimmedText !== undefined && trimmedText.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat card text cannot be empty.",
      });
    }

    return yield* mapStoreError(
      "update Tree Chat assistant card",
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<TreeChatNodeRow>`
            SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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
          if (existing.role !== "assistant") {
            return yield* new TreeChatError({
              code: "invalid_request",
              message: `Tree Chat card ${input.nodeId} is not an assistant card.`,
            });
          }

          const existingParents = parseParentsJson(existing.parents_json);
          let nextParents: ReadonlyArray<TreeNodeId> = existingParents;

          if (dedupedAddParents.length > 0) {
            for (const parentId of dedupedAddParents) {
              if (parentId === input.nodeId) {
                return yield* new TreeChatError({
                  code: "invalid_request",
                  message: `Card ${input.nodeId} cannot link to itself as a parent.`,
                });
              }
            }
            const graphRows = yield* sql<{ readonly id: string; readonly parents_json: string }>`
              SELECT id, parents_json
              FROM fork_tree_chat_nodes
              WHERE thread_id = ${input.threadId}
            `;
            const existingIds = new Set(graphRows.map((row) => TreeNodeId.make(row.id)));
            for (const parentId of dedupedAddParents) {
              if (!existingIds.has(parentId)) {
                return yield* new TreeChatError({
                  code: "not_found",
                  message: `Parent card ${parentId} was not found in thread ${input.threadId}.`,
                });
              }
            }
            const descendants = collectDescendantIds(graphRows, input.nodeId);
            for (const parentId of dedupedAddParents) {
              if (descendants.has(parentId)) {
                return yield* new TreeChatError({
                  code: "invalid_request",
                  message: `Linking parent ${parentId} to ${input.nodeId} would create a cycle.`,
                });
              }
            }
            const existingParentSet = new Set(existingParents);
            const appended = dedupedAddParents.filter(
              (parentId) => !existingParentSet.has(parentId),
            );
            if (appended.length > 0) {
              nextParents = [...existingParents, ...appended];
            }
          }

          const nextText = trimmedText ?? existing.text;
          const nextParentsJson = encodeParentsJson(nextParents);
          const changed =
            nextText !== existing.text || nextParents.length !== existingParents.length;

          if (changed) {
            yield* sql`
              UPDATE fork_tree_chat_nodes
              SET text = ${nextText},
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
              { ...existing, text: nextText, parents_json: nextParentsJson },
              reactionsByNodeId.get(input.nodeId) ?? [],
            ),
            latestSeq,
            changed,
            previousText: existing.text,
          };
        }),
      ),
    );
  },
);

export const setTreeChatReaction = Effect.fn("TreeChatStore.setReaction")(function* (
  sql: SqlClient.SqlClient,
  input: SetTreeChatReactionStoreInput,
): Effect.fn.Return<SetTreeChatReactionStoreResult, TreeChatError> {
  return yield* mapStoreError(
    "update Tree Chat reaction",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq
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
