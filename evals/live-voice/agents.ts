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
}

export interface Message {
  text: string;
  /** When the message arrived, from `performance.now()`. */
  readonly at: number;
}

/** One thread with an agent. Each prompt resolves with every assistant message of its turn. */
export interface Agent {
  readonly prompt: (text: string) => Promise<ReadonlyArray<Message>>;
  readonly close: () => void;
}

type Json = Record<string, any>;

const TIMEOUT_MS = 15 * 60 * 1000;
const EFFORT = "high";

const message = (text: string): Message => ({ text, at: performance.now() });

/** Starts a CLI that exchanges JSON lines until it is closed. */
const start = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  onLine: (line: Json) => void,
) => {
  const child = NodeChildProcess.spawn(command, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: TIMEOUT_MS,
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
    close: () => void child.kill(),
  };
};

const startRpc = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  onNotification: (method: string, params: Json) => void,
) => {
  const replies = new Map<number, (line: Json) => void>();
  let nextId = 1;
  const cli = start(command, args, cwd, (line) => {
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

const startAntigravity = async ({ model, cwd, mcpUrl }: Conversation): Promise<Agent> => {
  let messages: Array<Message> = [];
  let inMessage = false;
  const cli = startRpc(
    "agy",
    ["acp", "--dangerously-skip-permissions", "--include-default-customizations=false"],
    cwd,
    (method, params) => {
      if (method !== "session/update") return;
      const { update } = params;
      if (update.sessionUpdate === "tool_call") inMessage = false;
      else if (update.sessionUpdate === "agent_message_chunk") {
        if (!inMessage) messages.push(message(""));
        inMessage = true;
        messages.at(-1)!.text += update.content.text ?? "";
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
    close: cli.close,
  };
};

const startCodex = async ({ model, cwd, mcpUrl }: Conversation): Promise<Agent> => {
  let messages: Array<Message> = [];
  let endTurn = (_turn: Json) => {};
  const cli = startRpc("codex", ["app-server"], cwd, (method, params) => {
    if (method === "turn/completed") endTurn(params.turn);
    else if (method === "item/completed" && params.item.type === "agentMessage") {
      messages.push(message(params.item.text));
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
  return {
    prompt: async (text) => {
      messages = [];
      const ended = new Promise<Json>((resolve) => (endTurn = resolve));
      await cli.request("turn/start", { threadId: thread.id, input: [{ type: "text", text }] });
      const turn = await cli.wait(ended);
      if (turn.status !== "completed") throw new Error(JSON.stringify(turn.error ?? turn.status));
      return messages;
    },
    close: cli.close,
  };
};

const startClaude = async ({ model, cwd, mcpUrl }: Conversation): Promise<Agent> => {
  let messages: Array<Message> = [];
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
    cwd,
    (event) => {
      if (event.type === "result") endTurn(event);
      if (event.type !== "assistant") return;
      for (const block of event.message.content) {
        if (block.type === "text") messages.push(message(block.text));
      }
    },
  );
  return {
    prompt: async (text) => {
      messages = [];
      const ended = new Promise<Json>((resolve) => (endTurn = resolve));
      cli.send({ type: "user", message: { role: "user", content: text } });
      const result = await cli.wait(ended);
      if (result.is_error) throw new Error(String(result.result));
      return messages;
    },
    close: cli.close,
  };
};

/** The model ids T3 Code uses. Antigravity's CLI takes the reasoning effort inside the id. */
export const models: Record<string, (conversation: Conversation) => Promise<Agent>> = {
  "gemini-4-neon": (input) => startAntigravity({ ...input, model: `${input.model}-${EFFORT}` }),
  "gemini-helium": (input) => startAntigravity({ ...input, model: `${input.model}-${EFFORT}` }),
  "gpt-6.3-astra": startCodex,
  "claude-opus-5-6": startClaude,
};
