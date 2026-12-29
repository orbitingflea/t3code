import type { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import type { SessionViewItemKind, SessionViewMode } from "@t3tools/contracts/fork/sessionViews";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { asRecord, classifyTurnItemKind, unwrapProxyToolCall } from "./itemProjection.ts";

const READ_PAGE_LIMIT = 100;
const READ_ITEM_MAX_CHARS = 20_000;
const MAX_ITEM_TEXT_CHUNKS = 512;
const MAX_ERROR_SCAN_PAGES = 5;
const ERROR_BUDGET_RESERVE_BYTES = READ_ITEM_MAX_CHARS + 2_048;
const TRUNCATED_SUFFIX = "\n... [truncated]";
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export type SessionViewThreadReader<E = never> = (
  input: OrchestratorMcpThreadReadInput,
) => Effect.Effect<OrchestratorMcpThreadReadResult, E>;

interface SessionViewNormalizedItem {
  readonly position: number;
  readonly itemId: string;
  readonly runId: string | null;
  readonly kind: SessionViewItemKind;
  readonly text: string;
  readonly ts: string | null;
  readonly toolName: string | null;
  readonly proxyName: string | null;
  readonly args: Record<string, unknown> | string | null;
  readonly callId: string | null;
  readonly isError: boolean | null;
  readonly status: string | null;
  readonly finalized?: boolean;
  readonly output: string | null;
  readonly fromVoice?: boolean;
}

export interface SessionViewOutput {
  readonly thread: OrchestratorMcpThreadDetail;
  readonly view: SessionViewMode;
  readonly messages: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly runId: string | null;
    readonly text: string;
  }>;
  readonly items: ReadonlyArray<SessionViewNormalizedItem>;
  readonly hasMore: boolean;
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface SessionViewReadRequest {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly view?: SessionViewMode | undefined;
  readonly all?: boolean | undefined;
  readonly afterPosition?: number | undefined;
  readonly limit?: number | undefined;
  readonly itemId?: TurnItemId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly messagesLimit?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const end =
    low > 0 && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff
      ? low - 1
      : low;
  return text.slice(0, end);
}

function boundTextBytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly cut: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, cut: false };
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, "utf8");
  if (maxBytes <= suffixBytes) {
    return { text: sliceUtf8Bytes(text, maxBytes), cut: true };
  }
  return {
    text: `${sliceUtf8Bytes(text, maxBytes - suffixBytes)}${TRUNCATED_SUFFIX}`,
    cut: true,
  };
}

