import {
  OrchestratorMcpThreadReadResult,
  SessionViewMode,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadTimelineItem,
  type SessionViewItemKind,
  type ThreadId,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Flag } from "effect/cli";

import type { ThreadTools } from "../../cli/thread.ts";
import { unwrapProxyToolCall } from "./itemProjection.ts";

const READ_PAGE_LIMIT = 100;
const READ_ITEM_MAX_CHARS = 20_000;

export const threadShowForkFlags = {
  view: Flag.Literals("view", SessionViewMode.literals).pipe(
    Flag.withDescription("Timeline view: messages, trace, or activity."),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Read the entire thread instead of only the latest items."),
    Flag.withDefault(false),
  ),
  afterPosition: Flag.Int("after-position").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
    Flag.withDescription("Read items strictly after this timeline position (-1 reads from start)."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription("Maximum number of forward items to read with --after-position."),
    Flag.optional,
  ),
  itemId: Flag.String("item-id").pipe(
    Flag.withDescription("Read a single timeline item by itemId."),
    Flag.optional,
  ),
  environment: Flag.String("environment").pipe(
    Flag.withDescription("Linked environment id to read the thread from."),
    Flag.optional,
  ),
};

export interface ThreadShowNormalizedItem {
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

export interface ThreadShowViewJsonOutput {
  readonly thread: OrchestratorMcpThreadDetail;
  readonly view: SessionViewMode;
  readonly messages: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly runId: string | null;
    readonly text: string;
  }>;
  readonly items: ReadonlyArray<ThreadShowNormalizedItem>;
  readonly hasMore: boolean;
  readonly error: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

function fallbackKind(item: OrchestratorMcpThreadTimelineItem): SessionViewItemKind {
  switch (item.type) {
    case "user_message":
      if (item.createdBy === "system") return "notice";
      if (item.senderThreadId !== undefined || item.createdBy === "agent") return "agent_message";
      return "user";
    case "assistant_message":
    case "proposed_plan":
      return "assistant";
    case "reasoning":
      return "thinking";
    case "command_execution":
    case "file_change":
    case "dynamic_tool":
    case "file_search":
    case "web_search":
    case "subagent":
      return "tool_call";
    case "notification":
    case "error":
    case "system_notice":
    case "approval_request":
    case "user_input_request":
    case "secret_request":
    case "link_request":
    case "handoff_request":
    case "feedback_request":
      return "notice";
    default:
      return "control";
  }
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
  const newline = text.indexOf("\n");
  if (newline < 0) return { command: text.slice(2), output: null };
  return { command: text.slice(2, newline), output: text.slice(newline + 1) };
}

function normalizeTimelineItem(
  item: OrchestratorMcpThreadTimelineItem,
  fullText: string,
  view: SessionViewMode,
): ThreadShowNormalizedItem {
  const kind = item.kind ?? fallbackKind(item);
  let toolName = item.toolName ?? null;
  let proxyName = item.proxyName ?? null;
  let args = item.args === undefined ? null : normalizeArgsValue(item.args);
  let output = item.output ?? null;

  if (item.type === "dynamic_tool") {
    if (view === "activity") {
      try {
        const parsed = asRecord(JSON.parse(fullText));
        if (parsed !== undefined) {
          const rawName = typeof parsed.toolName === "string" ? parsed.toolName : toolName;
          const unwrapped = unwrapProxyToolCall(rawName, parsed.input);
          toolName = unwrapped.toolName;
          proxyName = unwrapped.proxyName;
          args = normalizeArgsValue(unwrapped.args);
          output = stringifyOutput(parsed.output);
        }
      } catch {}
    } else if (args === null) {
      args = parseTraceDynamicToolArgs(fullText);
    }
  } else if (item.type === "command_execution") {
    toolName ??= "command_execution";
    const parsed = parseCommandExecutionText(fullText, view);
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
    ts: item.updatedAt ?? null,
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

const readFullItemText = Effect.fn("cli.threadShow.readFullItemText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: SessionViewMode,
  item: OrchestratorMcpThreadTimelineItem,
  environmentId?: string,
) {
  let text = item.text ?? "";
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  while (nextTextOffset !== null) {
    const page = yield* tools.call(
      "t3_thread_read",
      {
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId,
        view,
        itemId: item.itemId,
        textOffset: nextTextOffset,
        runLimit: 1,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
      },
      OrchestratorMcpThreadReadResult,
    );
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) break;
    text += chunk.text ?? "";
    nextTextOffset = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
  }
  return text;
});

const readAllViewItems = Effect.fn("cli.threadShow.readAllViewItems")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: SessionViewMode,
  environmentId?: string,
  startAfterPosition = -1,
  limit?: number,
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let afterPosition: number | null = startAfterPosition;
  let thread: OrchestratorMcpThreadDetail | undefined;
  let hasMore = false;
  do {
    const pageLimit =
      limit === undefined ? READ_PAGE_LIMIT : Math.min(limit - items.length, READ_PAGE_LIMIT);
    const page = yield* tools.call(
      "t3_thread_read",
      {
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId,
        view,
        limit: pageLimit,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        afterPosition,
      },
      OrchestratorMcpThreadReadResult,
    );
    thread = thread === undefined ? page.thread : Object.assign({}, thread, page.thread);
    items.push(...page.items);
    afterPosition = page.nextPosition;
    hasMore = page.hasMore && afterPosition !== null;
  } while (hasMore && (limit === undefined || items.length < limit));
  return { thread: thread!, items, hasMore };
});

