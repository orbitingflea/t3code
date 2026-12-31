import {
  idleCompactionLevelOf,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import { isSilentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import type { SessionViewItemKind, SessionViewMode } from "@t3tools/contracts/fork/sessionViews";

import { WITHHELD, withoutWebhookUrlToken } from "../../scheduledTasks/webhookUrlToken.ts";

const TRACE_ERROR_MAX_CHARS = 500;
const TRACE_ARG_STRING_MAX_CHARS = 400;
const TRACE_ARG_ARRAY_MAX_ITEMS = 12;
const MAX_ARG_UNCLIPPED_CHARS = 8_000;
const MAX_PROXY_UNWRAP_DEPTH = 4;

const UNCLIPPED_ARG_KEYS = new Set([
  "task",
  "prompt",
  "message",
  "text",
  "command",
  "commandline",
  "input",
  "continuationprompt",
]);

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJsonObjectOrKeep(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function bareToolName(name: string): string {
  const mcpMatch = /^(?:[^:/.]+[:/.])*mcp__.+__(.+)$/u.exec(name);
  if (mcpMatch?.[1] !== undefined) return mcpMatch[1];
  const sepIndex = Math.max(name.lastIndexOf(":"), name.lastIndexOf("/"), name.lastIndexOf("."));
  return sepIndex >= 0 ? name.slice(sepIndex + 1) : name;
}

function redactSecretsInner(
  root: unknown,
  jsonDepth: number,
  isScheduleRoot = false,
): { readonly value: unknown; readonly secretRedacted: boolean } {
  const redactString = (
    text: string,
    asSchedule = false,
  ): { readonly value: string; readonly secretRedacted: boolean } => {
    if (jsonDepth <= MAX_PROXY_UNWRAP_DEPTH) {
      const parsed = parseJsonObjectOrKeep(text);
      if (parsed !== text && typeof parsed === "object" && parsed !== null) {
        const inner = redactSecretsInner(parsed, jsonDepth + 1, asSchedule);
        if (inner.secretRedacted) {
          return {
            value: withoutWebhookUrlToken(JSON.stringify(inner.value)),
            secretRedacted: true,
          };
        }
      }
    }
    return { value: withoutWebhookUrlToken(text), secretRedacted: false };
  };

  if (typeof root === "string") return redactString(root, isScheduleRoot);
  if (typeof root !== "object" || root === null) return { value: root, secretRedacted: false };

  let secretRedacted = false;
  const clones = new WeakMap<object, unknown>();
  const redactedSignatures = new WeakSet<object>();
  const stack: Array<
    | {
        readonly kind: "array";
        readonly source: ReadonlyArray<unknown>;
        readonly target: Array<unknown>;
      }
    | {
        readonly kind: "record";
        readonly source: Record<string, unknown>;
        readonly target: Record<string, unknown>;
      }
  > = [];

  const markScheduleSignature = (candidate: unknown): void => {
    const schedule = asRecord(candidate);
    const signature = asRecord(schedule?.signature);
    if (
      schedule !== undefined &&
      signature !== undefined &&
      typeof signature.secret === "string" &&
      signature.secret !== WITHHELD
    ) {
      redactedSignatures.add(signature);
      const clonedSignature = asRecord(clones.get(signature));
      if (clonedSignature !== undefined) {
        clonedSignature.secret = WITHHELD;
        secretRedacted = true;
      }
    }
  };

  const cloneValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      const redacted = redactString(value);
      if (redacted.secretRedacted) secretRedacted = true;
      return redacted.value;
    }
    if (typeof value !== "object" || value === null) return value;
    const existing = clones.get(value);
    if (existing !== undefined) return existing;
    if (Array.isArray(value)) {
      const target: Array<unknown> = [];
      clones.set(value, target);
      stack.push({ kind: "array", source: value, target });
      return target;
    }
    const record = asRecord(value);
    if (record === undefined) return value;
    const target: Record<string, unknown> = {};
    clones.set(record, target);
    stack.push({ kind: "record", source: record, target });
    return target;
  };

  const result = cloneValue(root);
  if (isScheduleRoot) markScheduleSignature(root);
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "array") {
      for (const entry of frame.source) {
        frame.target.push(cloneValue(entry));
      }
      continue;
    }
    for (const [rawKey, entry] of Object.entries(frame.source)) {
      const key = withoutWebhookUrlToken(rawKey);
      if (key === "secret" && typeof entry === "string" && redactedSignatures.has(frame.source)) {
        frame.target[key] = WITHHELD;
        secretRedacted = true;
        continue;
      }
      if (key === "schedule") {
        if (typeof entry === "string") {
          const redacted = redactString(entry, true);
          if (redacted.secretRedacted) secretRedacted = true;
          frame.target[key] = redacted.value;
          continue;
        }
        markScheduleSignature(entry);
      }
      frame.target[key] = cloneValue(entry);
    }
  }
  return { value: result, secretRedacted };
}

