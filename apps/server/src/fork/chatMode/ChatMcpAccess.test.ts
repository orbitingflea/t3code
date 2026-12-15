import { assert, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  isDelegatedAppThread,
  OrchestratorMcpCreateThreadsInput,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  chatThreadsOnly,
  classicThreadsOnly,
  refuseSendToUserForThread,
  resolveAgentTopLevelThreadChat,
} from "./ChatMcpAccess.ts";

const environmentId = EnvironmentId.make("env-chat-mcp-access");
const instanceId = ProviderInstanceId.make("codex");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
  getClient: Effect.die("Not used in unit test."),
});

it("resolveAgentTopLevelThreadChat defaults top-level launches to Chat mode and excludes delegated/workflow threads", () => {
  assert.deepEqual(resolveAgentTopLevelThreadChat({}), { chat: true });
  assert.deepEqual(resolveAgentTopLevelThreadChat({ chat: true }), { chat: true });
  assert.deepEqual(resolveAgentTopLevelThreadChat({ chat: false }), { chat: false });
  assert.deepEqual(
    resolveAgentTopLevelThreadChat({
      delegatedFrom: { environmentId, threadId: ThreadId.make("thread:parent"), title: "Parent" },
    }),
    {},
  );
  assert.deepEqual(
    resolveAgentTopLevelThreadChat({
      chat: true,
      delegatedFrom: { environmentId, threadId: ThreadId.make("thread:parent"), title: "Parent" },
    }),
    {},
  );
  assert.deepEqual(
    resolveAgentTopLevelThreadChat({
      workflowRun: { environmentId, runId: "wf-run-1", workflow: "deploy", step: "step-1" },
    }),
    {},
  );
  assert.deepEqual(
    resolveAgentTopLevelThreadChat({
      chat: true,
      workflowRun: { environmentId, runId: "wf-run-1", workflow: "deploy", step: "step-1" },
    }),
    { chat: true },
  );
});

it("OrchestratorMcpCreateThreadsInput accepts optional chat boolean per thread", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsInput);
  const parsed = decode({
    threads: [
      { title: "Default Chat" },
      { title: "Explicit Classic", chat: false },
      { title: "Explicit Chat", chat: true },
    ],
  });
  assert.equal(parsed.threads[0]?.chat, undefined);
  assert.equal(parsed.threads[1]?.chat, false);
  assert.equal(parsed.threads[2]?.chat, true);
});

it.effect(
  "gates classicThreadsOnly, chatThreadsOnly, and send_to_user by thread mode and delegation",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threadId = ThreadId.make("thread:access-check");
      const classicScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "ns:classic",
        thread: {
          threadId,
          providerSessionId: "session:classic",
          providerInstanceId: instanceId,
          subagent: false,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
        chatThread: false,
      };
      const chatScope: McpInvocationContext.McpThreadInvocationScope = {
        ...classicScope,
        requestNamespace: "ns:chat",
        chatThread: true,
      };
      const subagentScope: McpInvocationContext.McpThreadInvocationScope = {
        ...classicScope,
        requestNamespace: "ns:subagent",
        thread: { ...classicScope.thread, subagent: true },
        chatThread: false,
      };
      const outsideScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "ns:outside",
        thread: undefined,
        client: { sessionId: "cli-1", label: "CLI", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const checkGuard = (guard: () => boolean, scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(guard).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      assert.isTrue(yield* checkGuard(classicThreadsOnly, classicScope));
      assert.isFalse(yield* checkGuard(classicThreadsOnly, chatScope));
      assert.isFalse(yield* checkGuard(classicThreadsOnly, subagentScope));
      assert.isFalse(yield* checkGuard(classicThreadsOnly, outsideScope));

      assert.isFalse(yield* checkGuard(chatThreadsOnly, classicScope));
      assert.isTrue(yield* checkGuard(chatThreadsOnly, chatScope));
      assert.isFalse(yield* checkGuard(chatThreadsOnly, subagentScope));
      assert.isFalse(yield* checkGuard(chatThreadsOnly, outsideScope));

      yield* refuseSendToUserForThread().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, classicScope),
      );
      const subagentRefusal = yield* refuseSendToUserForThread().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, subagentScope),
        Effect.flip,
      );
      assert.equal(subagentRefusal.code, "invalid_request");

      const okResult = yield* server
        .callTool({ name: "send_to_user", arguments: { message: "Classic visible" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, classicScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(okResult.isError).not.toBe(true);

      const subagentBlocked = yield* server
        .callTool({ name: "send_to_user", arguments: { message: "Blocked for subagent" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, subagentScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.flip,
        );
      expect(subagentBlocked).toMatchObject({ _tag: "InvalidParams" });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerMessageToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        ),
      ),
    ),
);

it("suppresses Claude send_to_user prompt instructions for local and remote delegated threads", () => {
  const localSubagent = {
    lineage: {
      parentThreadId: ThreadId.make("thread:parent"),
      relationshipToParent: "subagent" as const,
      rootThreadId: ThreadId.make("thread:parent"),
    },
  };
  const remoteSubagent = {
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread:remote-child"),
    },
    delegatedFrom: {
      environmentId,
      threadId: ThreadId.make("thread:remote-parent"),
      title: "Remote Parent",
    },
  };
  assert.isTrue(isDelegatedAppThread(localSubagent));
  assert.isTrue(isDelegatedAppThread(remoteSubagent));

  for (const thread of [localSubagent, remoteSubagent]) {
    const delegated = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "claude-delegated-prompt",
      resume: false,
      cwd: "/repo",
      ...(isDelegatedAppThread(thread) ? { delegated: true } : {}),
      mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    });
    const append =
      typeof delegated.systemPrompt === "object" && "append" in delegated.systemPrompt
        ? delegated.systemPrompt.append
        : "";
    assert.notInclude(append, "Text the user must read mid-turn");
    assert.notInclude(append, "send_to_user");
    assert.notInclude(append, "<t3_chat_mode>");
  }

  const classic = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "claude-classic-prompt",
    resume: false,
    cwd: "/repo",
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  const classicAppend =
    typeof classic.systemPrompt === "object" && "append" in classic.systemPrompt
      ? classic.systemPrompt.append
      : "";
  assert.include(classicAppend, "Text the user must read mid-turn");
  assert.include(classicAppend, "send_to_user");
});
