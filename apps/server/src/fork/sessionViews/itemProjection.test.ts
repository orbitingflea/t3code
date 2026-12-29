import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  classifyTurnItemKind,
  formatTraceTurnItemText,
  projectTraceTurnItem,
  redactSecrets,
  sessionViewItemMetadata,
  unwrapProxyToolCall,
} from "./itemProjection.ts";
import {
  makeSessionViewAppThread,
  makeSessionViewBaseTurnItem as baseTurnItem,
  SESSION_VIEW_TEST_INSTANCE_ID as instanceId,
  SESSION_VIEW_TEST_NOW as now,
} from "./sessionView.testkit.ts";

const environmentId = EnvironmentId.make("env:session-views");

it("unwraps nested proxy tool calls, preserves delegation briefs and heredocs, and formats errors structurally", () => {
  const longBrief = `Brief line: ${"a".repeat(1_200)}`;
  const unwrapped = unwrapProxyToolCall("default_api:call_mcp_tool", {
    ServerName: "t3-code",
    ToolName: "tool_call",
    Arguments: JSON.stringify({
      name: "delegate_task",
      arguments: {
        task: longBrief,
        schedule: { signature: { secret: "top-secret-value" } },
      },
    }),
  });
  assert.strictEqual(unwrapped.toolName, "delegate_task");
  assert.strictEqual(unwrapped.proxyName, "default_api:call_mcp_tool");
  assert.deepStrictEqual(unwrapped.args, {
    task: longBrief,
    schedule: { signature: { secret: "[withheld]" } },
  });

  const threadId = ThreadId.make("thread:sv-unit");
  const runId = RunId.make("run:sv-unit");

  const okCmd: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 1, "item:cmd-ok"),
    type: "command_execution",
    input: "cli post --after m-1 - <<'MSG'\nFull body payload\nMSG",
    output: "Mentioned exit code 1 in prose, but command succeeded.",
    exitCode: 0,
  };
  const okCmdText = formatTraceTurnItemText(okCmd, () => null);
  assert.strictEqual(okCmdText, `$ ${okCmd.input}`);
  const okCmdMeta = sessionViewItemMetadata(okCmd, undefined, "trace");
  assert.strictEqual(okCmdMeta.isError, false);
  assert.strictEqual(okCmdMeta.output, null);

  const failCmd: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 2, "item:cmd-fail"),
    type: "command_execution",
    status: "failed",
    input: "false",
    output: "boom error detail",
    exitCode: 1,
  };
  const failCmdText = formatTraceTurnItemText(failCmd, () => null);
  assert.include(failCmdText ?? "", "[error] exit=1: boom error detail");
  const failCmdMeta = sessionViewItemMetadata(failCmd, undefined, "trace");
  assert.strictEqual(failCmdMeta.isError, true);
  assert.include(failCmdMeta.output ?? "", "exit=1: boom error detail");

  const fileChange: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 3, "item:fc-1"),
    type: "file_change",
    fileName: "src/app.ts",
    additions: 5,
    deletions: 2,
    diffStr: "+very bulky diff content",
  };
  assert.strictEqual(
    formatTraceTurnItemText(fileChange, () => null),
    "src/app.ts (+5 -2)",
  );
  const fileChangeActivityMeta = sessionViewItemMetadata(fileChange, undefined, "activity");
  assert.deepStrictEqual(fileChangeActivityMeta.args, {
    fileName: "src/app.ts",
    additions: 5,
    deletions: 2,
  });
  assert.strictEqual(fileChangeActivityMeta.output, undefined);

  const subagentItem: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 35, "item:sub-1"),
    type: "subagent",
    subagentId: NodeId.make("sub-1"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    childThreadId: ThreadId.make("thread:child-1"),
    providerInstanceId: instanceId,
    prompt: "Check build",
    result: "all green",
  };
  const subagentActivityMeta = sessionViewItemMetadata(subagentItem, undefined, "activity");
  assert.deepStrictEqual(subagentActivityMeta.args, {
    prompt: "Check build",
    childThreadId: ThreadId.make("thread:child-1"),
    providerInstanceId: instanceId,
  });
  assert.strictEqual(subagentActivityMeta.output, undefined);

  const searchItem: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 4, "item:fs-1"),
    type: "file_search",
    pattern: "*.ts",
    results: [{ fileName: "a.ts", preview: "bulky preview" }],
  };
  assert.strictEqual(
    formatTraceTurnItemText(searchItem, () => null),
    "file_search(*.ts)",
  );
  const webSearchWithToken: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 45, "item:ws-1"),
    type: "web_search",
    patterns: ["https://example.invalid/api/hooks/hook-1/secret-token"],
    results: [],
  };
  assert.deepStrictEqual(sessionViewItemMetadata(webSearchWithToken, undefined, "activity").args, {
    patterns: ["https://example.invalid/api/hooks/hook-1/[withheld]"],
  });

  const agentMsg: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 5, "item:agent-msg"),
    type: "user_message",
    messageId: MessageId.make("msg:agent-1"),
    inputIntent: "turn_start",
    text: "Run checks.",
    attachments: [],
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread:parent"),
  };
  assert.strictEqual(classifyTurnItemKind(agentMsg), "agent_message");
});

