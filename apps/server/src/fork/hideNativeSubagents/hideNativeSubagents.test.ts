import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the Claude Agent SDK's spawn hook takes a process with Node streams
import * as NodeStream from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NO_NATIVE_SUBAGENT_TOOL_LINE } from "@t3tools/provider-core/server/fork/nativeSubagents";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CodexAdapter from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { buildCodexAdditionalContext } from "../../provider/CodexDeveloperInstructions.ts";

// Answers each control request with success and exits when its stdin ends.
const fakeClaudeCli = () => {
  const spawns: Array<SpawnOptions> = [];
  const spawn = (options: SpawnOptions): SpawnedProcess => {
    spawns.push(options);
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stdin,
      stdout,
      killed: false,
      exitCode: null as number | null,
      kill: () => {
        stdout.end();
        child.emit("exit", null, "SIGTERM");
        return true;
      },
    });
    let pending = "";
    stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (frame.type !== "control_request") continue;
        const response = {
          subtype: "success",
          request_id: frame.request_id,
          response:
            frame.request.subtype === "mcp_set_servers"
              ? { added: [], removed: [], errors: {} }
              : {},
        };
        stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
      }
    });
    stdin.on("end", () => {
      stdout.end();
      child.emit("exit", 0, null);
    });
    return child;
  };
  return { spawn, spawns };
};

const claudeOptions = (disallowedTools?: ReadonlyArray<string>) =>
  ClaudeAdapter.makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
      model: "claude-sonnet-4-6",
    },
    nativeThreadId: "native-thread-hidden-subagents",
    resume: false,
    cwd: null,
    environment: { PATH: "/usr/bin" },
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    ...(disallowedTools === undefined ? {} : { disallowedTools }),
  });

it.effect("starts the Claude CLI without its subagent and workflow tools", () =>
  Effect.gen(function* () {
    const cli = fakeClaudeCli();
    const runner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
    const session = yield* runner.open({
      threadId: ThreadId.make("thread-hidden-subagents"),
      providerSessionId: ProviderSessionId.make("provider-session-hidden-subagents"),
      options: {
        ...claudeOptions(["WebSearch"]),
        pathToClaudeCodeExecutable: "/opt/claude/cli.js",
        spawnClaudeCodeProcess: cli.spawn,
      },
    });
    yield* session.close;
    const spawned = cli.spawns[0];
    assert.include(
      spawned?.args ?? [],
      "--disallowedTools=Agent,Workflow,SendMessage,ListAgents,WebSearch",
    );
    assert.equal(spawned?.env.CLAUDE_CODE_DISABLE_WORKFLOWS, "1");
  }).pipe(
    Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
    Effect.provideService(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it("tells a Claude session to start every subagent with delegate_task", () => {
  const { systemPrompt } = claudeOptions();
  const append =
    typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
  assert.include(append, NO_NATIVE_SUBAGENT_TOOL_LINE);
  assert.notInclude(append, "`Agent`");
});

it("starts every Codex thread with its subagent tools turned off", () => {
  assert.deepInclude(CodexAdapter.CODEX_THREAD_CONFIG, {
    "agents.enabled": false,
    "features.multi_agent_v2": false,
  });
});

it("tells a Codex session to start every subagent with delegate_task", () => {
  const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
    .filter(([key]) => key.startsWith("t3_code_orchestration_"))
    .map(([, entry]) => entry.value)
    .join("\n");

  assert.include(orchestration, NO_NATIVE_SUBAGENT_TOOL_LINE);
  assert.notInclude(orchestration, "spawn_agent");
  assert.include(
    orchestration,
    "Reviews and re-checks: a new `delegate_task` by default, with original brief, prior findings and objections.",
  );
  assert.include(orchestration, "`t3_thread_send` to the delegate's thread");
  assert.notInclude(orchestration, "inheritedOptions");
  assert.notInclude(orchestration, "Prefer native");
  assert.notInclude(orchestration, "acp-mcp-call");
});