function fitTextToByteBudget<T extends { readonly bytes: number }>(
  text: string,
  maxBytes: number,
  build: (candidate: string) => T,
): T {
  let low = 0;
  let high = Buffer.byteLength(text, "utf8");
  let best = build(boundTextBytes(text, 0).text);
  if (best.bytes > maxBytes) return best;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = build(boundTextBytes(text, mid).text);
    if (candidate.bytes <= maxBytes) {
      best = candidate;
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function normalizeArgsValue(value: unknown): Record<string, unknown> | string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  const record = asRecord(value);
  if (record !== undefined) return record;
  return JSON.stringify(value) ?? null;
}

function stringifyOutput(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? null;
}

function parseTraceDynamicToolArgs(text: string): Record<string, unknown> | string | null {
  const withoutError = text.split("\n[error] ", 1)[0] ?? text;
  const openParen = withoutError.indexOf("(");
  if (openParen < 0 || !withoutError.endsWith(")")) return null;
  const raw = withoutError.slice(openParen + 1, -1).trim();
  if (raw.length === 0) return null;
  try {
    return normalizeArgsValue(JSON.parse(raw));
  } catch {
    return raw;
  }
}

function parseCommandExecutionText(
  text: string,
  view: SessionViewMode,
  commandSplit?: {
    readonly inputLen: number | undefined;
    readonly hasOutput: boolean;
  },
): { readonly command: string | null; readonly output: string | null } {
  if (!text.startsWith("$ ")) return { command: null, output: null };
  if (view === "trace") {
    const errorMarker = "\n[error] ";
    const errorIndex = text.lastIndexOf(errorMarker);
    if (errorIndex >= 0) {
      return {
        command: text.slice(2, errorIndex),
        output: text.slice(errorIndex + errorMarker.length),
      };
    }
    return { command: text.slice(2), output: null };
  }
  if (commandSplit?.inputLen !== undefined) {
    const inputEnd = 2 + commandSplit.inputLen;
    if (commandSplit.hasOutput && text.length > inputEnd && text[inputEnd] === "\n") {
      return { command: text.slice(2, inputEnd), output: text.slice(inputEnd + 1) };
    }
    return { command: text.slice(2, Math.min(text.length, inputEnd)), output: null };
  }
  const newline = text.indexOf("\n");
  if (newline < 0) return { command: text.slice(2), output: null };
  return { command: text.slice(2, newline), output: text.slice(newline + 1) };
}

function normalizeTimelineItem(
  item: OrchestratorMcpThreadTimelineItem,
  fullText: string,
  view: SessionViewMode,
  commandSplit?: {
    readonly inputLen: number | undefined;
    readonly hasOutput: boolean;
  },
): SessionViewNormalizedItem {
  const kind = item.kind ?? classifyTurnItemKind(item);
  let toolName = item.toolName ?? null;
  let proxyName = item.proxyName ?? null;
  let args = item.args === undefined ? null : normalizeArgsValue(item.args);
  let output = item.output ?? null;

  if (item.type === "dynamic_tool") {
    if (view === "activity") {
      try {
        const parsed = asRecord(JSON.parse(fullText));
        if (parsed !== undefined) {
          if (args === null || toolName === null) {
            const rawName = typeof parsed.toolName === "string" ? parsed.toolName : toolName;
            const unwrapped = unwrapProxyToolCall(rawName, parsed.input);
            toolName ??= unwrapped.toolName;
            proxyName ??= unwrapped.proxyName;
            if (args === null) {
              args = normalizeArgsValue(unwrapped.args);
            }
          }
          if (output === null) {
            output = stringifyOutput(parsed.output);
          }
        }
      } catch {}
    } else if (args === null) {
      args = parseTraceDynamicToolArgs(fullText);
    }
  } else if (item.type === "command_execution") {
    toolName ??= "command_execution";
    const parsed = parseCommandExecutionText(fullText, view, commandSplit);
    if (args === null && parsed.command !== null) {
      args = { command: parsed.command };
    }
    if (output === null && parsed.output !== null) {
      output = parsed.output;
    }
  } else if (item.type === "file_change") {
    toolName ??= "file_change";
    if (view === "activity" && output === null) {
      const lines = fullText.split("\n");
      if (lines.length > 1) output = lines.slice(1).join("\n");
    }
  } else if (item.type === "file_search" || item.type === "web_search") {
    toolName ??= item.type;
    if (view === "activity") {
      try {
        const parsed = asRecord(JSON.parse(fullText));
        if (parsed !== undefined) {
          if (args === null) {
            args =
              item.type === "file_search"
                ? { pattern: parsed.pattern ?? null }
                : { patterns: parsed.patterns ?? [] };
          }
          if (output === null && parsed.results !== undefined) {
            output = stringifyOutput(parsed.results);
          }
        }
      } catch {}
    }
  } else if (item.type === "subagent") {
    toolName ??= "subagent";
    if (args === null && view === "trace") {
      const withoutError = fullText.split("\n[error] ", 1)[0] ?? fullText;
      args = { prompt: withoutError };
    }
    if (view === "activity" && output === null && fullText.length > 0) {
      output = fullText;
    }
  }

  return {
    position: item.position,
    itemId: item.itemId,
    runId: item.runId,
    kind,
    text: fullText,
    ts: item.updatedAt,
    toolName,
    proxyName,
    args,
    callId: item.callId ?? item.subagentId ?? null,
    isError: item.isError ?? (item.type === "error" || item.status === "failed" ? true : null),
    status: item.status ?? null,
    ...(item.finalized === undefined ? {} : { finalized: item.finalized }),
    output,
    ...(item.fromVoice === true ? { fromVoice: true } : {}),
  };
}

const readFullItemText = Effect.fn("sessionViews.readFullItemText")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  threadId: ThreadId,
  view: SessionViewMode,
  item: OrchestratorMcpThreadTimelineItem,
  environmentId?: EnvironmentId,
  maxBytes?: number,
) {
  let text = item.text ?? "";
  let commandInputLen = item.commandInput?.length;
  let hasCommandOutput = item.commandOutput !== undefined;
  const makeResult = (value: string, exceededMaxBytes: boolean, truncated: boolean) => ({
    text: value,
    exceededMaxBytes,
    truncated,
    commandInputLen,
    hasCommandOutput,
  });
  if (maxBytes !== undefined) {
    const bounded = boundTextBytes(text, maxBytes);
    if (bounded.cut) return makeResult(bounded.text, true, true);
  }
  const finishTruncated = (raw: string) => {
    const withMarker = `${raw}${TRUNCATED_SUFFIX}`;
    if (maxBytes === undefined) return makeResult(withMarker, false, true);
    const bounded = boundTextBytes(withMarker, maxBytes);
    return makeResult(bounded.text, bounded.cut, true);
  };
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  if (item.textTruncated && nextTextOffset === null) return finishTruncated(text);
  for (let chunks = 0; nextTextOffset !== null; chunks += 1) {
    if (chunks >= MAX_ITEM_TEXT_CHUNKS) return finishTruncated(text);
    if (maxBytes !== undefined && Buffer.byteLength(text, "utf8") >= maxBytes) {
      return makeResult(boundTextBytes(`${text}${TRUNCATED_SUFFIX}`, maxBytes).text, true, true);
    }
    const page = yield* readThread({
      ...(environmentId === undefined ? {} : { environmentId }),
      threadId,
      view,
      itemId: item.itemId,
      textOffset: nextTextOffset,
      runLimit: 1,
      maxCharsPerItem: READ_ITEM_MAX_CHARS,
    });
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) return finishTruncated(text);
    const next = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
    if (chunk.textTruncated && (next === null || next <= nextTextOffset)) {
      return finishTruncated(text);
    }
    if (commandInputLen !== undefined && chunk.commandInput !== undefined) {
      commandInputLen += chunk.commandInput.length;
    }
    if (chunk.commandOutput !== undefined) hasCommandOutput = true;
    const combined = text + (chunk.text ?? "");
    if (maxBytes !== undefined) {
      const bounded = boundTextBytes(combined, maxBytes);
      if (bounded.cut) return makeResult(bounded.text, true, true);
    }
    text = combined;
    nextTextOffset = next;
  }
  return makeResult(text, false, false);
});

