import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TreeChatDoneOverride,
  TreeChatError,
  type TreeChatNode,
  type TreeChatNodeVoice,
  type TreeChatReaction,
  TreeChatReactionEmoji,
  TreeChatVoiceAttachment,
  TreeNodeId,
  type TreeNodeRole,
} from "@t3tools/contracts/fork/treeChat";
import {
  type VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { treeChatVoiceMessageId } from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  if (!columnNames.has("done_override")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN done_override TEXT`;
  }
  if (!columnNames.has("updated_seq")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN updated_seq INTEGER`;
  }
  if (!columnNames.has("consolidated_from_json")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN consolidated_from_json TEXT`;
  }
  if (!columnNames.has("consolidated_by_id")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN consolidated_by_id TEXT`;
  }
  if (!columnNames.has("voice_attachment_json")) {
    yield* sql`ALTER TABLE fork_tree_chat_nodes ADD COLUMN voice_attachment_json TEXT`;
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

function parseConsolidatedFromJson(raw: string | null | undefined): ReadonlyArray<TreeNodeId> {
  if (raw === null || raw === undefined || raw.trim().length === 0) return [];
  return parseParentsJson(raw);
}

function parseVoiceAttachmentJson(
  raw: string | null | undefined,
): TreeChatVoiceAttachment | undefined {
  if (raw === null || raw === undefined || raw.trim().length === 0) return undefined;
  return Option.getOrUndefined(decodeVoiceAttachmentJsonOption(raw));
}

function buildTreeChatNodeVoice(
  attachment: TreeChatVoiceAttachment,
  entry: VoiceMessageTranscriptEntry | undefined,
  createdAt: string,
): TreeChatNodeVoice {
  return {
    attachmentId: attachment.attachmentId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    ...(entry ?? { status: "pending" as const, updatedAt: createdAt }),
  };
}

function rowToNode(
  row: TreeChatNodeRow,
  reactions: ReadonlyArray<TreeChatReaction>,
  voiceTranscripts?: VoiceMessageTranscripts | undefined,
): TreeChatNode {
  const updatedSeq = row.updated_seq !== null && row.updated_seq > row.seq ? row.updated_seq : null;
  const consolidatedFromIds = parseConsolidatedFromJson(row.consolidated_from_json);
  const consolidatedById =
    row.consolidated_by_id !== null && row.consolidated_by_id.trim().length > 0
      ? TreeNodeId.make(row.consolidated_by_id)
      : null;
  const voiceAttachment = parseVoiceAttachmentJson(row.voice_attachment_json);
  const voice =
    voiceAttachment === undefined
      ? undefined
      : buildTreeChatNodeVoice(
          voiceAttachment,
          voiceTranscripts?.[voiceAttachment.attachmentId],
          row.created_at,
        );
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
    ...(updatedSeq !== null ? { updatedSeq } : {}),
    reactions,
    doneOverride: parseDoneOverride(row.done_override),
    ...(consolidatedFromIds.length > 0 ? { consolidatedFromIds } : {}),
    ...(consolidatedById !== null ? { consolidatedById } : {}),
    ...(voice !== undefined ? { voice } : {}),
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
  readonly voice?: TreeChatVoiceAttachment | undefined;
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
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
      AND (seq > ${afterSeq} OR COALESCE(updated_seq, seq) > ${afterSeq})
    ORDER BY seq ASC
  `;
  return yield* hydrateNodeRows(sql, threadId, rows);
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
    SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
    FROM fork_tree_chat_nodes
    WHERE thread_id = ${threadId}
      AND id IN ${sql.in(uniqueIds)}
    ORDER BY seq ASC
  `;
  return yield* hydrateNodeRows(sql, threadId, rows);
});

const selectNodeByClientRequestId = Effect.fn("TreeChatStore.selectNodeByClientRequestId")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, clientRequestId: string) {
    const existingRows = yield* sql<TreeChatNodeRow>`
      SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
      FROM fork_tree_chat_nodes
      WHERE thread_id = ${threadId}
        AND client_request_id = ${clientRequestId}
      LIMIT 1
    `;
    const existing = existingRows[0];
    if (existing === undefined) return null;
    const [latestSeq, [node]] = yield* Effect.all([
      getTreeChatLatestSeq(sql, threadId),
      hydrateNodeRows(sql, threadId, [existing]),
    ]);
    return {
      node: node!,
      latestSeq,
    };
  },
);

export const findTreeChatNodeByClientRequestId = Effect.fn(
  "TreeChatStore.findNodeByClientRequestId",
)(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  clientRequestId: string,
): Effect.fn.Return<
  { readonly node: TreeChatNode; readonly latestSeq: number } | null,
  TreeChatError