it.effect(
  "OrchestratorMcpService.readThread serves trace view with unwrapped tool metadata and omitted outputs",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:sv-mcp");
      const runId = RunId.make("run:sv-mcp");
      const longTask = `Delegate task body ${"z".repeat(800)}`;
      const toolRow: OrchestrationV2ThreadProjection["visibleTurnItems"][number] = {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item:proxy-1"),
        item: {
          ...baseTurnItem(threadId, runId, 1, "item:proxy-1"),
          type: "dynamic_tool",
          toolName: "tool_call",
          input: {
            name: "delegate_task",
            arguments: { task: longTask, blob: "x".repeat(800) },
          },
          output: { hugeSuccessBlob: "y".repeat(2_000) },
        },
      };
      const projection = {
        thread: makeSessionViewAppThread({ id: threadId }),
        runs: [],
        visibleTurnItems: [toolRow],
        providerTurns: [],
        runtimeRequests: [],
        messages: [],
        contextTransfers: [],
        subagents: [],
        backgroundJobs: [],
        updatedAt: now,
      } as unknown as ProjectionStore.ServerThreadRecords;

      let activeRow = toolRow;
      const serviceLayer = OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getTimelinePage: () =>
                Effect.succeed({
                  items: [activeRow],
                  totalItems: 1,
                  hasMore: false,
                  hasEarlier: false,
                }),
              getThreadRecords: () => Effect.succeed(projection),
              getProjectThreadRecords: () => Effect.succeed(projection),
              getRunCount: () => Effect.succeed(0),
              getThreadShell: () =>
                Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
            } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks: [] }),
            } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-item-projection-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
            NodeCrypto.layer,
          ),
        ),
      );

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "ns:sv-mcp",
        thread: {
          threadId,
          providerSessionId: "ps:sv-mcp",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      const result = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(scope, {
          threadId,
          view: "trace",
          maxCharsPerItem: 5_000,
        });
      }).pipe(Effect.provide(serviceLayer));

      assert.lengthOf(result.items, 1);
      const item = result.items[0]!;
      assert.strictEqual(item.kind, "tool_call");
      assert.strictEqual(item.toolName, "delegate_task");
      assert.strictEqual(item.proxyName, "tool_call");
      assert.strictEqual(item.isError, false);
      assert.strictEqual(item.output, null);
      assert.include(item.text ?? "", longTask);
      assert.notInclude(item.text ?? "", "hugeSuccessBlob");
      const args = item.args as { readonly task: string; readonly blob: string };
      assert.strictEqual(args.task, longTask);
      assert.include(args.blob, "... [truncated]");

      let argumentReads = 0;
      const oversizedInput: Record<string, unknown> = { name: "delegate_task" };
      Object.defineProperty(oversizedInput, "arguments", {
        enumerable: true,
        get() {
          argumentReads += 1;
          return { task: "p".repeat(6_000), extra: "q".repeat(2_000) };
        },
      });
      activeRow = {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("item:oversized-fit"),
        item: {
          ...baseTurnItem(threadId, runId, 2, "item:oversized-fit"),
          type: "dynamic_tool",
          toolName: "tool_call",
          input: oversizedInput,
          output: { hugeOutput: "r".repeat(60_000) },
        },
      };
      const outsideScope: McpInvocationContext.McpInvocationScope = {
        ...scope,
        thread: undefined,
        client: { sessionId: "session:sv-mcp", label: "reader", access: "read-only" },
      };
      const fitted = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(outsideScope, {
          threadId,
          view: "activity",
          maxCharsPerItem: 50_000,
        });
      }).pipe(Effect.provide(serviceLayer));
      assert.lengthOf(fitted.items, 1);
      const fittedItem = fitted.items[0]!;
      assert.strictEqual(fittedItem.toolName, "delegate_task");
      assert.strictEqual(fittedItem.proxyName, "tool_call");
      assert.isUndefined(fittedItem.args);
      assert.isTrue(fittedItem.textTruncated);
      assert.isBelow(fittedItem.text?.length ?? 0, 50_000);
      assert.isAtMost(argumentReads, 2);
    }),
);