const paginateForward = Effect.fn("sessionViews.paginateForward")(function* <E>(
  readPage: (afterPosition: number) => Effect.Effect<OrchestratorMcpThreadReadResult, E>,
  startAfterPosition: number,
  onPage: (page: OrchestratorMcpThreadReadResult, hasMore: boolean) => boolean,
  maxPages = Number.POSITIVE_INFINITY,
) {
  let afterPosition = startAfterPosition;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = yield* readPage(afterPosition);
    const nextPosition = page.nextPosition;
    const hasMore = page.hasMore && nextPosition !== null && nextPosition > afterPosition;
    if (!onPage(page, hasMore) || !hasMore || nextPosition === null) return;
    afterPosition = nextPosition;
  }
});

const paginateBackward = Effect.fn("sessionViews.paginateBackward")(function* <E>(
  readPage: (
    beforePosition: number | undefined,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, E>,
  startBeforePosition: number | undefined,
  onPage: (page: OrchestratorMcpThreadReadResult) => boolean,
  maxPages = Number.POSITIVE_INFINITY,
) {
  let beforePosition = startBeforePosition;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = yield* readPage(beforePosition);
    if (!onPage(page)) return;
    const earlier = page.earlierPosition ?? null;
    if (
      earlier === null ||
      page.items.length === 0 ||
      (beforePosition !== undefined && earlier >= beforePosition)
    ) {
      return;
    }
    beforePosition = earlier;
  }
});

const readForwardViewItems = Effect.fn("sessionViews.readForwardViewItems")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  threadId: ThreadId,
  view: SessionViewMode,
  environmentId: EnvironmentId | undefined,
  runId: RunId | undefined,
  startAfterPosition: number,
  limit: number | undefined,
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let thread: OrchestratorMcpThreadDetail | undefined;
  let hasMore = false;
  yield* paginateForward(
    (afterPosition) =>
      readThread({
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(runId === undefined ? {} : { runId }),
        threadId,
        view,
        limit:
          limit === undefined ? READ_PAGE_LIMIT : Math.min(limit - items.length, READ_PAGE_LIMIT),
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        afterPosition,
      }),
    startAfterPosition,
    (page, pageHasMore) => {
      thread = thread === undefined ? page.thread : { ...thread, ...page.thread };
      items.push(...page.items);
      hasMore = pageHasMore;
      return limit === undefined || items.length < limit;
    },
  );
  const sliced = limit !== undefined && items.length > limit;
  return {
    thread: thread!,
    items: sliced ? items.slice(0, limit) : items,
    hasMore: hasMore || sliced,
  };
});

