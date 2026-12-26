import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TreeChatError,
  type TreeChatNode,
  type TreeChatReaction,
  TreeChatReactionEmoji,
  TreeChatVoiceAttachment,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { VoiceMessageTranscripts } from "@t3tools/contracts/fork/voiceTranscription";
import { treeChatVoiceMessageId } from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const isTreeChatError = Schema.is(TreeChatError);
const isReactionEmoji = Schema.is(TreeChatReactionEmoji);
const nodeIdsJsonSchema = Schema.fromJsonString(Schema.Array(TreeNodeId));
export const encodeNodeIdsJson = Schema.encodeSync(nodeIdsJsonSchema);
const decodeNodeIdsJsonOption = Schema.decodeUnknownOption(nodeIdsJsonSchema);
const voiceAttachmentJsonSchema = Schema.fromJsonString(TreeChatVoiceAttachment);
export const encodeVoiceAttachmentJson = Schema.encodeSync(voiceAttachmentJsonSchema);
const decodeVoiceAttachmentJsonOption = Schema.decodeUnknownOption(voiceAttachmentJsonSchema);
const decodeVoiceTranscriptsJsonOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(VoiceMessageTranscripts),
);

export interface TreeChatNodeRow {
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

/** The card as a write left it. `changed` is false when the write had nothing to do. */
export interface TreeChatNodeWrite {
  readonly node: TreeChatNode;
  readonly latestSeq: number;
  readonly changed: boolean;
}

export const treeChatNotFound = (message: string) =>
  new TreeChatError({ code: "not_found", message });

export const treeChatInvalid = (message: string) =>
  new TreeChatError({ code: "invalid_request", message });

export const nodeNotFound = (threadId: ThreadId, nodeId: TreeNodeId) =>
  treeChatNotFound(`Tree Chat card ${nodeId} was not found in thread ${threadId}.`);

export const mapStoreError =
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

export const parseNodeIdsJson = (raw: string | null): ReadonlyArray<TreeNodeId> =>
  Option.getOrElse(decodeNodeIdsJsonOption(raw), () => []);

export const nullableNodeId = (raw: string | null) => (raw === null ? null : TreeNodeId.make(raw));

export const normalizeQuote = (quote: string | null) => quote?.trim() || null;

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

export function rowToNode(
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

export function makeTreeChatStoreHelpers(sql: SqlClient.SqlClient) {
  const listReactionsForNodeIds = Effect.fn("TreeChatStore.listReactionsForNodeIds")(function* (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<TreeNodeId>,
  ) {
    if (nodeIds.length === 0) return new Map<TreeNodeId, Array<TreeChatReaction>>();
    const rows = yield* sql<TreeChatReactionRow>`
      SELECT node_id, actor, emoji, created_at
      FROM fork_tree_chat_reactions
      WHERE thread_id = ${threadId} AND node_id IN ${sql.in([...new Set(nodeIds)])}
      ORDER BY created_at ASC, emoji ASC, actor ASC
    `;
    return mapReactionRows(rows);
  });

  const listVoiceTranscriptsForRows = Effect.fn("TreeChatStore.listVoiceTranscriptsForRows")(
    function* (threadId: ThreadId, rows: ReadonlyArray<TreeChatNodeRow>) {
      const voiceMessageIds = rows.flatMap((row) =>
        row.voice_attachment_json === null ? [] : [treeChatVoiceMessageId(TreeNodeId.make(row.id))],
      );
      if (voiceMessageIds.length === 0) return new Map<MessageId, VoiceMessageTranscripts>();
      const transcriptRows = yield* sql<{
        readonly message_id: string;
        readonly voice_transcripts_json: string | null;
      }>`
        SELECT message_id, json_extract(payload_json, '$.voiceTranscripts') AS voice_transcripts_json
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
        if (decoded !== undefined) byMessageId.set(MessageId.make(row.message_id), decoded);
      }
      return byMessageId;
    },
  );

  const hydrateNodeRows = Effect.fn("TreeChatStore.hydrateNodeRows")(function* (
    threadId: ThreadId,
    rows: ReadonlyArray<TreeChatNodeRow>,
  ) {
    if (rows.length === 0) return [] as ReadonlyArray<TreeChatNode>;
    const nodeIds = rows.map((row) => TreeNodeId.make(row.id));
    const [reactionsByNodeId, voiceTranscriptsByMessageId] = yield* Effect.all([
      listReactionsForNodeIds(threadId, nodeIds),
      listVoiceTranscriptsForRows(threadId, rows),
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

  const selectNodeRow = Effect.fn("TreeChatStore.selectNodeRow")(function* (
    threadId: ThreadId,
    nodeId: TreeNodeId,
  ) {
    const rows = yield* sql<TreeChatNodeRow>`
      SELECT * FROM fork_tree_chat_nodes WHERE thread_id = ${threadId} AND id = ${nodeId}
    `;
    return rows[0] ?? null;
  });

  const requireNodeRow = Effect.fn("TreeChatStore.requireNodeRow")(function* (
    threadId: ThreadId,
    nodeId: TreeNodeId,
  ) {
    return (yield* selectNodeRow(threadId, nodeId)) ?? (yield* nodeNotFound(threadId, nodeId));
  });

  const selectThreadRows = (threadId: ThreadId) => sql<TreeChatNodeRow>`
    SELECT * FROM fork_tree_chat_nodes WHERE thread_id = ${threadId} ORDER BY seq ASC
  `;

  const getLatestSeq = Effect.fn("TreeChatStore.getLatestSeq")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly latest_seq: number }>`
      SELECT MAX(val) AS latest_seq
      FROM (
        SELECT COALESCE(MAX(COALESCE(updated_seq, seq)), 0) AS val
        FROM fork_tree_chat_nodes
        WHERE thread_id = ${threadId}
        UNION ALL
        SELECT latest_seq AS val
        FROM fork_tree_chat_sequences
        WHERE thread_id = ${threadId}
      )
    `;
    return rows[0]?.latest_seq ?? 0;
  }, mapStoreError("load Tree Chat sequence"));

  const advanceLatestSeq = Effect.fn("TreeChatStore.advanceLatestSeq")(function* (
    threadId: ThreadId,
  ) {
    const nextSeq = (yield* getLatestSeq(threadId)) + 1;
    yield* sql`
      INSERT INTO fork_tree_chat_sequences (thread_id, latest_seq)
      VALUES (${threadId}, ${nextSeq})
      ON CONFLICT(thread_id) DO UPDATE
      SET latest_seq = MAX(fork_tree_chat_sequences.latest_seq, excluded.latest_seq)
    `;
    return nextSeq;
  });

  const readNodeWrite = Effect.fn("TreeChatStore.readNodeWrite")(function* (
    threadId: ThreadId,
    row: TreeChatNodeRow,
    changed: boolean,
  ) {
    const latestSeq = yield* getLatestSeq(threadId);
    const [node] = yield* hydrateNodeRows(threadId, [row]);
    return { node: node!, latestSeq, changed } satisfies TreeChatNodeWrite;
  });

  const listNodes = Effect.fn("TreeChatStore.listNodes")(function* (
    threadId: ThreadId,
    options?: { readonly afterSeq?: number | undefined },
  ) {
    const afterSeq = options?.afterSeq ?? 0;
    const rows = yield* sql<TreeChatNodeRow>`
      SELECT * FROM fork_tree_chat_nodes
      WHERE thread_id = ${threadId} AND COALESCE(updated_seq, seq) > ${afterSeq}
      ORDER BY seq ASC
    `;
    return yield* hydrateNodeRows(threadId, rows);
  }, mapStoreError("load Tree Chat nodes"));

  const getNodesByIds = Effect.fn("TreeChatStore.getNodesByIds")(function* (
    threadId: ThreadId,
    ids: ReadonlyArray<TreeNodeId>,
  ) {
    if (ids.length === 0) return [];
    const rows = yield* sql<TreeChatNodeRow>`
      SELECT * FROM fork_tree_chat_nodes
      WHERE thread_id = ${threadId} AND id IN ${sql.in([...new Set(ids)])}
      ORDER BY seq ASC
    `;
    return yield* hydrateNodeRows(threadId, rows);
  }, mapStoreError("load Tree Chat cards"));

  const readCurrentNodeWrite = Effect.fn("TreeChatStore.readCurrentNodeWrite")(function* (
    threadId: ThreadId,
    nodeId: TreeNodeId,
  ) {
    const row = yield* selectNodeRow(threadId, nodeId);
    return row === null ? null : yield* readNodeWrite(threadId, row, true);
  }, mapStoreError("load Tree Chat card"));

  const findNodeByClientRequestId = Effect.fn("TreeChatStore.findNodeByClientRequestId")(function* (
    threadId: ThreadId,
    clientRequestId: string | null,
  ) {
    if (clientRequestId === null) return null;
    const rows = yield* sql<TreeChatNodeRow>`
        SELECT * FROM fork_tree_chat_nodes
        WHERE thread_id = ${threadId} AND client_request_id = ${clientRequestId}
      `;
    const row = rows[0];
    return row === undefined ? null : yield* readNodeWrite(threadId, row, false);
  }, mapStoreError("look up Tree Chat card by clientRequestId"));

  const insertNodeRow = Effect.fn("TreeChatStore.insertNodeRow")(function* (
    row: Omit<TreeChatNodeRow, "seq" | "updated_seq" | "done_override" | "consolidated_by_id"> & {
      readonly client_request_id: string | null;
    },
  ) {
    const latestSeq = yield* advanceLatestSeq(ThreadId.make(row.thread_id));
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

  const touchNodeSeq = Effect.fn("TreeChatStore.touchNodeSeq")(
    function* (threadId: ThreadId, nodeId: TreeNodeId) {
      const row = yield* selectNodeRow(threadId, nodeId);
      if (row === null || row.voice_attachment_json === null) return null;
      const latestSeq = yield* advanceLatestSeq(threadId);
      yield* sql`
      UPDATE fork_tree_chat_nodes SET updated_seq = ${latestSeq}
      WHERE thread_id = ${threadId} AND id = ${nodeId}
    `;
      return yield* readNodeWrite(threadId, { ...row, updated_seq: latestSeq }, true);
    },
    (effect) => sql.withTransaction(effect).pipe(mapStoreError("advance Tree Chat card sequence")),
  );

  const restoreUserNodeText = Effect.fn("TreeChatStore.restoreUserNodeText")(
    function* (
      threadId: ThreadId,
      nodeId: TreeNodeId,
      expectedText: string,
      previousText: string,
      previousUpdatedSeq: number | null,
    ) {
      yield* sql`
      UPDATE fork_tree_chat_nodes
      SET text = ${previousText}, updated_seq = ${previousUpdatedSeq}
      WHERE thread_id = ${threadId} AND id = ${nodeId} AND role = 'user' AND text = ${expectedText}
    `;
    },
    (effect) => sql.withTransaction(effect).pipe(mapStoreError("restore Tree Chat user card text")),
  );

  return {
    hydrateNodeRows,
    selectNodeRow,
    requireNodeRow,
    selectThreadRows,
    getLatestSeq,
    advanceLatestSeq,
    readNodeWrite,
    listNodes,
    getNodesByIds,
    readCurrentNodeWrite,
    findNodeByClientRequestId,
    insertNodeRow,
    touchNodeSeq,
    restoreUserNodeText,
  };
}