const readSingleViewItem = Effect.fn("cli.threadShow.readSingleViewItem")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: SessionViewMode,
  itemId: string,
  environmentId?: string,
) {
  const page = yield* tools.call(
    "t3_thread_read",
    {
      ...(environmentId === undefined ? {} : { environmentId }),
      threadId,
      view,
      itemId,
      runLimit: 1,
      maxCharsPerItem: READ_ITEM_MAX_CHARS,
    },
    OrchestratorMcpThreadReadResult,
  );
  return { thread: page.thread, items: page.items, hasMore: false };
});

const readLatestViewItems = Effect.fn("cli.threadShow.readLatestViewItems")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: SessionViewMode,
  count: number,
  environmentId?: string,
) {
  if (count <= 0) {
    const first = yield* tools.call(
      "t3_thread_read",
      {
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId,
        view,
        limit: 1,
        runLimit: 1,
      },
      OrchestratorMcpThreadReadResult,
    );
    return {
      thread: first.thread,
      items: [] as Array<OrchestratorMcpThreadTimelineItem>,
      hasMore: false,
    };
  }
  let collected: Array<OrchestratorMcpThreadTimelineItem> = [];
  let beforePosition: number | undefined;
  let thread: OrchestratorMcpThreadDetail | undefined;
  while (collected.length < count) {
    const remaining = count - collected.length;
    const page: OrchestratorMcpThreadReadResult = yield* tools.call(
      "t3_thread_read",
      {
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId,
        view,
        limit: Math.min(remaining, READ_PAGE_LIMIT),
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        ...(beforePosition === undefined ? {} : { beforePosition }),
      },
      OrchestratorMcpThreadReadResult,
    );
    thread = thread === undefined ? page.thread : Object.assign({}, thread, page.thread);
    collected = page.items.concat(collected);
    const earlier = page.earlierPosition ?? null;
    if (earlier === null || page.items.length === 0) break;
    beforePosition = earlier;
  }
  return {
    thread: thread!,
    items: collected.slice(Math.max(0, collected.length - count)),
    hasMore: false,
  };
});

