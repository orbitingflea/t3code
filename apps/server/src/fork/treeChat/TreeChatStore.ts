import {
  collectExclusiveSubtreeIds,
  projectVisibleTreeChatNodes,
} from "@t3tools/contracts/fork/treeChatTopology";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type TreeChatDoneOverride,
  TreeChatError,
  type TreeChatNode,
  type TreeChatReactionEmoji,
  type TreeChatVoiceAttachment,
  TreeNodeId,
  type TreeNodeRole,
} from "@t3tools/contracts/fork/treeChat";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { planTreeChatDeletion, resolveEditedParents, sameParentList } from "./treeChatGraph.ts";
import {
  encodeNodeIdsJson,
  encodeVoiceAttachmentJson,
  makeTreeChatStoreHelpers,
  mapStoreError,
  nodeNotFound,
  normalizeQuote,
  nullableNodeId,
  parseNodeIdsJson,
  rowToNode,
  treeChatInvalid,
  treeChatNotFound,
  type TreeChatNodeRow,
} from "./TreeChatStoreSchema.ts";

export {
  ensureTreeChatSchema,
  treeChatInvalid,
  treeChatNotFound,
  type TreeChatNodeWrite,
} from "./TreeChatStoreSchema.ts";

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

export function makeTreeChatStore(sql: SqlClient.SqlClient) {
  const h = makeTreeChatStoreHelpers(sql);
  const tx =
    (action: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql.withTransaction(effect).pipe(mapStoreError(action));

  const insertNode = Effect.fn("TreeChatStore.insertNode")(function* (
    input: InsertTreeChatNodeInput,
  ) {
    const existing = yield* h.findNodeByClientRequestId(input.threadId, input.clientRequestId);
    if (existing !== null) return existing;

    const parents = [...new Set(input.parents)];
    const referenced = yield* h.getNodesByIds(input.threadId, [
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

    return yield* h.insertNodeRow({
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
  }, tx("store Tree Chat card"));

  const updateUserNode = Effect.fn("TreeChatStore.updateUserNode")(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly text: string;
  }) {
    const text = input.text.trim();
    const row = yield* h.requireNodeRow(input.threadId, input.nodeId);
    if (row.role !== "user") {
      return yield* treeChatInvalid(`Tree Chat card ${input.nodeId} is not a user card.`);
    }
    if (row.consolidated_by_id !== null) {
      return yield* treeChatInvalid(
        `Expand consolidated card ${row.consolidated_by_id} before editing ${input.nodeId}.`,
      );
    }
    if (text.length === 0 && row.voice_attachment_json === null) {
      return yield* treeChatInvalid("Tree Chat card text cannot be empty.");
    }
    const changed = row.text !== text;
    const updatedSeq = changed ? yield* h.advanceLatestSeq(input.threadId) : row.updated_seq;
    if (changed) {
      yield* sql`
        UPDATE fork_tree_chat_nodes SET text = ${text}, updated_seq = ${updatedSeq}
        WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
      `;
    }
    return {
      ...(yield* h.readNodeWrite(
        input.threadId,
        { ...row, text, updated_seq: updatedSeq },
        changed,
      )),
      previousText: row.text,
      previousUpdatedSeq: row.updated_seq,
    };
  }, tx("update Tree Chat user card"));

  const updateNode = Effect.fn("TreeChatStore.updateNode")(function* (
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
    const row = yield* h.requireNodeRow(input.threadId, input.nodeId);
    if (trimmedText === "" && row.voice_attachment_json === null) {
      return yield* treeChatInvalid("Tree Chat card text cannot be empty.");
    }
    const existingParents = parseNodeIdsJson(row.parents_json);
    let parents = existingParents;
    if (hasParentEdit) {
      const resolved = resolveEditedParents({
        threadId: input.threadId,
        nodeId: input.nodeId,
        existingParents,
        nodes: (yield* h.selectThreadRows(input.threadId)).map((other) => ({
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
    const changed =
      text !== row.text || quote !== row.quote || !sameParentList(existingParents, parents);
    const next = {
      ...row,
      text,
      quote,
      parents_json: encodeNodeIdsJson(parents),
      updated_seq: changed ? yield* h.advanceLatestSeq(input.threadId) : row.updated_seq,
    };
    if (changed) {
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET text = ${next.text}, quote = ${next.quote},
            parents_json = ${next.parents_json}, updated_seq = ${next.updated_seq}
        WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
      `;
    }
    return yield* h.readNodeWrite(input.threadId, next, changed);
  }, tx("update Tree Chat card"));

  const deleteNodesUnwrapped = Effect.fn("TreeChatStore.deleteNodesUnwrapped")(function* (
    input: DeleteTreeChatNodesInput,
  ) {
    const rows = yield* h.selectThreadRows(input.threadId);
    const plan = planTreeChatDeletion({
      threadId: input.threadId,
      targetIds: input.nodeIds,
      cascade: input.cascade ?? false,
      nodes: rows.map((row) => ({
        id: TreeNodeId.make(row.id),
        parents: parseNodeIdsJson(row.parents_json),
        editedFromId: nullableNodeId(row.edited_from_id),
        seq: row.seq,
        consolidatedById: nullableNodeId(row.consolidated_by_id),
        consolidatedFromIds: parseNodeIdsJson(row.consolidated_from_json),
      })),
    });
    if (!plan.ok) return yield* new TreeChatError(plan.error);

    const deletedIds = plan.value.deletedIds;
    const deleted = new Set<string>(deletedIds);
    const rewiredById = new Map(plan.value.rewiredNodes.map((node) => [node.id as string, node]));

    // Advance before deleting: a thread without a fork_tree_chat_sequences row still reads MAX(seq).
    const latestSeq = yield* h.advanceLatestSeq(input.threadId);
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
      const keptSources = sources.filter((id) => !deleted.has(id));
      const losesSummary = row.consolidated_by_id !== null && deleted.has(row.consolidated_by_id);
      if (rewired === undefined && !losesSummary && keptSources.length === sources.length) continue;
      const next = {
        ...row,
        parents_json: rewired === undefined ? row.parents_json : encodeNodeIdsJson(rewired.parents),
        edited_from_id: rewired === undefined ? row.edited_from_id : rewired.editedFromId,
        consolidated_by_id: losesSummary ? null : row.consolidated_by_id,
        consolidated_from_json: keptSources.length === 0 ? null : encodeNodeIdsJson(keptSources),
        updated_seq: latestSeq,
      };
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET parents_json = ${next.parents_json}, edited_from_id = ${next.edited_from_id},
            consolidated_by_id = ${next.consolidated_by_id},
            consolidated_from_json = ${next.consolidated_from_json},
            updated_seq = ${next.updated_seq}
        WHERE thread_id = ${input.threadId} AND id = ${row.id}
      `;
      updatedRows.push(next);
    }
    return {
      deletedIds,
      updatedNodes: yield* h.hydrateNodeRows(input.threadId, updatedRows),
      latestSeq,
    } satisfies DeleteTreeChatNodesResult;
  });

  const deleteNodes = Effect.fn("TreeChatStore.deleteNodes")(function* (
    input: DeleteTreeChatNodesInput,
  ) {
    return yield* deleteNodesUnwrapped(input);
  }, tx("delete Tree Chat cards"));

  const deleteUserNode = Effect.fn("TreeChatStore.deleteUserNode")(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
  }) {
    const row = yield* h.requireNodeRow(input.threadId, input.nodeId);
    if (row.role !== "user") {
      return yield* treeChatInvalid(`Tree Chat card ${input.nodeId} is not a user card.`);
    }
    if (row.consolidated_by_id !== null) {
      return yield* treeChatInvalid(
        `Expand consolidated card ${row.consolidated_by_id} before deleting ${input.nodeId}.`,
      );
    }
    return yield* deleteNodesUnwrapped({ threadId: input.threadId, nodeIds: [input.nodeId] });
  }, tx("delete Tree Chat user card"));

  const setReaction = Effect.fn("TreeChatStore.setReaction")(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly actor: TreeNodeRole;
    readonly emoji: TreeChatReactionEmoji;
    readonly active: boolean;
    readonly createdAt: string;
  }) {
    const row = yield* h.requireNodeRow(input.threadId, input.nodeId);
    const existing = yield* sql`
      SELECT 1 FROM fork_tree_chat_reactions
      WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}
        AND actor = ${input.actor} AND emoji = ${input.emoji}
    `;
    const changed = existing.length > 0 !== input.active;
    let updatedSeq = row.updated_seq;
    if (changed) {
      if (input.active) {
        yield* sql`
          INSERT INTO fork_tree_chat_reactions (thread_id, node_id, actor, emoji, created_at)
          VALUES (${input.threadId}, ${input.nodeId}, ${input.actor}, ${input.emoji}, ${input.createdAt})
        `;
      } else {
        yield* sql`
          DELETE FROM fork_tree_chat_reactions
          WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}
            AND actor = ${input.actor} AND emoji = ${input.emoji}
        `;
      }
      updatedSeq = yield* h.advanceLatestSeq(input.threadId);
      yield* sql`
        UPDATE fork_tree_chat_nodes SET updated_seq = ${updatedSeq}
        WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
      `;
    }
    return yield* h.readNodeWrite(input.threadId, { ...row, updated_seq: updatedSeq }, changed);
  }, tx("update Tree Chat reaction"));

  const setDoneOverride = Effect.fn("TreeChatStore.setDoneOverride")(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
    readonly doneOverride: TreeChatDoneOverride | null;
  }) {
    const row = yield* h.requireNodeRow(input.threadId, input.nodeId);
    const changed = row.done_override !== input.doneOverride;
    const updatedSeq = changed ? yield* h.advanceLatestSeq(input.threadId) : row.updated_seq;
    if (changed) {
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET done_override = ${input.doneOverride}, updated_seq = ${updatedSeq}
        WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
      `;
    }
    return yield* h.readNodeWrite(
      input.threadId,
      { ...row, done_override: input.doneOverride, updated_seq: updatedSeq },
      changed,
    );
  }, tx("update Tree Chat done override"));

  const consolidateSubtree = Effect.fn("TreeChatStore.consolidateSubtree")(function* (input: {
    readonly id: TreeNodeId;
    readonly threadId: ThreadId;
    readonly rootNodeId: TreeNodeId;
    readonly text: string;
    readonly sourceRunId: RunId | null;
    readonly createdAt: string;
    readonly clientRequestId: string | null;
  }) {
    const text = input.text.trim();
    if (text.length === 0) {
      return yield* treeChatInvalid("Consolidated summary text cannot be empty.");
    }
    const existing = yield* h.findNodeByClientRequestId(input.threadId, input.clientRequestId);
    if (existing !== null) {
      const existingSources = existing.node.consolidatedFromIds ?? [];
      if (existingSources.length === 0) {
        return yield* treeChatInvalid(
          `clientRequestId ${input.clientRequestId} is already used by non-consolidated card ${existing.node.id}.`,
        );
      }
      const hiddenRows = yield* sql<{ readonly id: string }>`
        SELECT id FROM fork_tree_chat_nodes
        WHERE thread_id = ${input.threadId} AND consolidated_by_id = ${existing.node.id}
        ORDER BY seq ASC
      `;
      const hiddenSet = new Set(hiddenRows.map((row) => TreeNodeId.make(row.id)));
      return { ...existing, hiddenIds: existingSources.filter((id) => hiddenSet.has(id)) };
    }
    const nodes = (yield* h.selectThreadRows(input.threadId)).map((row) => rowToNode(row, []));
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
    const inserted = yield* h.insertNodeRow({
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
      UPDATE fork_tree_chat_nodes
      SET consolidated_by_id = ${input.id}, updated_seq = ${inserted.latestSeq}
      WHERE thread_id = ${input.threadId} AND id IN ${sql.in(hiddenIds)}
    `;
    return { ...inserted, hiddenIds };
  }, tx("consolidate Tree Chat subtree"));

  const expandConsolidated = Effect.fn("TreeChatStore.expandConsolidated")(function* (input: {
    readonly threadId: ThreadId;
    readonly nodeId: TreeNodeId;
  }) {
    const rows = yield* h.selectThreadRows(input.threadId);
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
    const latestSeq = yield* h.advanceLatestSeq(input.threadId);
    const restoredIds = rows
      .filter((r) => r.consolidated_by_id === input.nodeId)
      .map((r) => TreeNodeId.make(r.id));
    yield* sql`
      UPDATE fork_tree_chat_nodes
      SET consolidated_by_id = NULL, updated_seq = ${latestSeq}
      WHERE thread_id = ${input.threadId} AND consolidated_by_id = ${input.nodeId}
    `;
    for (const row of rows) {
      if (row.id === input.nodeId) continue;
      const parents = parseNodeIdsJson(row.parents_json);
      const hasP = parents.includes(input.nodeId);
      const hasE = row.edited_from_id === input.nodeId;
      if (!hasP && !hasE) continue;
      const nextParents = [
        ...new Set(parents.map((p) => (p === input.nodeId ? rootId : p))),
      ].filter((p) => p !== row.id);
      const nextEditedFrom = hasE ? (rootId === row.id ? null : rootId) : row.edited_from_id;
      yield* sql`
        UPDATE fork_tree_chat_nodes
        SET parents_json = ${encodeNodeIdsJson(nextParents)},
            edited_from_id = ${nextEditedFrom},
            updated_seq = ${latestSeq}
        WHERE thread_id = ${input.threadId} AND id = ${row.id}
      `;
    }
    yield* sql`
      DELETE FROM fork_tree_chat_reactions
      WHERE thread_id = ${input.threadId} AND node_id = ${input.nodeId}
    `;
    yield* sql`
      DELETE FROM fork_tree_chat_nodes
      WHERE thread_id = ${input.threadId} AND id = ${input.nodeId}
    `;
    return { expandedNodeId: input.nodeId, restoredIds, latestSeq };
  }, tx("expand consolidated Tree Chat subtree"));

  return {
    listNodes: h.listNodes,
    getLatestSeq: h.getLatestSeq,
    getNodesByIds: h.getNodesByIds,
    readCurrentNodeWrite: h.readCurrentNodeWrite,
    findNodeByClientRequestId: h.findNodeByClientRequestId,
    insertNode,
    touchNodeSeq: h.touchNodeSeq,
    updateUserNode,
    restoreUserNodeText: h.restoreUserNodeText,
    updateNode,
    deleteNodes,
    deleteUserNode,
    setReaction,
    setDoneOverride,
    consolidateSubtree,
    expandConsolidated,
  };
}

export type TreeChatStore = ReturnType<typeof makeTreeChatStore>;