const readSingleViewItem = Effect.fn("sessionViews.readSingleViewItem")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  threadId: ThreadId,
  view: SessionViewMode,
  itemId: TurnItemId,
  environmentId?: EnvironmentId,
) {
  const page = yield* readThread({
    ...(environmentId === undefined ? {} : { environmentId }),
    threadId,
    view,
    itemId,
    runLimit: 1,
    maxCharsPerItem: READ_ITEM_MAX_CHARS,
  });
  return { thread: page.thread, items: page.items, hasMore: false };
});

const readLatestViewItems = Effect.fn("sessionViews.readLatestViewItems")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  threadId: ThreadId,
  view: SessionViewMode,
  count: number,
  environmentId?: EnvironmentId,
  runId?: RunId,
) {
  if (count <= 0) {
    const first = yield* readThread({
      ...(environmentId === undefined ? {} : { environmentId }),
      ...(runId === undefined ? {} : { runId }),
      threadId,
      view,
      limit: 1,
      runLimit: 1,
    });
    return {
      thread: first.thread,
      items: [] as Array<OrchestratorMcpThreadTimelineItem>,
      hasMore: false,
    };
  }
  let collected: Array<OrchestratorMcpThreadTimelineItem> = [];
  let thread: OrchestratorMcpThreadDetail | undefined;
  yield* paginateBackward(
    (beforePosition) =>
      readThread({
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(runId === undefined ? {} : { runId }),
        threadId,
        view,
        limit: Math.min(count - collected.length, READ_PAGE_LIMIT),
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        ...(beforePosition === undefined ? {} : { beforePosition }),
      }),
    undefined,
    (page) => {
      thread = thread === undefined ? page.thread : { ...thread, ...page.thread };
      collected = page.items.concat(collected);
      return collected.length < count;
    },
  );
  return {
    thread: thread!,
    items: collected.slice(Math.max(0, collected.length - count)),
    hasMore: false,
  };
});

const readLatestRunErrorResult = Effect.fn("sessionViews.readLatestRunErrorResult")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
  environmentId?: EnvironmentId,
) {
  const { status, latestRunId } = thread;
  if (latestRunId === null || status !== "failed") {
    return null;
  }

  const readActivityPage = (
    cursor: { readonly beforePosition?: number } | { readonly afterPosition: number },
  ) =>
    readThread({
      ...(environmentId === undefined ? {} : { environmentId }),
      runId: latestRunId,
      threadId: thread.threadId,
      view: "activity",
      limit: READ_PAGE_LIMIT,
      maxCharsPerItem: READ_ITEM_MAX_CHARS,
      runLimit: 1,
      ...cursor,
    });
  const findError = (page: OrchestratorMcpThreadReadResult) =>
    page.items.findLast((item) => item.runId === latestRunId && item.type === "error");

  const firstPage = yield* readActivityPage({});
  let match = findError(firstPage);
  const firstEarlier = firstPage.earlierPosition ?? null;

  if (firstEarlier === null && firstPage.hasMore && firstPage.nextPosition !== null) {
    yield* paginateForward(
      (afterPosition) => readActivityPage({ afterPosition }),
      firstPage.nextPosition,
      (page) => {
        match = findError(page) ?? match;
        return true;
      },
      MAX_ERROR_SCAN_PAGES - 1,
    );
  } else if (match === undefined && firstEarlier !== null && firstPage.items.length > 0) {
    yield* paginateBackward(
      (beforePosition) => readActivityPage(beforePosition === undefined ? {} : { beforePosition }),
      firstEarlier,
      (page) => {
        match = findError(page);
        return match === undefined;
      },
      MAX_ERROR_SCAN_PAGES - 1,
    );
  }

  if (match === undefined) return null;
  const fetched = yield* readFullItemText(
    readThread,
    thread.threadId,
    "activity",
    match,
    environmentId,
    READ_ITEM_MAX_CHARS,
  );
  return { text: fetched.text, truncated: fetched.truncated };
});

