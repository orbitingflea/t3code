import { isDelegatedTaskMessageId } from "@t3tools/contracts/fork/sessionViews";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isProviderCommand } from "../../orchestration-v2/runOutput.ts";

const DEFAULT_ROOT_CONTEXT_MAX_CHARS = 24_000;
const MAX_ANCESTOR_HOPS = 16;
const TIMELINE_PAGE_LIMIT = 100;
const MAX_TIMELINE_PAGES = 500;
const PRIVATE_ASSISTANT_SURFACE_TAGS = new Set([
  "discord",
  "zulip",
  "private-output",
  "external-chat",
]);
const PRIVATE_ASSISTANT_TEXT_MARKER = "your raw output stays private;";
const ROOT_CONVERSATION_HEADER_PREFIX = "[T3 Code: Root human conversation (";
const ROOT_CONVERSATION_FOOTER = "[End of root human conversation]";

function extractEmbeddedRootContextBlock(text: string): string | null {
  const start = text.indexOf(ROOT_CONVERSATION_HEADER_PREFIX);
  if (start < 0) return null;
  const end = text.lastIndexOf(ROOT_CONVERSATION_FOOTER);
  if (end < start) return null;
  return text.slice(start, end + ROOT_CONVERSATION_FOOTER.length).trim();
}

interface RootConversationEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
}

type RootContextProjectionReader = Pick<
  ProjectionStore.ProjectionStoreV2Shape,
  "getThreadRecords" | "getTimelinePage"
>;

/** Every message the thread shows, oldest first, with inherited history. */
export const readConversationItems = Effect.fn("SessionViews.readConversationItems")(function* (
  projectionStore: Pick<ProjectionStore.ProjectionStoreV2Shape, "getTimelinePage">,
  threadId: ThreadId,
) {
  const items: Array<OrchestrationV2TurnItem> = [];
  let afterPosition = -1;
  for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
    const page = yield* projectionStore.getTimelinePage(threadId, {
      view: "session_messages",
      afterPosition,
      limit: TIMELINE_PAGE_LIMIT,
    });
    for (const row of page.items) items.push(row.item);
    const lastPosition = page.items.at(-1)?.position;
    if (!page.hasMore || lastPosition === undefined || lastPosition <= afterPosition) break;
    afterPosition = lastPosition;
  }
  return items;
});

/** `items` must be the whole conversation: any message in it can mark the thread as private. */
export function hasPrivateRawAssistantOutput(
  rootThread: Pick<OrchestrationV2AppThread, "tags">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  if (
    (rootThread.tags ?? []).some((tag) =>
      PRIVATE_ASSISTANT_SURFACE_TAGS.has(tag.trim().toLowerCase()),
    )
  ) {
    return true;
  }
  return items.some(
    (item) =>
      item.type === "user_message" &&
      item.text.toLowerCase().includes(PRIVATE_ASSISTANT_TEXT_MARKER),
  );
}

function clipTextHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const marker = "\n... [truncated] ...\n";
  if (maxChars <= marker.length + 2) return text.slice(0, maxChars);
  const available = maxChars - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

function renderEntry(entry: RootConversationEntry): string {
  return `<${entry.role}>\n${entry.text}\n</${entry.role}>`;
}

