import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TreeChatDoneOverride,
  TreeChatError,
  type TreeChatNode,
  type TreeChatReaction,
  TreeChatReactionEmoji,
  TreeChatVoiceAttachment,
  TreeNodeId,
  type TreeNodeRole,
} from "@t3tools/contracts/fork/treeChat";
import { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import { treeChatVoiceMessageId } from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { planTreeChatDeletion, resolveEditedParents, sameParentList } from "./treeChatGraph.ts";

const isTreeChatError = Schema.is(TreeChatError);
const isReactionEmoji = Schema.is(TreeChatReactionEmoji);
const nodeIdsJsonSchema = Schema.fromJsonString(Schema.Array(TreeNodeId));
const encodeNodeIdsJson = Schema.encodeSync(nodeIdsJsonSchema);
const decodeNodeIdsJsonOption = Schema.decodeUnknownOption(nodeIdsJsonSchema);
const voiceAttachmentJsonSchema = Schema.fromJsonString(TreeChatVoiceAttachment);
const encodeVoiceAttachmentJson = Schema.encodeSync(voiceAttachmentJsonSchema);
const decodeVoiceAttachmentJsonOption = Schema.decodeUnknownOption(voiceAttachmentJsonSchema);
const decodeVoiceTranscriptsJsonOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(VoiceMessageTranscripts),
);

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
  readonly updated_seq: number | null;
  readonly done_override: string | null;
  readonly consolidated_from_json: string | null;
  readonly consolidated_by_id: string | null;
  readonly voice_attachment_json: string | null;
}

interface TreeChatReactionRow {
  readonly node_id: string;
  readonly actor: string;
  readonly emoji: string;
  readonly created_at: string;
}

export const treeChatNotFound = (message: string) =>
  new TreeChatError({ code: "not_found", message });

export const treeChatInvalid = (message: string) =>
  new TreeChatError({ code: "invalid_request", message });

const nodeNotFound = (threadId: ThreadId, nodeId: TreeNodeId) =>
  treeChatNotFound(`Tree Chat card ${nodeId} was not found in thread ${threadId}.`);