export function threadShowForkFlagError(flags: {
  readonly all: boolean;
  readonly afterPosition: Option.Option<number>;
  readonly limit: Option.Option<number>;
  readonly itemId: string | undefined;
}): string | null {
  if (flags.itemId !== undefined && (flags.all || Option.isSome(flags.afterPosition))) {
    return "--item-id cannot be combined with --all or --after-position.";
  }
  if (Option.isSome(flags.limit)) {
    if (flags.all || flags.itemId !== undefined) {
      return "--limit cannot be combined with --all or --item-id.";
    }
    if (Option.isNone(flags.afterPosition)) {
      return "--limit requires --after-position.";
    }
  }
  return null;
}

export function usesSessionViewMode(flags: {
  readonly view: Option.Option<SessionViewMode>;
  readonly all: boolean;
  readonly afterPosition: Option.Option<number>;
  readonly itemId: Option.Option<string>;
  readonly environment: Option.Option<string>;
}): boolean {
  return (
    Option.isSome(flags.view) ||
    flags.all ||
    Option.isSome(flags.afterPosition) ||
    Option.isSome(flags.itemId) ||
    Option.isSome(flags.environment)
  );
}

export const buildThreadShowViewOutput = Effect.fn("cli.threadShow.buildViewOutput")(function* (
  tools: ThreadTools,
  input: {
    readonly threadId: ThreadId;
    readonly view: Option.Option<SessionViewMode>;
    readonly all: boolean;
    readonly afterPosition: Option.Option<number>;
    readonly limit: Option.Option<number>;
    readonly itemId: string | undefined;
    readonly environment: Option.Option<string>;
    readonly messagesLimit: number;
    readonly resolveError: (
      thread: OrchestratorMcpThreadDetail,
    ) => Effect.Effect<string | null, never>;
  },
) {
  const view: SessionViewMode = Option.getOrElse(input.view, () => "messages" as const);
  const environmentId = Option.getOrUndefined(input.environment)?.trim() || undefined;
  const afterPosition = Option.getOrUndefined(input.afterPosition);
  const limit = Option.getOrUndefined(input.limit);
  const {
    thread,
    items: rawItems,
    hasMore,
  } = input.itemId !== undefined
    ? yield* readSingleViewItem(tools, input.threadId, view, input.itemId, environmentId)
    : input.all || afterPosition !== undefined
      ? yield* readAllViewItems(
          tools,
          input.threadId,
          view,
          environmentId,
          afterPosition ?? -1,
          limit,
        )
      : yield* readLatestViewItems(tools, input.threadId, view, input.messagesLimit, environmentId);

  const items: Array<ThreadShowNormalizedItem> = [];
  const messages: Array<{
    readonly role: "user" | "assistant" | "system";
    readonly runId: string | null;
    readonly text: string;
  }> = [];

  for (const rawItem of rawItems) {
    const fullText = yield* readFullItemText(tools, input.threadId, view, rawItem, environmentId);
    items.push(normalizeTimelineItem(rawItem, fullText, view));
    if (rawItem.type === "user_message" || rawItem.type === "assistant_message") {
      messages.push({
        role:
          rawItem.type === "assistant_message"
            ? "assistant"
            : rawItem.createdBy === "system"
              ? "system"
              : "user",
        runId: rawItem.runId,
        text: fullText,
      });
    }
  }

  const error = yield* input.resolveError(thread);
  return {
    thread,
    view,
    messages,
    items,
    hasMore,
    error,
  } satisfies ThreadShowViewJsonOutput;
});

export const printThreadShowViewText = Effect.fn("cli.threadShow.printViewText")(function* (
  output: ThreadShowViewJsonOutput,
) {
  const { thread, error, items } = output;
  yield* Console.log(thread.title);
  yield* Console.log(
    [thread.threadId, thread.status, `${thread.providerInstanceId}/${thread.model}`].join("  "),
  );
  if (thread.worktreePath !== null) {
    yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
  }
  if (thread.pendingRequestCount > 0) {
    yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
  }
  if (error !== null) {
    yield* Console.log(`Error: ${error}`);
  }
  for (const item of items) {
    const label = item.toolName !== null ? `${item.kind}:${item.toolName}` : item.kind;
    yield* Console.log(`\n[${label}]\n${item.text}`);
  }
});