export function formatRootConversationBlock(
  rootThreadId: ThreadId,
  entries: ReadonlyArray<RootConversationEntry>,
  maxChars = DEFAULT_ROOT_CONTEXT_MAX_CHARS,
): string | null {
  if (entries.length === 0 || !entries.some((entry) => entry.role === "user")) return null;
  const header = `[T3 Code: Root human conversation (thread ${JSON.stringify(rootThreadId)}), for reference only. Use it to check user boundaries and preferences while following the current task above.]`;
  const wrapperChars = header.length + ROOT_CONVERSATION_FOOTER.length + 4;
  const bodyBudget = Math.max(0, maxChars - wrapperChars);
  if (bodyBudget === 0) return null;

  const formatted = entries.map(renderEntry);
  const fullBody = formatted.join("\n\n");
  if (fullBody.length <= bodyBudget) {
    return `${header}\n\n${fullBody}\n\n${ROOT_CONVERSATION_FOOTER}`;
  }

  const first = entries[0]!;
  const firstTagOverhead = `<${first.role}>\n\n</${first.role}>`.length;
  if (entries.length === 1) {
    if (bodyBudget < firstTagOverhead) return null;
    const clipped = clipTextHeadTail(first.text, bodyBudget - firstTagOverhead);
    return `${header}\n\n${renderEntry({ role: first.role, text: clipped })}\n\n${ROOT_CONVERSATION_FOOTER}`;
  }

  const firstBlock = formatted[0]!;
  const keptTail: Array<string> = [];
  const omittedLine = (count: number) =>
    `(... ${count} earlier message(s) omitted to fit ${maxChars}-char cap ...)`;

  for (let index = formatted.length - 1; index >= 1; index -= 1) {
    const candidateTail = [formatted[index]!, ...keptTail];
    const omittedCount = index - 1;
    const middle = omittedCount > 0 ? [omittedLine(omittedCount)] : [];
    const candidateBody = [firstBlock, ...middle, ...candidateTail].join("\n\n");
    if (candidateBody.length <= bodyBudget) {
      keptTail.unshift(formatted[index]!);
      continue;
    }
    break;
  }

  if (keptTail.length > 0) {
    const omittedCount = entries.length - 1 - keptTail.length;
    const middle = omittedCount > 0 ? [omittedLine(omittedCount)] : [];
    const body = [firstBlock, ...middle, ...keptTail].join("\n\n");
    return `${header}\n\n${body}\n\n${ROOT_CONVERSATION_FOOTER}`;
  }

  const last = entries.at(-1)!;
  const lastTagOverhead = `<${last.role}>\n\n</${last.role}>`.length;
  const omittedCount = Math.max(0, entries.length - 2);
  const middle = omittedCount > 0 ? omittedLine(omittedCount) : null;
  const separatorOverhead = middle === null ? 2 : middle.length + 4;
  const textBudget = bodyBudget - separatorOverhead - firstTagOverhead - lastTagOverhead;
  if (textBudget < 0) {
    const fallbackEntry = entries.find((entry) => entry.role === "user")!;
    const fallbackTagOverhead = `<${fallbackEntry.role}>\n\n</${fallbackEntry.role}>`.length;
    if (bodyBudget < fallbackTagOverhead) return null;
    const clipped = clipTextHeadTail(fallbackEntry.text, bodyBudget - fallbackTagOverhead);
    return `${header}\n\n${renderEntry({ role: fallbackEntry.role, text: clipped })}\n\n${ROOT_CONVERSATION_FOOTER}`;
  }
  const firstTextBudget = Math.ceil(textBudget / 2);
  const lastTextBudget = Math.floor(textBudget / 2);
  const clippedFirst = renderEntry({
    role: first.role,
    text: clipTextHeadTail(first.text, firstTextBudget),
  });
  const clippedLast = renderEntry({
    role: last.role,
    text: clipTextHeadTail(last.text, lastTextBudget),
  });
  const body =
    middle === null
      ? `${clippedFirst}\n\n${clippedLast}`
      : `${clippedFirst}\n\n${middle}\n\n${clippedLast}`;
  return `${header}\n\n${body}\n\n${ROOT_CONVERSATION_FOOTER}`;
}