const mapStoreError =
  (action: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, TreeChatError, R> =>
    Effect.mapError(effect, (error) =>
      isTreeChatError(error)
        ? error
        : new TreeChatError({
            code: "internal",
            message: `Failed to ${action}: ${String(error)}`,
          }),
    );

const storeTransaction =
  (action: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>, sql: SqlClient.SqlClient) =>
    sql.withTransaction(effect).pipe(mapStoreError(action));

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
      updated_seq INTEGER,
      client_request_id TEXT,
      done_override TEXT,
      consolidated_from_json TEXT,
      consolidated_by_id TEXT,
      voice_attachment_json TEXT
    )
  `;
  const nodeColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(fork_tree_chat_nodes)
  `;
  const columnNames = new Set(nodeColumns.map((column) => column.name));
  for (const [name, type] of [
    ["done_override", "TEXT"],
    ["updated_seq", "INTEGER"],
    ["consolidated_from_json", "TEXT"],
    ["consolidated_by_id", "TEXT"],
    ["voice_attachment_json", "TEXT"],
  ] as const) {
    if (!columnNames.has(name)) {
      yield* sql.unsafe(`ALTER TABLE fork_tree_chat_nodes ADD COLUMN ${name} ${type}`);
    }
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

const parseNodeIdsJson = (raw: string | null): ReadonlyArray<TreeNodeId> =>
  Option.getOrElse(decodeNodeIdsJsonOption(raw), () => []);

const nullableNodeId = (raw: string | null) => (raw === null ? null : TreeNodeId.make(raw));

function rowToNode(
  row: TreeChatNodeRow,
  reactions: ReadonlyArray<TreeChatReaction>,
  voiceTranscripts?: VoiceMessageTranscripts | undefined,
): TreeChatNode {
  const consolidatedFromIds = parseNodeIdsJson(row.consolidated_from_json);
  const voice = Option.getOrUndefined(decodeVoiceAttachmentJsonOption(row.voice_attachment_json));
  return {
    id: TreeNodeId.make(row.id),
    threadId: ThreadId.make(row.thread_id),
    parents: parseNodeIdsJson(row.parents_json),
    role: row.role === "assistant" ? "assistant" : "user",
    text: row.text,
    quote: row.quote,
    sourceRunId: row.source_run_id === null ? null : RunId.make(row.source_run_id),
    editedFromId: nullableNodeId(row.edited_from_id),
    createdAt: row.created_at,
    seq: row.seq,
    ...(row.updated_seq !== null && row.updated_seq > row.seq
      ? { updatedSeq: row.updated_seq }
      : {}),
    reactions,
    doneOverride:
      row.done_override === "done" || row.done_override === "undone" ? row.done_override : null,
    ...(consolidatedFromIds.length > 0 ? { consolidatedFromIds } : {}),
    ...(row.consolidated_by_id === null
      ? {}
      : { consolidatedById: TreeNodeId.make(row.consolidated_by_id) }),
    ...(voice === undefined
      ? {}
      : {
          voice: {
            ...voice,
            ...(voiceTranscripts?.[voice.attachmentId] ?? {
              status: "pending" as const,
              updatedAt: row.created_at,
            }),
          },
        }),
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

const listVoiceTranscriptsForRows = Effect.fn("TreeChatStore.listVoiceTranscriptsForRows")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, rows: ReadonlyArray<TreeChatNodeRow>) {
    const voiceMessageIds = rows.flatMap((row) =>
      row.voice_attachment_json === null ? [] : [treeChatVoiceMessageId(TreeNodeId.make(row.id))],
    );
    if (voiceMessageIds.length === 0) {
      return new Map<MessageId, VoiceMessageTranscripts>();
    }
    const transcriptRows = yield* sql<{
      readonly message_id: string;
      readonly voice_transcripts_json: string | null;
    }>`
      SELECT
        message_id,
        json_extract(payload_json, '$.voiceTranscripts') AS voice_transcripts_json
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId}
        AND message_id IN ${sql.in(voiceMessageIds)}
        AND json_valid(payload_json)
    `;
    const byMessageId = new Map<MessageId, VoiceMessageTranscripts>();
    for (const row of transcriptRows) {
      if (row.voice_transcripts_json === null) continue;
      const decoded = Option.getOrUndefined(
        decodeVoiceTranscriptsJsonOption(row.voice_transcripts_json),
      );
      if (decoded !== undefined) {
        byMessageId.set(MessageId.make(row.message_id), decoded);
      }
    }
    return byMessageId;
  },
);

const hydrateNodeRows = Effect.fn("TreeChatStore.hydrateNodeRows")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  rows: ReadonlyArray<TreeChatNodeRow>,
) {
  if (rows.length === 0) return [] as ReadonlyArray<TreeChatNode>;
  const nodeIds = rows.map((row) => TreeNodeId.make(row.id));
  const [reactionsByNodeId, voiceTranscriptsByMessageId] = yield* Effect.all([
    listReactionsForNodeIds(sql, threadId, nodeIds),
    listVoiceTranscriptsForRows(sql, threadId, rows),
  ]);
  return rows.map((row) => {
    const nodeId = TreeNodeId.make(row.id);
    return rowToNode(
      row,
      reactionsByNodeId.get(nodeId) ?? [],
      voiceTranscriptsByMessageId.get(treeChatVoiceMessageId(nodeId)),
    );
  });
});

const normalizeQuote = (quote: string | null) => quote?.trim() || null;

