// An eval script, not server code: it drives the agent CLIs directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import {
  t3AcpPromptWithInstructions,
  t3OrchestrationInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

export interface Conversation {
  readonly model: string;
  readonly cwd: string;
  readonly mcpUrl: string;
  /** Aborting it stops the CLI, whether or not the conversation has started. */
  readonly signal: AbortSignal;
}

/** What the CLI says the conversation has used so far. Each reports dollars, tokens or neither. */
export interface Usage {
  readonly dollars?: number;
  readonly tokens?: number;
}

/** One thread with an agent. Each prompt resolves with every assistant message of its turn. */
export interface Agent {
  readonly prompt: (text: string) => Promise<ReadonlyArray<string>>;
  readonly usage: () => Usage;
}

type Json = Record<string, any>;

const TIMEOUT_MS = 15 * 60 * 1000;
const EFFORT = "high";

/** Starts a CLI that exchanges JSON lines until its conversation is aborted. */
const start = (
  command: string,
  args: ReadonlyArray<string>,
  { cwd, signal }: Conversation,
  onLine: (line: Json) => void,
) => {
  const child = NodeChildProcess.spawn(command, args, {
    cwd,
    env: { ...process.env, AGENTKIT_AUTOMATED: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
    signal,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-2000)));
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("{")) onLine(JSON.parse(line) as Json);
  });
  const ended = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`${command} exited with ${code}: ${stderr}`)));
  });
  ended.catch(() => {});
  return {
    send: (line: Json) => child.stdin.write(`${JSON.stringify(line)}\n`),
    /** Fails when the CLI exits before `reply`. */
    wait: <A>(reply: Promise<A>) => Promise.race([reply, ended]),
  };
};

const startRpc = (
  command: string,
  args: ReadonlyArray<string>,
  conversation: Conversation,
  onNotification: (method: string, params: Json) => void,
) => {
  const replies = new Map<number, (line: Json) => void>();
  let nextId = 1;
  const cli = start(command, args, conversation, (line) => {
    if (line.method === undefined) replies.get(line.id)?.(line);
    else if (line.id === undefined) onNotification(line.method, line.params);
    else {
      cli.send({
        jsonrpc: "2.0",
        id: line.id,
        error: { code: -32601, message: "Not supported" },
      });
    }
  });
  const request = async (method: string, params: Json) => {
    const id = nextId++;
    const reply = new Promise<Json>((resolve) => replies.set(id, resolve));
    cli.send({ jsonrpc: "2.0", id, method, params });
    const line = await cli.wait(reply);
    if (line.error) throw new Error(`${method}: ${JSON.stringify(line.error)}`);
    return line.result as Json;
  };
  return { ...cli, request };
};

const startAntigravity = async (conversation: Conversation): Promise<Agent> => {
  const { model, cwd, mcpUrl } = conversation;
  let messages: Array<string> = [];
  let inMessage = false;
  const cli = startRpc(
    "agy",
    ["acp", "--dangerously-skip-permissions", "--include-default-customizations=false"],
    conversation,
    (method, params) => {
      if (method !== "session/update") return;
      const { update } = params;
      if (update.sessionUpdate === "tool_call") inMessage = false;
      else if (update.sessionUpdate === "agent_message_chunk") {
        const text = update.content.text ?? "";
        if (inMessage) messages.push(messages.pop() + text);
        else messages.push(text);
        inMessage = true;
      }
    },
  );
  await cli.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await cli.request("session/new", {
    cwd,
    mcpServers: [{ type: "http", name: "t3-code", url: mcpUrl, headers: [] }],
    _meta: {
      antigravity: {
        systemPrompt: { append: PULL_REQUEST_LINKING_INSTRUCTIONS },
        eagerMcpServers: ["t3-code"],
      },
    },
  });
  await cli.request("session/set_config_option", { sessionId, configId: "model", value: model });
  const state = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasDeviceTools: false,
    hasBrowserTools: false,
  } as const;
  let previousState: typeof state | undefined;
  return {
    prompt: async (text) => {
      messages = [];
      inMessage = false;
      const prompt = t3AcpPromptWithInstructions({
        prompt: text,
        state,
        provider: "antigravity",
        ...(previousState ? { previousState } : {}),
      });
      previousState = state;
      const { stopReason } = await cli.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      if (stopReason !== "end_turn") throw new Error(`The turn stopped early: ${stopReason}`);
      return messages;
    },
    usage: () => ({}),
  };
};