export function redactSecrets(root: unknown): unknown {
  return redactSecretsInner(root, 0).value;
}

interface UnwrappedToolCall {
  readonly toolName: string | null;
  readonly proxyName: string | null;
  readonly args: unknown;
}

function unwrapProxyToolCallRaw(toolName: string | null, rawInput: unknown): UnwrappedToolCall {
  let currentName = toolName;
  let currentArgs = rawInput;
  let proxyName: string | null = null;

  for (let depth = 0; depth < MAX_PROXY_UNWRAP_DEPTH; depth += 1) {
    if (currentName === null) break;
    const bare = bareToolName(currentName);
    const parsed = parseJsonObjectOrKeep(currentArgs);
    const record = asRecord(parsed);
    if (record === undefined) break;

    if (bare === "tool_call" && typeof record.name === "string" && record.name.trim().length > 0) {
      proxyName ??= currentName;
      currentName = record.name.trim();
      const rawArgs = record.arguments;
      currentArgs = rawArgs === undefined ? {} : parseJsonObjectOrKeep(rawArgs);
      continue;
    }

    if (bare === "call_mcp_tool") {
      const innerName =
        typeof record.ToolName === "string" && record.ToolName.trim().length > 0
          ? record.ToolName.trim()
          : typeof record.toolName === "string" && record.toolName.trim().length > 0
            ? record.toolName.trim()
            : null;
      if (innerName !== null) {
        proxyName ??= currentName;
        currentName = innerName;
        const rawArgs = record.Arguments !== undefined ? record.Arguments : record.arguments;
        currentArgs = parseJsonObjectOrKeep(rawArgs === undefined ? {} : rawArgs);
        continue;
      }
    }

    break;
  }

  return {
    toolName: currentName,
    proxyName,
    args: currentArgs,
  };
}

export function unwrapProxyToolCall(toolName: string | null, rawInput: unknown): UnwrappedToolCall {
  const unwrapped = unwrapProxyToolCallRaw(toolName, rawInput);
  return {
    ...unwrapped,
    args: redactSecrets(unwrapped.args),
  };
}

function clipArgString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}... [truncated]`;
}

function compactValue(
  value: unknown,
  keyHint: string | null,
  maxUnclippedChars?: number,
  depth = 0,
): unknown {
  if (depth > 6) return "[...]";
  if (typeof value === "string") {
    if (keyHint !== null && UNCLIPPED_ARG_KEYS.has(keyHint.toLowerCase())) {
      return maxUnclippedChars === undefined ? value : clipArgString(value, maxUnclippedChars);
    }
    return clipArgString(value, TRACE_ARG_STRING_MAX_CHARS);
  }
  if (Array.isArray(value)) {
    const keepUnclipped = keyHint !== null && UNCLIPPED_ARG_KEYS.has(keyHint.toLowerCase());
    if (keepUnclipped || value.length <= TRACE_ARG_ARRAY_MAX_ITEMS) {
      return value.map((entry) => compactValue(entry, keyHint, maxUnclippedChars, depth + 1));
    }
    return [
      ...value
        .slice(0, TRACE_ARG_ARRAY_MAX_ITEMS)
        .map((entry) => compactValue(entry, null, maxUnclippedChars, depth + 1)),
      `... (+${value.length - TRACE_ARG_ARRAY_MAX_ITEMS} more)`,
    ];
  }
  const record = asRecord(value);
  if (record === undefined) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry === undefined) continue;
    out[key] = compactValue(entry, key, maxUnclippedChars, depth + 1);
  }
  return out;
}

function compactExcerpt(text: string, maxChars = TRACE_ERROR_MAX_CHARS): string {
  const cleaned = withoutWebhookUrlToken(text).trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}... [truncated]`;
}