const selectNodeRow = Effect.fn("TreeChatStore.selectNodeRow")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  nodeId: TreeNodeId,
) {
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT * FROM fork_tree_chat_nodes WHERE thread_id = ${threadId} AND id = ${nodeId}
  `;
  return rows[0] ?? null;
});

const requireNodeRow = Effect.fn("TreeChatStore.requireNodeRow")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  nodeId: TreeNodeId,
) {
  return (yield* selectNodeRow(sql, threadId, nodeId)) ?? (yield* nodeNotFound(threadId, nodeId));
});

const selectThreadRows = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<TreeChatNodeRow>`
  SELECT * FROM fork_tree_chat_nodes WHERE thread_id = ${threadId} ORDER BY seq ASC
`;

/** The card as a write left it. `changed` is false when the write had nothing to do. */
export interface TreeChatNodeWrite {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly changed: boolean;
}

const readNodeWrite = Effect.fn("TreeChatStore.readNodeWrite")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  row: TreeChatNodeRow,
  changed: boolean,
) {
  const latestSeq = yield* getTreeChatLatestSeq(sql, threadId);
  const [node] = yield* hydrateNodeRows(sql, threadId, [row]);
  return { node: node!, latestSeq, changed } satisfies TreeChatNodeWrite;
});

const requireUnconsolidated = (row: TreeChatNodeRow, action: "editing" | "deleting") =>
  row.consolidated_by_id === null
    ? Effect.void
    : treeChatInvalid(
        `Expand consolidated card ${row.consolidated_by_id} before ${action} ${row.id}.`,
      );

const rowsToGraphNodes = (rows: ReadonlyArray<TreeChatNodeRow>) =>
  rows.map((row) => ({
    id: TreeNodeId.make(row.id),
    parents: parseNodeIdsJson(row.parents_json),
    editedFromId: nullableNodeId(row.edited_from_id),
    seq: row.seq,
    consolidatedById: nullableNodeId(row.consolidated_by_id),
    consolidatedFromIds: parseNodeIdsJson(row.consolidated_from_json),
  }));

interface InsertTreeChatNodeInput {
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
  readonly voice?: TreeChatVoiceAttachment | undefined;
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

export interface DeleteTreeChatNodesInput {
  readonly threadId: ThreadId;
  readonly nodeIds: ReadonlyArray<TreeNodeId>;
  readonly cascade?: boolean | undefined;
}

export interface DeleteTreeChatNodesResult {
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
    SELECT * FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
      AND (seq > ${afterSeq} OR COALESCE(updated_seq, seq) > ${afterSeq})
    ORDER BY seq ASC
  `;
  return yield* hydrateNodeRows(sql, threadId, rows);
}, mapStoreError("load Tree Chat nodes"));