export const readLatestRunError = Effect.fn("sessionViews.readLatestRunError")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
  environmentId?: EnvironmentId,
) {
  const result = yield* readLatestRunErrorResult(readThread, thread, environmentId);
  return result === null ? null : result.text;
});

export const readSessionView = Effect.fn("sessionViews.readSessionView")(function* <E>(
  readThread: SessionViewThreadReader<E>,
  request: SessionViewReadRequest,
): Effect.fn.Return<SessionViewOutput, E> {
  const view: SessionViewMode = request.view ?? "messages";
  const environmentId = request.environmentId;
  const isLatestMode =
    request.itemId === undefined && request.all !== true && request.afterPosition === undefined;
  const {
    thread,
    items: rawItems,
    hasMore: rawHasMore,
  } = request.itemId !== undefined
    ? yield* readSingleViewItem(readThread, request.threadId, view, request.itemId, environmentId)
    : request.all === true || request.afterPosition !== undefined
      ? yield* readForwardViewItems(
          readThread,
          request.threadId,
          view,
          environmentId,
          request.runId,
          request.afterPosition ?? -1,
          request.limit,
        )
      : yield* readLatestViewItems(
          readThread,
          request.threadId,
          view,
          request.messagesLimit ?? 10,
          environmentId,
          request.runId,
        );

  const maxResponseBytes = request.maxResponseBytes;
  const envelopeBytes =
    maxResponseBytes === undefined
      ? 0
      : Buffer.byteLength(
          encodeUnknownJson({
            thread,
            view,
            messages: [],
            items: [],
            hasMore: false,
            truncated: false,
            error: null,
          }),
          "utf8",
        );
  const mayReturnError =
    request.itemId === undefined &&
    thread.status === "failed" &&
    thread.latestRunId !== null &&
    (request.runId === undefined || request.runId === thread.latestRunId) &&
    (isLatestMode || !rawHasMore);
  const availableAfterEnvelope =
    maxResponseBytes === undefined ? undefined : Math.max(0, maxResponseBytes - envelopeBytes);
  const reservedErrorBytes =
    availableAfterEnvelope === undefined || !mayReturnError
      ? 0
      : Math.min(ERROR_BUDGET_RESERVE_BYTES, Math.floor(availableAfterEnvelope / 4));
  const itemBudgetBytes =
    availableAfterEnvelope === undefined
      ? undefined
      : Math.max(0, availableAfterEnvelope - reservedErrorBytes);

  let hasMore = rawHasMore;
  let truncated = false;
  let firstItemTruncated = false;
  const items: Array<SessionViewNormalizedItem> = [];
  const messages: Array<{
    readonly role: "user" | "assistant" | "system";
    readonly runId: string | null;
    readonly text: string;
  }> = [];

  const orderedRaw =
    isLatestMode && maxResponseBytes !== undefined ? rawItems.toReversed() : rawItems;
  let usedBytes = 0;

  for (const rawItem of orderedRaw) {
    const remainingBytes =
      itemBudgetBytes === undefined ? undefined : Math.max(0, itemBudgetBytes - usedBytes);
    if (
      remainingBytes !== undefined &&
      items.length > 0 &&
      (firstItemTruncated || remainingBytes === 0)
    ) {
      if (!isLatestMode) hasMore = true;
      truncated = true;
      break;
    }
    const isConversationMessage =
      rawItem.type === "user_message" || rawItem.type === "assistant_message";
    // Conversation messages are always serialized twice (in `items` and `messages`), so text
    // past half the remaining budget can never fit and chunk fetching can stop there.
    const fetchCapBytes =
      remainingBytes === undefined
        ? undefined
        : isConversationMessage
          ? Math.floor(remainingBytes / 2)
          : remainingBytes;
    const fetched = yield* readFullItemText(
      readThread,
      request.threadId,
      view,
      rawItem,
      environmentId,
      fetchCapBytes,
    );
    const commandSplit = {
      inputLen: fetched.commandInputLen,
      hasOutput: fetched.hasCommandOutput,
    };
    const buildEntries = (text: string, strip: "none" | "payload" | "all" = "none") => {
      const normalizedBase = normalizeTimelineItem(rawItem, text, view, commandSplit);
      const normalized =
        strip === "none"
          ? normalizedBase
          : strip === "payload"
            ? { ...normalizedBase, output: null, args: null }
            : {
                ...normalizedBase,
                output: null,
                args: null,
                toolName: null,
                proxyName: null,
                callId: null,
              };
      const messageEntry = isConversationMessage
        ? {
            role:
              rawItem.type === "assistant_message"
                ? ("assistant" as const)
                : rawItem.createdBy === "system"
                  ? ("system" as const)
                  : ("user" as const),
            runId: rawItem.runId,
            text,
          }
        : undefined;
      const bytes =
        itemBudgetBytes === undefined
          ? 0
          : Buffer.byteLength(encodeUnknownJson(normalized), "utf8") +
            (items.length > 0 ? 1 : 0) +
            (messageEntry === undefined
              ? 0
              : Buffer.byteLength(encodeUnknownJson(messageEntry), "utf8") +
                (messages.length > 0 ? 1 : 0));
      return { normalized, messageEntry, bytes };
    };
    if (itemBudgetBytes !== undefined && items.length > 0 && fetched.exceededMaxBytes) {
      if (!isLatestMode) hasMore = true;
      truncated = true;
      break;
    }
    let built = buildEntries(fetched.text);
    let itemBudgetCut = fetched.exceededMaxBytes;
    if (itemBudgetBytes !== undefined && items.length === 0 && built.bytes > itemBudgetBytes) {
      itemBudgetCut = true;
      const fit = (strip: "none" | "payload" | "all") =>
        fetched.text.length > 0
          ? fitTextToByteBudget(fetched.text, itemBudgetBytes, (candidate) =>
              buildEntries(candidate, strip),
            )
          : buildEntries("", strip);
      built = fit("none");
      if (built.bytes > itemBudgetBytes) built = fit("payload");
      if (built.bytes > itemBudgetBytes) built = fit("all");
    }
    if (
      itemBudgetBytes !== undefined &&
      items.length > 0 &&
      usedBytes + built.bytes > itemBudgetBytes
    ) {
      if (!isLatestMode) hasMore = true;
      truncated = true;
      break;
    }
    if (fetched.truncated || itemBudgetCut) truncated = true;
    if (itemBudgetCut) firstItemTruncated = true;
    usedBytes += built.bytes;
    items.push(built.normalized);
    if (built.messageEntry !== undefined) {
      messages.push(built.messageEntry);
    }
  }

  if (isLatestMode && maxResponseBytes !== undefined) {
    items.reverse();
    messages.reverse();
  }

  const inlineErrorItemId =
    request.itemId === undefined &&
    view === "activity" &&
    !rawHasMore &&
    thread.status === "failed" &&
    thread.latestRunId !== null
      ? rawItems.findLast((item) => item.runId === thread.latestRunId && item.type === "error")
          ?.itemId
      : undefined;
  const rawInlineError =
    inlineErrorItemId === undefined
      ? undefined
      : items.findLast((item) => item.itemId === inlineErrorItemId)?.text;
  const inlineError =
    rawInlineError === undefined
      ? undefined
      : maxResponseBytes === undefined
        ? { text: rawInlineError, cut: false }
        : boundTextBytes(rawInlineError, READ_ITEM_MAX_CHARS);

  const errorResult =
    request.itemId !== undefined ||
    hasMore ||
    (request.runId !== undefined && request.runId !== thread.latestRunId)
      ? null
      : inlineError !== undefined
        ? { text: inlineError.text, truncated: inlineError.cut }
        : yield* readLatestRunErrorResult(readThread, thread, environmentId).pipe(
            Effect.orElseSucceed(() => null),
          );
  let error = errorResult?.text ?? null;
  if (errorResult?.truncated) truncated = true;

  if (error !== null && maxResponseBytes !== undefined) {
    // Replacing `null` (4 bytes) with a JSON string adds `jsonBytes - 4` bytes.
    const maxErrorJsonBytes = Math.max(4, maxResponseBytes - envelopeBytes - usedBytes + 4);
    if (Buffer.byteLength(encodeUnknownJson(error), "utf8") > maxErrorJsonBytes) {
      error = fitTextToByteBudget(error, maxErrorJsonBytes, (text) => ({
        text,
        bytes: Buffer.byteLength(encodeUnknownJson(text), "utf8"),
      })).text;
      truncated = true;
    }
  }

  return {
    thread,
    view,
    messages,
    items,
    hasMore,
    truncated,
    error,
  } satisfies SessionViewOutput;
});