function isStructuredToolOutputError(output: unknown): boolean {
  const record = asRecord(output);
  if (record === undefined) return false;
  if (record.isError === true || record.ok === false) return true;
  if (typeof record.error === "string" && record.error.trim().length > 0) return true;
  if (asRecord(record.error) !== undefined) return true;
  if (record._tag === "OrchestratorMcpFailure") return true;
  return false;
}

function extractStructuredErrorText(output: unknown): string | null {
  if (typeof output === "string") {
    const trimmed = output.trim();
    return trimmed.length === 0 ? null : compactExcerpt(trimmed);
  }
  const record = asRecord(output);
  if (record === undefined) return null;
  if (typeof record.message === "string" && record.message.trim().length > 0) {
    return compactExcerpt(record.message);
  }
  if (typeof record.error === "string" && record.error.trim().length > 0) {
    return compactExcerpt(record.error);
  }
  const nestedError = asRecord(record.error);
  if (
    nestedError !== undefined &&
    typeof nestedError.message === "string" &&
    nestedError.message.trim().length > 0
  ) {
    return compactExcerpt(nestedError.message);
  }
  if (Array.isArray(record.content)) {
    const textParts = record.content
      .map((part) => asRecord(part)?.text)
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0);
    if (textParts.length > 0) return compactExcerpt(textParts.join("\n"));
  }
  const serialized = JSON.stringify(redactSecrets(record));
  return serialized ? compactExcerpt(serialized) : null;
}

interface ToolErrorInfo {
  readonly isError: boolean | null;
  readonly errorText: string | null;
}

function toolErrorInfo(item: OrchestrationV2TurnItem, includeErrorText = true): ToolErrorInfo {
  switch (item.type) {
    case "command_execution": {
      const isError =
        item.status === "failed" ||
        (item.exitCode !== undefined && item.exitCode !== 0) ||
        item.outputIndicatesFailure === true;
      if (!isError || !includeErrorText) return { isError, errorText: null };
      const exitPrefix = item.exitCode !== undefined ? `exit=${item.exitCode}` : "failed";
      const excerpt =
        item.output !== undefined && item.output.trim().length > 0
          ? compactExcerpt(item.output)
          : null;
      return {
        isError: true,
        errorText: excerpt === null ? exitPrefix : `${exitPrefix}: ${excerpt}`,
      };
    }
    case "dynamic_tool": {
      const isError = item.status === "failed" || isStructuredToolOutputError(item.output);
      if (!isError || !includeErrorText) return { isError, errorText: null };
      return {
        isError: true,
        errorText: extractStructuredErrorText(item.output) ?? "tool failed",
      };
    }
    case "file_change":
    case "file_search":
    case "web_search": {
      const isError = item.status === "failed";
      return {
        isError,
        errorText:
          isError && includeErrorText ? compactExcerpt(item.title ?? `${item.type} failed`) : null,
      };
    }
    case "subagent": {
      const isError = item.status === "failed";
      return {
        isError,
        errorText:
          isError && includeErrorText
            ? compactExcerpt(item.result ?? item.progress ?? "subagent failed")
            : null,
      };
    }
    case "error":
      return {
        isError: true,
        errorText: includeErrorText ? compactExcerpt(item.failure.message) : null,
      };
    default:
      return { isError: null, errorText: null };
  }
}