const resolveRootHumanThread = Effect.fn("SessionViews.resolveRootHumanThread")(function* (
  projectionStore: RootContextProjectionReader,
  startThread: OrchestrationV2AppThread,
) {
  const visited = new Set<ThreadId>([startThread.id]);
  let current = startThread;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (
      current.lineage.relationshipToParent !== "subagent" ||
      current.lineage.parentThreadId === null
    ) {
      return current.deletedAt === null ? current : null;
    }
    const parentId = current.lineage.parentThreadId;
    if (visited.has(parentId)) return null;
    visited.add(parentId);
    const parent = yield* projectionStore.getThreadRecords(parentId, []).pipe(
      Effect.map((records) => records.thread),
      Effect.orElseSucceed(() => null),
    );
    if (parent === null || parent.deletedAt !== null) return null;
    current = parent;
  }
  return current.lineage.relationshipToParent === "subagent" || current.deletedAt !== null
    ? null
    : current;
});

export const buildDelegatedRootContextBlock = Effect.fn(
  "SessionViews.buildDelegatedRootContextBlock",
)(function* (
  projectionStore: RootContextProjectionReader,
  startThread: OrchestrationV2AppThread,
  maxChars = DEFAULT_ROOT_CONTEXT_MAX_CHARS,
) {
  const rootThread = yield* resolveRootHumanThread(projectionStore, startThread);
  if (rootThread === null) return null;

  const rawItems = yield* readConversationItems(projectionStore, rootThread.id).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (rawItems === null) return null;

  if (rootThread.delegatedFrom != null) {
    for (const item of rawItems) {
      if (item.type !== "user_message") continue;
      const embedded = extractEmbeddedRootContextBlock(item.text);
      if (embedded !== null) {
        if (embedded.length <= maxChars) return embedded;
        const truncatedSuffix = `\n… [truncated]\n\n${ROOT_CONVERSATION_FOOTER}`;
        if (maxChars < truncatedSuffix.length) return null;
        return `${embedded.slice(0, maxChars - truncatedSuffix.length).trimEnd()}${truncatedSuffix}`;
      }
    }
  }

  const privateRawAssistant = hasPrivateRawAssistantOutput(rootThread, rawItems);
  const entries: Array<RootConversationEntry> = [];
  for (const item of rawItems) {
    if (item.type === "user_message") {
      if (item.scheduledTaskId !== undefined) continue;
      const trimmed = item.text.trim();
      if (trimmed.length > 0) entries.push({ role: "user", text: trimmed });
      continue;
    }
    if (privateRawAssistant) continue;
    if (item.type === "assistant_message") {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) entries.push({ role: "assistant", text: trimmed });
    } else if (item.type === "proposed_plan") {
      const trimmed = item.markdown.trim();
      if (trimmed.length > 0) entries.push({ role: "assistant", text: trimmed });
    }
  }

  return formatRootConversationBlock(rootThread.id, entries, maxChars);
});

export const withDelegatedRootContextForProvider = Effect.fn(
  "SessionViews.withDelegatedRootContextForProvider",
)(function* (input: {
  readonly projectionStore: RootContextProjectionReader;
  readonly thread: OrchestrationV2AppThread;
  readonly message: OrchestrationV2ConversationMessage;
  readonly text: string;
  readonly skipAnnotation?: boolean;
}) {
  if (input.skipAnnotation === true) return input.text;
  if (input.thread.lineage.relationshipToParent !== "subagent") return input.text;
  if (!isDelegatedTaskMessageId(input.message.id)) return input.text;
  if (input.message.includeRootContext === false) return input.text;
  if (isProviderCommand(input.message)) return input.text;
  const block = yield* buildDelegatedRootContextBlock(input.projectionStore, input.thread);
  if (block === null) return input.text;
  return input.text.length === 0 ? block : `${input.text}\n\n${block}`;
});

export const withRemoteDelegatedRootContext = Effect.fn(
  "SessionViews.withRemoteDelegatedRootContext",
)(function* (input: {
  readonly projectionStore: RootContextProjectionReader;
  readonly parentThread: OrchestrationV2AppThread;
  readonly includeRootContext?: boolean | undefined;
  readonly task: string;
}) {
  if (input.includeRootContext === false) return input.task;
  const block = yield* buildDelegatedRootContextBlock(input.projectionStore, input.parentThread);
  if (block === null) return input.task;
  return `${input.task}\n\n${block}`;
});