const startCodex = async (conversation: Conversation): Promise<Agent> => {
  const { model, cwd, mcpUrl } = conversation;
  let messages: Array<string> = [];
  const tokens = new Map<string, number>();
  let endTurn = (_turn: Json) => {};
  let threadId: string | undefined;
  const cli = startRpc("codex", ["app-server"], conversation, (method, params) => {
    // The connection also carries the threads of the agent's own subagents.
    if (method === "thread/tokenUsage/updated") {
      tokens.set(params.threadId, params.tokenUsage.total.totalTokens);
    }
    if (params.threadId !== threadId) return;
    if (method === "turn/completed") endTurn(params.turn);
    else if (method === "item/completed" && params.item.type === "agentMessage") {
      messages.push(params.item.text);
    }
  });
  await cli.request("initialize", { clientInfo: { name: "t3-code", version: "1.0.0" } });
  cli.send({ jsonrpc: "2.0", method: "initialized" });
  const { thread } = await cli.request("thread/start", {
    model,
    cwd,
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    developerInstructions: t3OrchestrationInstructions("codex"),
    config: { model_reasoning_effort: EFFORT, "mcp_servers.t3-code.url": mcpUrl },
  });
  threadId = thread.id;
  return {
    prompt: async (text) => {
      messages = [];
      const ended = new Promise<Json>((resolve) => (endTurn = resolve));
      await cli.request("turn/start", { threadId, input: [{ type: "text", text }] });
      const turn = await cli.wait(ended);
      if (turn.status !== "completed") throw new Error(JSON.stringify(turn.error ?? turn.status));
      return messages;
    },
    usage: () => ({ tokens: [...tokens.values()].reduce((sum, used) => sum + used, 0) }),
  };
};

const claudeResultError = (result: Json): string | undefined => {
  const terminalReason =
    typeof result.terminal_reason === "string" &&
    result.terminal_reason.length > 0 &&
    result.terminal_reason !== "completed"
      ? result.terminal_reason
      : undefined;
  const errorSubtype =
    typeof result.subtype === "string" && result.subtype.length > 0 && result.subtype !== "success"
      ? result.subtype
      : undefined;
  if (!result.is_error && !terminalReason && !errorSubtype) return undefined;
  const errors = Array.isArray(result.errors)
    ? result.errors
        .filter((error): error is string => typeof error === "string")
        .map((error) => error.trim())
        .filter(Boolean)
    : [];
  const visibleErrors = errors.filter((error) => !error.startsWith("[ede_diagnostic]"));
  const detail =
    (typeof result.result === "string" ? result.result.trim() : "") ||
    (visibleErrors.length > 0 ? visibleErrors : errors).join("\n");
  const summary = [terminalReason ?? errorSubtype, detail].filter(Boolean).join(": ");
  return summary ? `The turn failed: ${summary}` : "The turn failed";
};

const startClaude = async (conversation: Conversation): Promise<Agent> => {
  const { model, mcpUrl } = conversation;
  let messages: Array<string> = [];
  let dollars = 0;
  let endTurn = (_result: Json) => {};
  const cli = start(
    "claude",
    [
      "--print",
      "--verbose",
      "--input-format=stream-json",
      "--output-format=stream-json",
      `--model=${model}`,
      `--effort=${EFFORT}`,
      "--setting-sources=project",
      "--dangerously-skip-permissions",
      "--strict-mcp-config",
      `--mcp-config=${JSON.stringify({ mcpServers: { "t3-code": { type: "http", url: mcpUrl } } })}`,
      `--append-system-prompt=${t3OrchestrationInstructions("claudeAgent")}`,
    ],
    conversation,
    (event) => {
      if (event.type === "result") endTurn(event);
      if (event.type !== "assistant") return;
      for (const block of event.message.content) {
        if (block.type === "text") messages.push(block.text);
      }
    },
  );
  return {
    prompt: async (text) => {
      messages = [];
      const ended = new Promise<Json>((resolve) => (endTurn = resolve));
      cli.send({ type: "user", message: { role: "user", content: text } });
      const result = await cli.wait(ended);
      dollars = result.total_cost_usd;
      // An interrupted turn, error subtype, or API failure can carry `is_error: false`.
      const error = claudeResultError(result);
      if (error) throw new Error(error);
      return messages;
    },
    usage: () => ({ dollars }),
  };
};

/** The model ids T3 Code uses. Antigravity's CLI takes the reasoning effort inside the id. */
export const models: Record<string, (conversation: Conversation) => Promise<Agent>> = {
  "gemini-4-neon": (input) => startAntigravity({ ...input, model: `${input.model}-${EFFORT}` }),
  "gemini-helium": (input) => startAntigravity({ ...input, model: `${input.model}-${EFFORT}` }),
  "gpt-6.3-astra": startCodex,
  "claude-opus-5-6": startClaude,
};