export function classifyTurnItemKind(
  item: OrchestrationV2TurnItem | OrchestratorMcpThreadTimelineItem,
  message?: OrchestrationV2ConversationMessage,
): SessionViewItemKind {
  switch (item.type) {
    case "user_message": {
      const messageId = item.messageId;
      if (messageId != null && isSilentTriggerMessageId(messageId)) return "control";
      if (
        ("idleCompaction" in item && item.idleCompaction != null) ||
        (messageId != null &&
          idleCompactionLevelOf({
            id: messageId,
            role: "user",
            text: item.text ?? "",
            attachments: "attachments" in item ? item.attachments : [],
            createdBy: item.createdBy ?? "user",
            creationSource: item.creationSource ?? "web",
          }) !== undefined)
      ) {
        return "control";
      }
      if (message?.delegatedCompletion != null || message?.notification != null) {
        return "notice";
      }
      if ("scheduledTaskId" in item && item.scheduledTaskId != null) return "control";
      if (item.createdBy === "system") return "notice";
      if (
        item.senderThreadId != null ||
        ("linkedSender" in item && item.linkedSender != null) ||
        item.createdBy === "agent"
      ) {
        return "agent_message";
      }
      return "user";
    }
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
    case "secret_delivery":
    case "link_request":
    case "handoff_request":
    case "feedback_request":
      return "notice";
    case "compaction":
    case "handoff":
    case "fork":
    case "thread_created":
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "checkpoint":
    case "todo_list":
    default:
      return "control";
  }
}

function formatTraceTurnItemTextWith(
  item: OrchestrationV2TurnItem,
  fallbackText: (item: OrchestrationV2TurnItem) => string | null,
  { isError, errorText }: ToolErrorInfo,
  unwrappedDynamicTool?: UnwrappedToolCall,
): string | null {
  let head: string;
  switch (item.type) {
    case "command_execution":
      head = `$ ${item.input}`;
      break;
    case "file_change": {
      const counts =
        item.additions === undefined && item.deletions === undefined
          ? ""
          : ` (+${item.additions ?? 0} -${item.deletions ?? 0})`;
      head = `${item.fileName}${counts}`;
      break;
    }
    case "file_search":
      head = `file_search(${item.pattern ?? ""})`;
      break;
    case "web_search":
      head = `web_search(${(item.patterns ?? []).join(", ")})`;
      break;
    case "subagent":
      head = item.prompt;
      break;
    case "dynamic_tool": {
      const unwrapped = unwrappedDynamicTool ?? unwrapProxyToolCall(item.toolName, item.input);
      const args = compactValue(unwrapped.args, null);
      const serializedArgs = JSON.stringify(args) ?? "";
      const name = unwrapped.toolName ?? "dynamic_tool";
      const prefix = unwrapped.proxyName === null ? "" : `[via ${unwrapped.proxyName}] `;
      head = `${prefix}${name}(${serializedArgs})`;
      break;
    }
    default:
      return fallbackText(item);
  }
  return isError && errorText !== null ? `${head}\n[error] ${errorText}` : head;
}

export function formatTraceTurnItemText(
  item: OrchestrationV2TurnItem,
  fallbackText: (item: OrchestrationV2TurnItem) => string | null,
): string | null {
  return formatTraceTurnItemTextWith(item, fallbackText, toolErrorInfo(item, true));
}

interface SessionViewItemMetadata {
  readonly kind: SessionViewItemKind;
  readonly toolName?: string | null;
  readonly proxyName?: string | null;
  readonly args?: unknown;
  readonly callId?: string | null;
  readonly isError?: boolean | null;
  readonly output?: string | null;
}

interface SessionViewItemMetadataOptions {
  readonly textOffset?: number | undefined;
  readonly maxChars?: number | undefined;
  readonly omitArgs?: boolean | undefined;
}

