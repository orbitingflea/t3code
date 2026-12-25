import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TreeChatNode, TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { projectVisibleTreeChatNodes } from "@t3tools/contracts/fork/treeChatTopology";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  completedVoiceMessageText,
  formatTreeChatNodeText,
} from "@t3tools/shared/fork/voiceTranscription";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { hasPrivateRawAssistantOutput } from "../sessionViews/delegatedRootContext.ts";
import type * as TreeChatService from "../treeChat/TreeChatService.ts";
import { trimContextText, type VoiceTranscriptionContextTurn } from "./voiceTranscriptionPrompt.ts";

const MAX_CONTEXT_TURNS = 6;
const MAX_TURN_CHARS = 500;
const MAX_TOTAL_CONTEXT_CHARS = 2_400;
/** Leaves room for messages without text of their own, such as recordings still in transcription. */
const CONTEXT_PAGE_LIMIT = 20;
const SEARCH_PAGE_LIMIT = 100;
const MAX_SEARCH_PAGES = 5;

export interface VoiceContextReaders {
  readonly projections: Pick<ProjectionStore.ProjectionStoreV2Shape, "getTimelinePage">;
  readonly trees: Pick<TreeChatService.TreeChatServiceShape, "getTree">;
}

/** `before` leaves the target out of the context, `through` ends the context with it. */
interface VoiceContextTarget<Id> {
  readonly id: Id;
  readonly edge: "before" | "through";
}

function boundedTurns(
  turns: ReadonlyArray<VoiceTranscriptionContextTurn>,
): ReadonlyArray<VoiceTranscriptionContextTurn> {
  const recent: Array<VoiceTranscriptionContextTurn> = [];
  let remainingChars = MAX_TOTAL_CONTEXT_CHARS;
  for (const turn of turns.toReversed()) {
    if (recent.length >= MAX_CONTEXT_TURNS || remainingChars <= 0) break;
    const text = trimContextText(turn.text, Math.min(MAX_TURN_CHARS, remainingChars));
    if (text.length === 0) continue;
    recent.push({ role: turn.role, text });
    remainingChars -= text.length;
  }
  return recent.reverse();
}

function timelineTurn(item: OrchestrationV2TurnItem): VoiceTranscriptionContextTurn | null {
  switch (item.type) {
    case "user_message":
      return { role: "user", text: completedVoiceMessageText(item) };
    case "assistant_message":
      return item.streaming ? null : { role: "assistant", text: item.text };
    case "proposed_plan":
      return { role: "assistant", text: item.markdown };
    default:
      return null;
  }
}

const isMessage = (item: OrchestrationV2TurnItem, messageId: MessageId) =>
  (item.type === "user_message" || item.type === "assistant_message") &&
  item.messageId === messageId;

/**
 * The end of the conversation as the thread shows it: with inherited history, without rewound runs
 * and messages that are still queued.
 */
export const readChatVoiceContext = Effect.fn("voiceTranscription.readChatVoiceContext")(function* (
  { projections }: Pick<VoiceContextReaders, "projections">,
  thread: Pick<OrchestrationV2AppThread, "id" | "tags">,
  target?: VoiceContextTarget<MessageId>,
) {
  const readPage = (beforePosition: number, limit: number) =>
    projections
      .getTimelinePage(thread.id, { view: "messages", beforePosition, limit })
      .pipe(Effect.orElseSucceed(() => ({ items: [], hasEarlier: false })));

  let end = Number.POSITIVE_INFINITY;
  if (target !== undefined) {
    let searchEnd = Number.POSITIVE_INFINITY;
    for (let pages = 0; pages < MAX_SEARCH_PAGES; pages += 1) {
      const page = yield* readPage(searchEnd, SEARCH_PAGE_LIMIT);
      const found = page.items.findLast((row) => isMessage(row.item, target.id));
      if (found !== undefined) {
        end = target.edge === "through" ? found.position + 1 : found.position;
        break;
      }
      const first = page.items[0];
      if (!page.hasEarlier || first === undefined) break;
      searchEnd = first.position;
    }
    // A queued recording is not in the timeline yet, so everything there comes before it.
    if (end === Number.POSITIVE_INFINITY && target.edge === "through") return [];
  }

  const items = (yield* readPage(end, CONTEXT_PAGE_LIMIT)).items.map((row) => row.item);
  const hideAssistant = hasPrivateRawAssistantOutput(thread, items);
  return boundedTurns(
    items.flatMap((item) => {
      const turn = timelineTurn(item);
      return turn === null || (hideAssistant && turn.role === "assistant") ? [] : [turn];
    }),
  );
});

/** The target card's ancestors as Tree Chat shows them, or nothing while Tree Chat is off. */
export const readTreeVoiceContext = Effect.fn("voiceTranscription.readTreeVoiceContext")(function* (
  { trees }: Pick<VoiceContextReaders, "trees">,
  threadId: ThreadId,
  target: VoiceContextTarget<TreeNodeId>,
) {
  const tree = yield* trees.getTree(threadId).pipe(Effect.orElseSucceed(() => ({ nodes: [] })));
  const { nodes, orderSeqById } = projectVisibleTreeChatNodes(tree.nodes);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const branch = new Map<TreeNodeId, TreeChatNode>();
  const pending = [target.id];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const node = byId.get(id);
    if (node === undefined || branch.has(id)) continue;
    branch.set(id, node);
    pending.push(...node.parents);
  }
  if (target.edge === "before") branch.delete(target.id);
  const orderOf = (node: TreeChatNode) => orderSeqById.get(node.id) ?? node.seq;
  return boundedTurns(
    [...branch.values()]
      .toSorted((left, right) => orderOf(left) - orderOf(right))
      .map((node) => ({ role: node.role, text: formatTreeChatNodeText(node, "completed-only") })),
  );
});