it("unwraps dot, slash, and underscored MCP proxy tool prefixes", () => {
  for (const rawName of ["t3-code.tool_call", "t3-code/tool_call", "mcp__t3_code__tool_call"]) {
    const unwrapped = unwrapProxyToolCall(rawName, {
      name: "delegate_task",
      arguments: { task: "Keep full brief" },
    });
    assert.strictEqual(unwrapped.toolName, "delegate_task");
    assert.strictEqual(unwrapped.proxyName, rawName);
    assert.deepEqual(unwrapped.args, { task: "Keep full brief" });
  }
});

it("redacts webhook tokens in dynamic_tool keys and file_change fields, omits continuation args, and bounds oversized args", () => {
  const threadId = ThreadId.make("thread:sv-redact");
  const runId = RunId.make("run:sv-redact");
  const secretUrl = "https://example.invalid/api/hooks/hook-9/super-secret-token";
  const redactedUrl = "https://example.invalid/api/hooks/hook-9/[withheld]";

  const dynamicWithKeyToken: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 1, "item:dyn-key"),
    type: "dynamic_tool",
    toolName: "custom_tool",
    input: { [secretUrl]: "ok" },
    output: {},
  };
  assert.deepStrictEqual(sessionViewItemMetadata(dynamicWithKeyToken, undefined, "activity").args, {
    [redactedUrl]: "ok",
  });

  const fileChangeWithToken: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 2, "item:fc-token"),
    type: "file_change",
    fileName: `logs/${secretUrl}.txt`,
    changes: [{ path: `nested/${secretUrl}`, operation: "update" }],
  };
  assert.deepStrictEqual(sessionViewItemMetadata(fileChangeWithToken, undefined, "activity").args, {
    fileName: `logs/${redactedUrl}.txt`,
    changes: [{ path: `nested/${redactedUrl}`, operation: "update" }],
  });

  const longCmd: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 3, "item:cmd-long"),
    type: "command_execution",
    input: `echo ${"x".repeat(12_000)}`,
    output: "done",
    exitCode: 0,
  };
  const firstPageMeta = sessionViewItemMetadata(longCmd, undefined, "activity", {
    textOffset: 0,
    maxChars: 500,
  });
  const firstCmdArg = (firstPageMeta.args as { readonly command: string }).command;
  assert.isAtMost(firstCmdArg.length, 520);
  assert.include(firstCmdArg, "... [truncated]");
  const continuationMeta = sessionViewItemMetadata(longCmd, undefined, "activity", {
    textOffset: 500,
    maxChars: 500,
  });
  assert.isUndefined(continuationMeta.args);

  const hugeSubagent: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 4, "item:sub-huge"),
    type: "subagent",
    subagentId: NodeId.make("sub-huge"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    childThreadId: ThreadId.make("thread:child-huge"),
    providerInstanceId: instanceId,
    prompt: "p".repeat(35_000),
    result: "completed result",
  };
  const subMeta = sessionViewItemMetadata(hugeSubagent, undefined, "activity", {
    textOffset: 0,
    maxChars: 20_000,
  });
  const subArgs = subMeta.args as {
    readonly prompt: string;
    readonly childThreadId: string;
    readonly providerInstanceId: string;
  };
  assert.strictEqual(subArgs.childThreadId, "thread:child-huge");
  assert.strictEqual(subArgs.providerInstanceId, instanceId);
  assert.isBelow(Buffer.byteLength(JSON.stringify(subArgs), "utf8"), 10_000);
  assert.include(subArgs.prompt, "... [truncated]");

  const hugeTask = "t".repeat(12_000);
  const hugeDynamicTool: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 5, "item:dyn-huge"),
    type: "dynamic_tool",
    toolName: "delegate_task",
    input: { task: hugeTask },
    output: {},
  };
  assert.include(formatTraceTurnItemText(hugeDynamicTool, () => null) ?? "", hugeTask);
  assert.include(
    (sessionViewItemMetadata(hugeDynamicTool, undefined, "trace").args as { readonly task: string })
      .task,
    "... [truncated]",
  );

  let deep: Record<string, unknown> = {
    url: secretUrl,
    schedule: { signature: { secret: "deep-secret" } },
  };
  for (let i = 0; i < 15_000; i += 1) deep = { nested: deep };
  deep.self = deep;
  let cursor = unwrapProxyToolCall("custom_tool", deep).args as Record<string, unknown>;
  assert.strictEqual(cursor.self, cursor);
  for (let i = 0; i < 15_000; i += 1) cursor = cursor.nested as Record<string, unknown>;
  assert.strictEqual(cursor.url, redactedUrl);
  assert.deepStrictEqual(cursor.schedule, { signature: { secret: "[withheld]" } });

  const cyclicSchedule: Record<string, unknown> = {
    signature: { secret: "cyclic-secret" },
  };
  cyclicSchedule.schedule = cyclicSchedule;
  cyclicSchedule.self = cyclicSchedule;
  const cyclicArgs = unwrapProxyToolCall("custom_tool", {
    alias: cyclicSchedule,
    schedule: cyclicSchedule,
  }).args as Record<string, unknown>;
  const redactedSchedule = cyclicArgs.schedule as Record<string, unknown>;
  const redactedAlias = cyclicArgs.alias as Record<string, unknown>;
  assert.strictEqual(redactedSchedule.schedule, redactedSchedule);
  assert.strictEqual(redactedSchedule.self, redactedSchedule);
  assert.strictEqual(redactedAlias, redactedSchedule);
  assert.strictEqual((redactedSchedule.signature as Record<string, unknown>).secret, "[withheld]");

  const selfSig: Record<string, unknown> = { secret: "self-sig-secret" };
  selfSig.signature = selfSig;
  selfSig.schedule = selfSig;
  const selfSigArgs = unwrapProxyToolCall("custom_tool", selfSig).args as Record<string, unknown>;
  assert.strictEqual(selfSigArgs.secret, "[withheld]");
  assert.strictEqual(selfSigArgs.schedule, selfSigArgs);
  assert.strictEqual(selfSigArgs.signature, selfSigArgs);

  const doubleEncoded = redactSecrets({
    ServerName: "t3-code",
    ToolName: "tool_call",
    Arguments: JSON.stringify({
      name: "schedule_task",
      arguments: JSON.stringify({
        schedule: { type: "webhook", signature: { header: "x-sig", secret: "double-secret" } },
      }),
    }),
    unicodeEscaped: '{"\\u0073chedule":{"\\u0073ignature":{"\\u0073ecret":"unicode-secret"}}}',
    unrelatedJson: '{  "schedule": true, "signature": true, "secret": "not-nested"  }',
  }) as Record<string, unknown>;
  assert.notInclude(String(doubleEncoded.Arguments), "double-secret");
  assert.include(String(doubleEncoded.Arguments), "[withheld]");
  assert.notInclude(String(doubleEncoded.unicodeEscaped), "unicode-secret");
  assert.include(String(doubleEncoded.unicodeEscaped), "[withheld]");
  assert.strictEqual(
    doubleEncoded.unrelatedJson,
    '{  "schedule": true, "signature": true, "secret": "not-nested"  }',
  );

  let wrappedFiveDeep: string = JSON.stringify({
    schedule: { type: "webhook", signature: { header: "x-sig", secret: "five-deep-secret" } },
  });
  for (let i = 0; i < 4; i += 1) {
    wrappedFiveDeep = JSON.stringify({ name: "tool_call", arguments: wrappedFiveDeep });
  }
  const redactedFiveDeep = String(redactSecrets(wrappedFiveDeep));
  assert.notInclude(redactedFiveDeep, "five-deep-secret");
  assert.include(redactedFiveDeep, "[withheld]");

  // OpenCode serializes the schedule union itself as a JSON string.
  const openCodeScheduleItem: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 54, "item:dyn-opencode-schedule"),
    type: "dynamic_tool",
    toolName: "schedule_task",
    input: {
      title: "Webhook task",
      schedule: JSON.stringify({
        type: "webhook",
        signature: { header: "x-sig", secret: "opencode-schedule-secret" },
      }),
    },
    output: {},
  };
  const openCodeActivityMeta = sessionViewItemMetadata(openCodeScheduleItem, undefined, "activity");
  assert.notInclude(JSON.stringify(openCodeActivityMeta.args), "opencode-schedule-secret");
  assert.include(JSON.stringify(openCodeActivityMeta.args), "[withheld]");
  const openCodeTrace = projectTraceTurnItem(openCodeScheduleItem, undefined, () => null);
  assert.notInclude(openCodeTrace.text ?? "", "opencode-schedule-secret");
  assert.include(openCodeTrace.text ?? "", "[withheld]");
  assert.notInclude(JSON.stringify(openCodeTrace.meta.args), "opencode-schedule-secret");
  const doubleEncodedScheduleString = redactSecrets({
    name: "schedule_task",
    arguments: JSON.stringify({
      schedule: JSON.stringify({
        type: "webhook",
        signature: { header: "x-sig", secret: "double-opencode-secret" },
      }),
    }),
  });
  assert.notInclude(JSON.stringify(doubleEncodedScheduleString), "double-opencode-secret");
  assert.include(JSON.stringify(doubleEncodedScheduleString), "[withheld]");

  let omittedArgTouched = false;
  const omittedDynamic: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 55, "item:dyn-omit"),
    type: "dynamic_tool",
    toolName: "tool_call",
    input: {
      name: "delegate_task",
      arguments: {
        get secret() {
          omittedArgTouched = true;
          return "should-not-read";
        },
      },
    },
    output: {},
  };
  const omittedMeta = sessionViewItemMetadata(omittedDynamic, undefined, "activity", {
    textOffset: 500,
    maxChars: 500,
  });
  assert.strictEqual(omittedMeta.toolName, "delegate_task");
  assert.strictEqual(omittedMeta.proxyName, "tool_call");
  assert.isUndefined(omittedMeta.args);
  assert.isFalse(omittedArgTouched);

  const blankErr: OrchestrationV2TurnItem = {
    ...baseTurnItem(threadId, runId, 6, "item:dyn-blank-err"),
    type: "dynamic_tool",
    status: "failed",
    toolName: "custom_tool",
    input: {},
    output: { error: { message: "   " }, content: [{ text: "Fallback failure detail" }] },
  };
  assert.strictEqual(
    sessionViewItemMetadata(blankErr, undefined, "trace").output,
    "Fallback failure detail",
  );
});
