import {
  RunId,
  ThreadId,
  TreeChatError,
  TreeNodeId,
  type TreeChatNode,
  type TreeNodeRole,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const isTreeChatError = Schema.is(TreeChatError);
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

function rowToNode(row: TreeChatNodeRow): TreeChatNode {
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
  };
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
  return rows.map(rowToNode);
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
  return rows.map(rowToNode);
});

export const insertTreeChatNode = Effect.fn("TreeChatStore.insertNode")(function* (
  sql: SqlClient.SqlClient,
  input: InsertTreeChatNodeInput,
): Effect.fn.Return<InsertTreeChatNodeResult, TreeChatError> {
  const dedupedParents = [...new Set(input.parents)];
  return yield* sql
    .withTransaction(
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
            return { node: rowToNode(existing), latestSeq, created: false };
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
        };
        return { node, latestSeq: nextSeq, created: true };
      }),
    )
    .pipe(
      Effect.catchIf(
        (error): error is Exclude<typeof error, TreeChatError> => !isTreeChatError(error),
        (error) =>
          Effect.fail(
            new TreeChatError({
              code: "internal",
              message: `Failed to store Tree Chat card: ${String(error)}`,
            }),
          ),
      ),
    );
});