function sessionViewItemMetadataWith(
  item: OrchestrationV2TurnItem,
  message: OrchestrationV2ConversationMessage | undefined,
  view: SessionViewMode,
  options: SessionViewItemMetadataOptions | undefined,
  { isError, errorText }: ToolErrorInfo,
  unwrappedDynamicTool?: UnwrappedToolCall,
): SessionViewItemMetadata {
  const kind = classifyTurnItemKind(item, message);
  const callId =
    item.type === "subagent" ? item.subagentId : (item.nativeItemRef?.nativeId ?? null);
  const omitArgs =
    options?.omitArgs === true || (view === "activity" && (options?.textOffset ?? 0) > 0);
  const maxArgChars = Math.min(
    options?.maxChars ?? MAX_ARG_UNCLIPPED_CHARS,
    MAX_ARG_UNCLIPPED_CHARS,
  );

  const toolMeta = (
    toolName: string | null,
    getArgs: () => unknown,
    proxyName: string | null = null,
  ): SessionViewItemMetadata => ({
    kind,
    toolName,
    proxyName,
    callId,
    isError,
    ...(omitArgs ? {} : { args: getArgs() }),
    ...(view === "trace" ? { output: isError ? errorText : null } : {}),
  });

  switch (item.type) {
    case "dynamic_tool": {
      const unwrapped =
        unwrappedDynamicTool ??
        (omitArgs
          ? unwrapProxyToolCallRaw(item.toolName, item.input)
          : unwrapProxyToolCall(item.toolName, item.input));
      return toolMeta(
        unwrapped.toolName,
        () => compactValue(unwrapped.args, null, maxArgChars),
        unwrapped.proxyName,
      );
    }
    case "command_execution":
      return toolMeta("command_execution", () => ({
        command: clipArgString(withoutWebhookUrlToken(item.input), maxArgChars),
      }));
    case "file_change":
      return toolMeta("file_change", () => ({
        fileName: withoutWebhookUrlToken(item.fileName),
        ...(item.additions === undefined ? {} : { additions: item.additions }),
        ...(item.deletions === undefined ? {} : { deletions: item.deletions }),
        ...(item.changes === undefined ? {} : { changes: redactSecrets(item.changes) }),
      }));
    case "file_search":
      return toolMeta("file_search", () => ({
        pattern: item.pattern === undefined ? null : withoutWebhookUrlToken(item.pattern),
      }));
    case "web_search":
      return toolMeta("web_search", () => ({
        patterns: (item.patterns ?? []).map(withoutWebhookUrlToken),
      }));
    case "subagent":
      return toolMeta("subagent", () => ({
        prompt: clipArgString(withoutWebhookUrlToken(item.prompt), maxArgChars),
        ...(item.childThreadId === null ? {} : { childThreadId: item.childThreadId }),
        providerInstanceId: item.providerInstanceId,
      }));
    case "error":
      return { kind, isError: true };
    default:
      return { kind };
  }
}

export function sessionViewItemMetadata(
  item: OrchestrationV2TurnItem,
  message: OrchestrationV2ConversationMessage | undefined,
  view: SessionViewMode,
  options?: SessionViewItemMetadataOptions,
): SessionViewItemMetadata {
  return sessionViewItemMetadataWith(
    item,
    message,
    view,
    options,
    toolErrorInfo(item, view === "trace"),
  );
}

export function projectTraceTurnItem(
  item: OrchestrationV2TurnItem,
  message: OrchestrationV2ConversationMessage | undefined,
  fallbackText: (item: OrchestrationV2TurnItem) => string | null,
  options?: SessionViewItemMetadataOptions,
): { readonly text: string | null; readonly meta: SessionViewItemMetadata } {
  const errorInfo = toolErrorInfo(item, true);
  const unwrapped =
    item.type === "dynamic_tool" ? unwrapProxyToolCall(item.toolName, item.input) : undefined;
  return {
    text: formatTraceTurnItemTextWith(item, fallbackText, errorInfo, unwrapped),
    meta: sessionViewItemMetadataWith(item, message, "trace", options, errorInfo, unwrapped),
  };
}