export const getTreeChatLatestSeq = Effect.fn("TreeChatStore.getLatestSeq")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const seqRows = yield* sql<{ readonly latest_seq: number }>`
    SELECT latest_seq FROM fork_tree_chat_sequences WHERE thread_id = ${threadId}
  `;
  if (seqRows[0] !== undefined) return seqRows[0].latest_seq;
  const nodeRows = yield* sql<{ readonly latest_seq: number }>`
    SELECT COALESCE(MAX(CASE WHEN updated_seq > seq THEN updated_seq ELSE seq END), 0) AS latest_seq
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
  `;
  return nodeRows[0]?.latest_seq ?? 0;
}, mapStoreError("load Tree Chat sequence"));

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
  if (ids.length === 0) return [];
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT * FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId} AND id IN ${sql.in([...new Set(ids)])}
    ORDER BY seq ASC
  `;
  return yield* hydrateNodeRows(sql, threadId, rows);
}, mapStoreError("load Tree Chat cards"));

export const findTreeChatNodeByClientRequestId = Effect.fn(
  "TreeChatStore.findNodeByClientRequestId",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId, clientRequestId: string | null) {
  if (clientRequestId === null) return null;
  const rows = yield* sql<TreeChatNodeRow>`
    SELECT * FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId} AND client_request_id = ${clientRequestId}
  `;
  const row = rows[0];
  return row === undefined ? null : yield* readNodeWrite(sql, threadId, row, false);
}, mapStoreError("look up Tree Chat card by clientRequestId"));

const insertNodeRow = Effect.fn("TreeChatStore.insertNodeRow")(function* (
  sql: SqlClient.SqlClient,
  row: Omit<TreeChatNodeRow, "seq" | "updated_seq" | "done_override" | "consolidated_by_id"> & {
    readonly client_request_id: string | null;
  },
) {
  const latestSeq = yield* advanceTreeChatLatestSeq(sql, ThreadId.make(row.thread_id));
  const inserted = {
    ...row,
    seq: latestSeq,
    updated_seq: null,
    done_override: null,
    consolidated_by_id: null,
  };
  yield* sql`INSERT INTO fork_tree_chat_nodes ${sql.insert(inserted)}`;
  return { node: rowToNode(inserted, []), latestSeq, changed: true } satisfies TreeChatNodeWrite;
});

export const insertTreeChatNode = Effect.fn("TreeChatStore.insertNode")(function* (
  sql: SqlClient.SqlClient,
  input: InsertTreeChatNodeInput,
) {
  const existing = yield* findTreeChatNodeByClientRequestId(
    sql,
    input.threadId,
    input.clientRequestId,
  );
  if (existing !== null) return existing;

  const parents = [...new Set(input.parents)];
  const referenced = yield* getTreeChatNodesByIds(sql, input.threadId, [
    ...parents,
    ...(input.editedFromId === null ? [] : [input.editedFromId]),
  ]);
  const foundIds = new Set(referenced.map((node) => node.id));
  const missingParent = parents.find((id) => !foundIds.has(id));
  if (missingParent !== undefined) {
    return yield* treeChatNotFound(
      `Parent card ${missingParent} was not found in thread ${input.threadId}.`,
    );
  }
  if (input.editedFromId !== null && !foundIds.has(input.editedFromId)) {
    return yield* treeChatNotFound(
      `Edited source card ${input.editedFromId} was not found in thread ${input.threadId}.`,
    );
  }

  return yield* insertNodeRow(sql, {
    id: input.id,
    thread_id: input.threadId,
    parents_json: encodeNodeIdsJson(parents),
    role: input.role,
    text: input.text,
    quote: normalizeQuote(input.quote),
    source_run_id: input.sourceRunId,
    edited_from_id: input.editedFromId,
    created_at: input.createdAt,
    client_request_id: input.clientRequestId,
    consolidated_from_json: null,
    voice_attachment_json:
      input.voice === undefined ? null : encodeVoiceAttachmentJson(input.voice),
  });
}, storeTransaction("store Tree Chat card"));

export const touchTreeChatNodeSeq = Effect.fn("TreeChatStore.touchNodeSeq")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  nodeId: TreeNodeId,
) {
  const row = yield* selectNodeRow(sql, threadId, nodeId);
  if (row === null || row.voice_attachment_json === null) return null;
  const latestSeq = yield* advanceTreeChatLatestSeq(sql, threadId);
  yield* sql`
    UPDATE fork_tree_chat_nodes SET updated_seq = ${latestSeq}
    WHERE thread_id = ${threadId} AND id = ${nodeId}
  `;
  return yield* readNodeWrite(sql, threadId, { ...row, updated_seq: latestSeq }, true);
}, storeTransaction("advance Tree Chat card sequence"));

/** A user rewriting their own card. Unlike an agent edit, it does not mark the card unread. */
export const updateTreeChatUserNode = Effect.fn("TreeChatStore.updateUserNode")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly threadId: ThreadId; readonly nodeId: TreeNodeId; readonly text: string },
) {
  const text = input.text.trim();
  if (text.length === 0) return yield* treeChatInvalid("Tree Chat card text cannot be empty.");
  const row = yield* requireNodeRow(sql, input.threadId, input.nodeId);
  if (row.role !== "user") {
    return yield* treeChatInvalid(`Tree Chat card ${input.nodeId} is not a user card.`);
  }
  yield* requireUnconsolidated(row, "editing");
  yield* sql`
    UPDATE fork_tree_chat_nodes SET text = ${text}
    WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
  `;
  return {
    ...(yield* readNodeWrite(sql, input.threadId, { ...row, text }, row.text !== text)),
    previousText: row.text,
  };
}, storeTransaction("update Tree Chat user card"));

export const restoreTreeChatUserNodeText = Effect.fn("TreeChatStore.restoreUserNodeText")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, nodeId: TreeNodeId, text: string) {
    yield* sql`
      UPDATE fork_tree_chat_nodes SET text = ${text}
      WHERE thread_id = ${threadId} AND id = ${nodeId} AND role = 'user'
    `;
  },
  storeTransaction("restore Tree Chat user card text"),
);

export const updateTreeChatNode = Effect.fn("TreeChatStore.updateNode")(function* (
  sql: SqlClient.SqlClient,
  input: UpdateTreeChatNodeInput,
) {
  const trimmedText = input.text?.trim();
  const hasParentEdit =
    input.parentIds !== undefined ||
    (input.addParentIds?.length ?? 0) > 0 ||
    (input.removeParentIds?.length ?? 0) > 0;
  if (trimmedText === undefined && input.quote === undefined && !hasParentEdit) {
    return yield* treeChatInvalid(
      "Provide at least one field to update (text, quote, parentIds, addParentIds, or removeParentIds).",
    );
  }
  if (trimmedText === "") {
    return yield* treeChatInvalid("Tree Chat card text cannot be empty.");
  }

  const row = yield* requireNodeRow(sql, input.threadId, input.nodeId);
  yield* requireUnconsolidated(row, "editing");
  const existingParents = parseNodeIdsJson(row.parents_json);
  let parents = existingParents;
  if (hasParentEdit) {
    const resolved = resolveEditedParents({
      threadId: input.threadId,
      nodeId: input.nodeId,
      existingParents,
      nodes: (yield* selectThreadRows(sql, input.threadId)).map((other) => ({
        id: TreeNodeId.make(other.id),
        parents: parseNodeIdsJson(other.parents_json),
      })),
      parentIds: input.parentIds,
      addParentIds: input.addParentIds,
      removeParentIds: input.removeParentIds,
    });
    if (!resolved.ok) return yield* new TreeChatError(resolved.error);
    parents = resolved.value;
  }

  const text = trimmedText ?? row.text;
  const quote = input.quote === undefined ? row.quote : normalizeQuote(input.quote);
  const contentChanged = text !== row.text || quote !== row.quote;
  // Keep `seq` fixed for stable layout order; a new `updated_seq` re-lights unread dots.
  const next = {
    ...row,
    text,
    quote,
    parents_json: encodeNodeIdsJson(parents),
    updated_seq: contentChanged
      ? yield* advanceTreeChatLatestSeq(sql, input.threadId)
      : row.updated_seq,
  };
  yield* sql`
    UPDATE fork_tree_chat_nodes
    SET text = ${next.text}, quote = ${next.quote},
        parents_json = ${next.parents_json}, updated_seq = ${next.updated_seq}
    WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
  `;
  return yield* readNodeWrite(
    sql,
    input.threadId,
    next,
    contentChanged || !sameParentList(existingParents, parents),
  );
}, storeTransaction("update Tree Chat card"));

export const deleteTreeChatNodes = Effect.fn("TreeChatStore.deleteNodes")(function* (
  sql: SqlClient.SqlClient,
  input: DeleteTreeChatNodesInput,
) {
  const rows = yield* selectThreadRows(sql, input.threadId);
  const plan = planTreeChatDeletion({
    threadId: input.threadId,
    targetIds: input.nodeIds,
    cascade: input.cascade ?? false,
    nodes: rowsToGraphNodes(rows),
  });
  if (!plan.ok) return yield* new TreeChatError(plan.error);

  const deletedIds = plan.value.deletedIds;
  const deleted = new Set<string>(deletedIds);
  const rowById = new Map(rows.map((row) => [row.id, row] as const));
  const rewiredById = new Map<string, (typeof plan.value.rewiredNodes)[number]>(
    plan.value.rewiredNodes.map((node) => [node.id, node]),
  );

  const survivingConsolidator = (id: string | null): string | null => {
    let current = id;
    const seen = new Set<string>();
    while (current !== null && deleted.has(current) && !seen.has(current)) {
      seen.add(current);
      current = rowById.get(current)?.consolidated_by_id ?? null;
    }
    return current !== null && deleted.has(current) ? null : current;
  };
  const expandSurvivingSources = (sources: ReadonlyArray<TreeNodeId>): Array<TreeNodeId> => {
    const result: Array<TreeNodeId> = [];
    const seen = new Set<TreeNodeId>();
    const visit = (ids: ReadonlyArray<TreeNodeId>, visiting: Set<TreeNodeId>) => {
      for (const id of ids) {
        if (!deleted.has(id)) {
          if (!seen.has(id)) {
            seen.add(id);
            result.push(id);
          }
        } else if (!visiting.has(id)) {
          visiting.add(id);
          visit(parseNodeIdsJson(rowById.get(id)?.consolidated_from_json ?? null), visiting);
        }
      }
    };
    visit(sources, new Set());
    return result;
  };

  // Advance before deleting: a thread without a fork_tree_chat_sequences row still reads MAX(seq).
  const latestSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
  yield* sql`
    DELETE FROM fork_tree_chat_reactions
    WHERE thread_id = ${input.threadId} AND node_id IN ${sql.in(deletedIds)}
  `;
  yield* sql`
    DELETE FROM fork_tree_chat_nodes
    WHERE thread_id = ${input.threadId} AND id IN ${sql.in(deletedIds)}
  `;

  const updatedRows: Array<TreeChatNodeRow> = [];
  for (const row of rows) {
    if (deleted.has(row.id)) continue;
    const rewired = rewiredById.get(row.id);
    const sources = parseNodeIdsJson(row.consolidated_from_json);
    const keptSources = expandSurvivingSources(sources);
    const nextConsolidatedById = survivingConsolidator(row.consolidated_by_id);
    if (
      rewired === undefined &&
      nextConsolidatedById === row.consolidated_by_id &&
      sameParentList(sources, keptSources)
    ) {
      continue;
    }
    const next = {
      ...row,
      parents_json: rewired === undefined ? row.parents_json : encodeNodeIdsJson(rewired.parents),
      edited_from_id: rewired === undefined ? row.edited_from_id : rewired.editedFromId,
      consolidated_by_id: nextConsolidatedById,
      consolidated_from_json: keptSources.length === 0 ? null : encodeNodeIdsJson(keptSources),
    };
    yield* sql`
      UPDATE fork_tree_chat_nodes
      SET parents_json = ${next.parents_json}, edited_from_id = ${next.edited_from_id},
          consolidated_by_id = ${next.consolidated_by_id},
          consolidated_from_json = ${next.consolidated_from_json}
      WHERE thread_id = ${input.threadId} AND id = ${row.id}
    `;
    updatedRows.push(next);
  }
  return {
    deletedIds,
    updatedNodes: yield* hydrateNodeRows(sql, input.threadId, updatedRows),
    latestSeq,
  } satisfies DeleteTreeChatNodesResult;
}, storeTransaction("delete Tree Chat cards"));

export const deleteTreeChatUserNode = Effect.fn("TreeChatStore.deleteUserNode")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly threadId: ThreadId; readonly nodeId: TreeNodeId },
) {
  const row = yield* requireNodeRow(sql, input.threadId, input.nodeId);
  if (row.role !== "user") {
    return yield* treeChatInvalid(`Tree Chat card ${input.nodeId} is not a user card.`);
  }
  yield* requireUnconsolidated(row, "deleting");
  return yield* deleteTreeChatNodes(sql, { threadId: input.threadId, nodeIds: [input.nodeId] });
}, storeTransaction("delete Tree Chat user card"));

export const setTreeChatReaction = Effect.fn("TreeChatStore.setReaction")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly actor: TreeNodeRole;
    readonly emoji: TreeChatReactionEmoji;
    readonly active: boolean;
    readonly createdAt: string;
  },
) {
  const row = yield* requireNodeRow(sql, input.threadId, input.nodeId);
  const existing = yield* sql`
    SELECT 1 FROM fork_tree_chat_reactions
    WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}
      AND actor = ${input.actor} AND emoji = ${input.emoji}
  `;
  const changed = existing.length > 0 !== input.active;
  if (changed && input.active) {
    yield* sql`
      INSERT INTO fork_tree_chat_reactions (thread_id, node_id, actor, emoji, created_at)
      VALUES (${input.threadId}, ${input.nodeId}, ${input.actor}, ${input.emoji}, ${input.createdAt})
    `;
  } else if (changed) {
    yield* sql`
      DELETE FROM fork_tree_chat_reactions
      WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}
        AND actor = ${input.actor} AND emoji = ${input.emoji}
    `;
  }
  return yield* readNodeWrite(sql, input.threadId, row, changed);
}, storeTransaction("update Tree Chat reaction"));

export const setTreeChatDoneOverride = Effect.fn("TreeChatStore.setDoneOverride")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly doneOverride: TreeChatDoneOverride | null;
  },
) {
  const row = yield* requireNodeRow(sql, input.threadId, input.nodeId);
  yield* sql`
    UPDATE fork_tree_chat_nodes SET done_override = ${input.doneOverride}
    WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
  `;
  return yield* readNodeWrite(
    sql,
    input.threadId,
    { ...row, done_override: input.doneOverride },
    row.done_override !== input.doneOverride,
  );
}, storeTransaction("update Tree Chat done override"));

export const consolidateTreeChatSubtree = Effect.fn("TreeChatStore.consolidateSubtree")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: TreeNodeId;
    readonly threadId: ThreadId;
    readonly rootNodeId: TreeNodeId;
    readonly text: string;
    readonly sourceRunId: RunId | null;
    readonly createdAt: string;
    readonly clientRequestId: string | null;
  },
) {
  const text = input.text.trim();
  if (text.length === 0) {
    return yield* treeChatInvalid("Consolidated summary text cannot be empty.");
  }
  const existing = yield* findTreeChatNodeByClientRequestId(
    sql,
    input.threadId,
    input.clientRequestId,
  );
  if (existing !== null) {
    return { ...existing, hiddenIds: existing.node.consolidatedFromIds ?? [] };
  }
  const nodes = (yield* selectThreadRows(sql, input.threadId)).map((row) => rowToNode(row, []));
  const target = nodes.find((node) => node.id === input.rootNodeId);
  if (target?.consolidatedById !== undefined) {
    return yield* treeChatInvalid(
      `Tree Chat card ${input.rootNodeId} is already inside a consolidated subtree.`,
    );
  }
  const visible = projectVisibleTreeChatNodes(nodes);
  const visibleRoot = visible.nodes.find((node) => node.id === input.rootNodeId);
  if (visibleRoot === undefined) return yield* nodeNotFound(input.threadId, input.rootNodeId);
  const hiddenIds = collectExclusiveSubtreeIds(visible.nodes, input.rootNodeId);
  if (hiddenIds.length < 2) {
    return yield* treeChatInvalid(
      `Card ${input.rootNodeId} has no visible exclusive descendants to consolidate.`,
    );
  }
  const inserted = yield* insertNodeRow(sql, {
    id: input.id,
    thread_id: input.threadId,
    parents_json: encodeNodeIdsJson(visibleRoot.parents),
    role: "assistant",
    text,
    quote: null,
    source_run_id: input.sourceRunId,
    edited_from_id: null,
    created_at: input.createdAt,
    client_request_id: input.clientRequestId,
    consolidated_from_json: encodeNodeIdsJson(hiddenIds),
    voice_attachment_json: null,
  });
  yield* sql`
    UPDATE fork_tree_chat_nodes SET consolidated_by_id = ${input.id}
    WHERE thread_id = ${input.threadId}
      AND id IN ${sql.in(hiddenIds)}
      AND consolidated_by_id IS NULL
  `;
  return { ...inserted, hiddenIds };
}, storeTransaction("consolidate Tree Chat subtree"));

export const expandConsolidatedTreeChatNode = Effect.fn("TreeChatStore.expandConsolidated")(
  function* (
    sql: SqlClient.SqlClient,
    input: { readonly threadId: ThreadId; readonly nodeId: TreeNodeId },
  ) {
    const rows = yield* selectThreadRows(sql, input.threadId);
    const target = rows.find((r) => r.id === input.nodeId);
    if (!target) return yield* nodeNotFound(input.threadId, input.nodeId);
    if (target.consolidated_by_id !== null) {
      return yield* treeChatInvalid(
        `Expand the outer consolidated card ${target.consolidated_by_id} before expanding ${input.nodeId}.`,
      );
    }
    const rootId = parseNodeIdsJson(target.consolidated_from_json)[0];
    if (!rootId) {
      return yield* treeChatInvalid(
        `Tree Chat card ${input.nodeId} is not a consolidated subtree.`,
      );
    }
    const plan = planTreeChatDeletion({
      threadId: input.threadId,
      targetIds: [input.nodeId],
      cascade: false,
      nodes: rowsToGraphNodes(rows),
    });
    if (!plan.ok) return yield* new TreeChatError(plan.error);

    const rowById = new Map(rows.map((row) => [row.id, row] as const));
    const survivingRootId = rootId !== input.nodeId && rowById.has(rootId) ? rootId : null;
    const latestSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
    const restoredIds = rows
      .filter((r) => r.consolidated_by_id === input.nodeId)
      .map((r) => TreeNodeId.make(r.id));
    yield* sql`UPDATE fork_tree_chat_nodes SET consolidated_by_id = NULL WHERE thread_id = ${input.threadId} AND consolidated_by_id = ${input.nodeId}`;
    for (const rewired of plan.value.rewiredNodes) {
      const row = rowById.get(rewired.id);
      if (row === undefined) continue;
      const nextEditedFrom =
        row.edited_from_id === input.nodeId
          ? survivingRootId !== null && survivingRootId !== row.id
            ? survivingRootId
            : null
          : rewired.editedFromId;
      yield* sql`UPDATE fork_tree_chat_nodes SET parents_json = ${encodeNodeIdsJson(rewired.parents)}, edited_from_id = ${nextEditedFrom} WHERE thread_id = ${input.threadId} AND id = ${rewired.id}`;
    }
    yield* sql`DELETE FROM fork_tree_chat_reactions WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}`;
    yield* sql`DELETE FROM fork_tree_chat_nodes WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}`;
    return { expandedNodeId: input.nodeId, restoredIds, latestSeq };
  },
  storeTransaction("expand consolidated Tree Chat subtree"),
);