> {
  return yield* mapStoreError(
    "look up Tree Chat card by clientRequestId",
    selectNodeByClientRequestId(sql, threadId, clientRequestId),
  );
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
          const existing = yield* selectNodeByClientRequestId(
            sql,
            input.threadId,
            input.clientRequestId,
          );
          if (existing !== null) {
            return {
              ...existing,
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
        const voiceAttachmentJson =
          input.voice === undefined ? null : encodeVoiceAttachmentJson(input.voice);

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
            client_request_id,
            voice_attachment_json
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
            ${input.clientRequestId},
            ${voiceAttachmentJson}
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
          ...(input.voice === undefined
            ? {}
            : { voice: buildTreeChatNodeVoice(input.voice, undefined, input.createdAt) }),
        };
        return { node, latestSeq: nextSeq, created: true };
      }),
    ),
  );
});

export const touchTreeChatNodeSeq = Effect.fn("TreeChatStore.touchNodeSeq")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  nodeId: TreeNodeId,
): Effect.fn.Return<
  { readonly node: TreeChatNode; readonly latestSeq: number } | null,
  TreeChatError
> {
  return yield* mapStoreError(
    "advance Tree Chat card sequence",
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<TreeChatNodeRow>`
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
          FROM fork_tree_chat_nodes
          WHERE thread_id = ${threadId}
            AND id = ${nodeId}
          LIMIT 1
        `;
        const existing = rows[0];
        if (existing === undefined) return null;
        const [hydrated] = yield* hydrateNodeRows(sql, threadId, [existing]);
        if (hydrated?.voice === undefined) {
          return null;
        }
        const latestSeq = yield* advanceTreeChatLatestSeq(sql, threadId);
        yield* sql`
          UPDATE fork_tree_chat_nodes
          SET updated_seq = ${latestSeq}
          WHERE thread_id = ${threadId}
            AND id = ${nodeId}
        `;
        return {
          node: { ...hydrated, updatedSeq: latestSeq },
          latestSeq,
        };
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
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
        const [latestSeq, [node]] = yield* Effect.all([
          getTreeChatLatestSeq(sql, input.threadId),
          hydrateNodeRows(sql, input.threadId, [{ ...existing, text: trimmedText }]),
        ]);
        return {
          node: node!,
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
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
        const contentChanged = nextText !== existing.text || nextQuote !== existing.quote;
        const changed = contentChanged || !sameParentList(existingParents, nextParents);

        let nextUpdatedSeq = existing.updated_seq;
        let latestSeq: number;
        if (contentChanged) {
          // Advance latestSeq and updated_seq (leaving seq fixed for stable layout order) so
          // in-place agent rewrites (TLDR / Refresh) re-light unread dots without altering done state.
          latestSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
          nextUpdatedSeq = latestSeq;
        } else {
          latestSeq = yield* getTreeChatLatestSeq(sql, input.threadId);
        }

        if (changed) {
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET text = ${nextText},
                quote = ${nextQuote},
                parents_json = ${nextParentsJson},
                updated_seq = ${nextUpdatedSeq}
            WHERE thread_id = ${input.threadId}
              AND id = ${input.nodeId}
          `;
        }

        const [node] = yield* hydrateNodeRows(sql, input.threadId, [
          {
            ...existing,
            text: nextText,
            quote: nextQuote,
            parents_json: nextParentsJson,
            updated_seq: nextUpdatedSeq,
          },
        ]);
        return {
          node: node!,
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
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
            consolidatedById:
              row.consolidated_by_id === null ? null : TreeNodeId.make(row.consolidated_by_id),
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

        const deletedIds = plan.value.deletedIds;
        const deletedSet = new Set<TreeNodeId>(deletedIds);
        const rewiredById = new Map(plan.value.rewiredNodes.map((e) => [e.id, e] as const));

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

        const touchedRowById = new Map<TreeNodeId, TreeChatNodeRow>();
        for (const row of rows) {
          const id = TreeNodeId.make(row.id);
          if (deletedSet.has(id)) continue;
          const rewired = rewiredById.get(id);
          const nextParentsJson = rewired ? encodeParentsJson(rewired.parents) : row.parents_json;
          const nextEditedFromId = rewired ? rewired.editedFromId : row.edited_from_id;
          const nextConsolidatedById =
            row.consolidated_by_id && deletedSet.has(TreeNodeId.make(row.consolidated_by_id))
              ? null
              : row.consolidated_by_id;
          const existingFrom = parseConsolidatedFromJson(row.consolidated_from_json);
          const keptFrom = existingFrom.filter((sid) => !deletedSet.has(sid));
          const nextConsolidatedFromJson =
            existingFrom.length === keptFrom.length
              ? row.consolidated_from_json
              : keptFrom.length > 0
                ? encodeParentsJson(keptFrom)
                : null;
          if (
            nextParentsJson === row.parents_json &&
            nextEditedFromId === row.edited_from_id &&
            nextConsolidatedById === row.consolidated_by_id &&
            nextConsolidatedFromJson === row.consolidated_from_json
          ) {
            continue;
          }
          yield* sql`
            UPDATE fork_tree_chat_nodes
            SET parents_json = ${nextParentsJson}, edited_from_id = ${nextEditedFromId},
                consolidated_by_id = ${nextConsolidatedById}, consolidated_from_json = ${nextConsolidatedFromJson}
            WHERE thread_id = ${input.threadId} AND id = ${id}
          `;
          touchedRowById.set(id, {
            ...row,
            parents_json: nextParentsJson,
            edited_from_id: nextEditedFromId,
            consolidated_by_id: nextConsolidatedById,
            consolidated_from_json: nextConsolidatedFromJson,
          });
        }

        const updatedNodes = yield* hydrateNodeRows(sql, input.threadId, [
          ...touchedRowById.values(),
        ]);

        return {
          deletedIds,
          updatedNodes,
          latestSeq,
        };
      }),
    ),
  );
});

const notFoundError = (threadId: ThreadId, nodeId: TreeNodeId) =>
  new TreeChatError({
    code: "not_found",
    message: `Tree Chat card ${nodeId} was not found in thread ${threadId}.`,
  });

const invalidError = (message: string) => new TreeChatError({ code: "invalid_request", message });

const selectAllNodeRows = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql<TreeChatNodeRow>`
  SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
  FROM fork_tree_chat_nodes
  WHERE thread_id = ${threadId}
  ORDER BY seq ASC
`;

export const deleteTreeChatUserNode = Effect.fn("TreeChatStore.deleteUserNode")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly threadId: ThreadId; readonly nodeId: TreeNodeId },
): Effect.fn.Return<DeleteTreeChatNodesStoreResult, TreeChatError> {
  const rows = yield* mapStoreError(
    "inspect Tree Chat user card for deletion",
    sql<{ readonly role: string; readonly consolidated_by_id: string | null }>`
      SELECT role, consolidated_by_id FROM fork_tree_chat_nodes
      WHERE thread_id = ${input.threadId} AND id = ${input.nodeId} LIMIT 1
    `,
  );
  const existing = rows[0];
  if (existing === undefined) return yield* notFoundError(input.threadId, input.nodeId);
  if (existing.role !== "user") {
    return yield* invalidError(`Tree Chat card ${input.nodeId} is not a user card.`);
  }
  if (existing.consolidated_by_id !== null) {
    return yield* invalidError(
      `Expand consolidated card ${existing.consolidated_by_id} before deleting ${input.nodeId}.`,
    );
  }
  return yield* deleteTreeChatNodes(sql, {
    threadId: input.threadId,
    nodeIds: [input.nodeId],
    cascade: false,
  });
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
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

        const [latestSeq, [node]] = yield* Effect.all([
          getTreeChatLatestSeq(sql, input.threadId),
          hydrateNodeRows(sql, input.threadId, [existing]),
        ]);
        return {
          node: node!,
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
          SELECT id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id, created_at, seq, updated_seq, done_override, consolidated_from_json, consolidated_by_id, voice_attachment_json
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

        const [latestSeq, [node]] = yield* Effect.all([
          getTreeChatLatestSeq(sql, input.threadId),
          hydrateNodeRows(sql, input.threadId, [
            { ...existing, done_override: input.doneOverride },
          ]),
        ]);
        return {
          node: node!,
          latestSeq,
          changed,
        };
      }),
    ),
  );
});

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
  const trimmedText = input.text.trim();
  if (!trimmedText) return yield* invalidError("Consolidated summary text cannot be empty.");
  return yield* mapStoreError(
    "consolidate Tree Chat subtree",
    sql.withTransaction(
      Effect.gen(function* () {
        if (input.clientRequestId !== null) {
          const existing = yield* selectNodeByClientRequestId(
            sql,
            input.threadId,
            input.clientRequestId,
          );
          if (existing !== null) {
            return {
              ...existing,
              hiddenIds: existing.node.consolidatedFromIds ?? [],
              created: false,
            };
          }
        }
        const allNodes = (yield* selectAllNodeRows(sql, input.threadId)).map((r) =>
          rowToNode(r, []),
        );
        const rawTarget = allNodes.find((n) => n.id === input.rootNodeId);
        if (!rawTarget) return yield* notFoundError(input.threadId, input.rootNodeId);
        if ((rawTarget.consolidatedById ?? null) !== null) {
          return yield* invalidError(
            `Tree Chat card ${input.rootNodeId} is already inside a consolidated subtree.`,
          );
        }
        const visible = projectVisibleTreeChatNodes(allNodes);
        const visibleRoot = visible.nodes.find((n) => n.id === input.rootNodeId);
        if (!visibleRoot) return yield* notFoundError(input.threadId, input.rootNodeId);
        const subtreeIds = collectExclusiveSubtreeIds(visible.nodes, input.rootNodeId);
        if (subtreeIds.length < 2) {
          return yield* invalidError(
            `Card ${input.rootNodeId} has no visible exclusive descendants to consolidate.`,
          );
        }
        const nextSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
        yield* sql`
          INSERT INTO fork_tree_chat_nodes (
            id, thread_id, parents_json, role, text, quote, source_run_id, edited_from_id,
            created_at, seq, updated_seq, client_request_id, consolidated_from_json, consolidated_by_id
          ) VALUES (
            ${input.id}, ${input.threadId}, ${encodeParentsJson(visibleRoot.parents)}, ${"assistant"},
            ${trimmedText}, ${null}, ${input.sourceRunId}, ${null},
            ${input.createdAt}, ${nextSeq}, ${nextSeq}, ${input.clientRequestId}, ${encodeParentsJson(subtreeIds)}, ${null}
          )
        `;
        yield* sql`UPDATE fork_tree_chat_nodes SET consolidated_by_id = ${input.id} WHERE thread_id = ${input.threadId} AND id IN ${sql.in(subtreeIds)}`;
        return {
          node: {
            id: input.id,
            threadId: input.threadId,
            parents: visibleRoot.parents,
            role: "assistant" as const,
            text: trimmedText,
            quote: null,
            sourceRunId: input.sourceRunId,
            editedFromId: null,
            createdAt: input.createdAt,
            seq: nextSeq,
            reactions: [] as ReadonlyArray<TreeChatReaction>,
            doneOverride: null,
            consolidatedFromIds: subtreeIds,
          },
          hiddenIds: subtreeIds,
          latestSeq: nextSeq,
          created: true,
        };
      }),
    ),
  );
});

export const expandConsolidatedTreeChatNode = Effect.fn("TreeChatStore.expandConsolidated")(
  function* (
    sql: SqlClient.SqlClient,
    input: { readonly threadId: ThreadId; readonly nodeId: TreeNodeId },
  ) {
    return yield* mapStoreError(
      "expand consolidated Tree Chat subtree",
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* selectAllNodeRows(sql, input.threadId);
          const target = rows.find((r) => r.id === input.nodeId);
          if (!target) return yield* notFoundError(input.threadId, input.nodeId);
          if (target.consolidated_by_id !== null) {
            return yield* invalidError(
              `Expand the outer consolidated card ${target.consolidated_by_id} before expanding ${input.nodeId}.`,
            );
          }
          const rootId = parseConsolidatedFromJson(target.consolidated_from_json)[0];
          if (!rootId)
            return yield* invalidError(
              `Tree Chat card ${input.nodeId} is not a consolidated subtree.`,
            );
          const latestSeq = yield* advanceTreeChatLatestSeq(sql, input.threadId);
          const restoredIds = rows
            .filter((r) => r.consolidated_by_id === input.nodeId)
            .map((r) => TreeNodeId.make(r.id));
          yield* sql`UPDATE fork_tree_chat_nodes SET consolidated_by_id = NULL WHERE thread_id = ${input.threadId} AND consolidated_by_id = ${input.nodeId}`;
          for (const row of rows) {
            if (row.id === input.nodeId) continue;
            const parents = parseParentsJson(row.parents_json);
            const hasP = parents.includes(input.nodeId);
            const hasE = row.edited_from_id === input.nodeId;
            if (!hasP && !hasE) continue;
            const nextParents = [
              ...new Set(parents.map((p) => (p === input.nodeId ? rootId : p))),
            ].filter((p) => p !== row.id);
            const nextEditedFrom = hasE && rootId !== row.id ? rootId : row.edited_from_id;
            yield* sql`UPDATE fork_tree_chat_nodes SET parents_json = ${encodeParentsJson(nextParents)}, edited_from_id = ${nextEditedFrom} WHERE thread_id = ${input.threadId} AND id = ${row.id}`;
          }
          yield* sql`DELETE FROM fork_tree_chat_reactions WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}`;
          yield* sql`DELETE FROM fork_tree_chat_nodes WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}`;
          return { expandedNodeId: input.nodeId, restoredIds, latestSeq };
        }),
      ),
    );
  },
);
