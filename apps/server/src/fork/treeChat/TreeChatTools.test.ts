import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { TREE_CHAT_PANEL_ENV } from "./treeChatCapability.ts";
import { treeChatThreadsOnly } from "./TreeChatMcpAccess.ts";
import * as TreeChatService from "./TreeChatService.ts";

const environmentId = EnvironmentId.make("env-tree-mcp");
const projectId = ProjectId.make("proj-tree-mcp");
const threadId = ThreadId.make("thread-tree-mcp");

const threadScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId,
  requestNamespace: "tree-mcp-token",
  thread: {
    threadId,
    providerSessionId: "session-tree-mcp",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const testMcpClient = McpSchema.McpServerClient.of({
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

function setTreeChatEnv(value: string | undefined): string | undefined {
  const previous = process.env[TREE_CHAT_PANEL_ENV];
  if (value === undefined) delete process.env[TREE_CHAT_PANEL_ENV];
  else process.env[TREE_CHAT_PANEL_ENV] = value;
  return previous;
}

function restoreTreeChatEnv(previous: string | undefined): void {
  if (previous === undefined) delete process.env[TREE_CHAT_PANEL_ENV];
  else process.env[TREE_CHAT_PANEL_ENV] = previous;
}

function withTreeChatEnv<A, E, R>(
  value: string | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => setTreeChatEnv(value)),
    () => effect,
    (previous) => Effect.sync(() => restoreTreeChatEnv(previous)),
  );
}

function makeToolkitLayer(enabled: boolean) {
  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: () =>
      Effect.succeed(
        McpToolAccessTestkit.liveThreadShell(threadId, {
          activeRunId: RunId.make("run-active-1"),
        }),
      ),
    getThreadRecords: () =>
      Effect.succeed({
        thread: { id: threadId, projectId },
        runs: [{ id: RunId.make("run-active-1"), status: "running", ordinal: 2 }],
        turnItems: [],
      } as unknown as Effect.Success<
        ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"]>
      >),
  });

  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const baseServices = Layer.mergeAll(sqliteLayer, threadManagementLayer, NodeCrypto.layer);
  const treeChatLayer = TreeChatService.layerWithOptions({ isEnabled: () => enabled }).pipe(
    Layer.provide(baseServices),
  );

  return McpHttpServer.layerTreeChatToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mergeAll(baseServices, treeChatLayer)),
  );
}

it.effect("hides all four Tree Chat tools via EnabledWhen when T3CODE_TREE_CHAT_PANEL is off", () =>
  withTreeChatEnv(
    undefined,
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const treeTools = mcp.tools.filter(
        ({ tool }) =>
          tool.name === TREE_CHAT_REPLY_TOOL_NAME ||
          tool.name === TREE_CHAT_READ_TOOL_NAME ||
          tool.name === TREE_CHAT_REACT_TOOL_NAME ||
          tool.name === TREE_CHAT_EDIT_TOOL_NAME,
      );
      expect(treeTools).toHaveLength(4);
      for (const entry of treeTools) {
        const enabledWhen = Context.getOrUndefined(entry.annotations, McpSchema.EnabledWhen);
        expect(enabledWhen).toBe(treeChatThreadsOnly);
        expect(
          yield* Effect.sync(() =>
            enabledWhen!({
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            }),
          ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope)),
        ).toBe(false);
      }
    }),
  ).pipe(Effect.provide(makeToolkitLayer(false))),
);

it.effect(
  "enables tree_chat_reply and tree_chat_read when T3CODE_TREE_CHAT_PANEL=1 and supports multiple cards and neighborhood reads",
  () =>
    withTreeChatEnv(
      "1",
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;

        const enabled = yield* Effect.sync(() => treeChatThreadsOnly()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
        );
        expect(enabled).toBe(true);

        const call = (name: string, args: Record<string, unknown>) =>
          mcp
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );

        const rootRes = yield* call(TREE_CHAT_REPLY_TOOL_NAME, {
          text: "Root architecture overview",
        });
        expect(rootRes.isError, JSON.stringify(rootRes)).not.toBe(true);
        const rootData = rootRes.structuredContent as { ok: true; id: string; seq: number };
        expect(rootData.ok).toBe(true);
        expect(rootData.seq).toBe(1);

        const child1Res = yield* call(TREE_CHAT_REPLY_TOOL_NAME, {
          parentId: rootData.id,
          text: "Option 1: Keep SQLite table in fork/",
        });
        const child1Data = child1Res.structuredContent as { ok: true; id: string; seq: number };
        const child2Res = yield* call(TREE_CHAT_REPLY_TOOL_NAME, {
          parentId: rootData.id,
          text: "Option 2: Stream live updates via PubSub",
        });
        const child2Data = child2Res.structuredContent as { ok: true; id: string; seq: number };
        expect(child1Data.seq).toBe(2);
        expect(child2Data.seq).toBe(3);

        const readAll = yield* call(TREE_CHAT_READ_TOOL_NAME, {});
        const allData = readAll.structuredContent as {
          ok: true;
          latestSeq: number;
          nodes: ReadonlyArray<{ id: string; sourceRunId: string | null }>;
        };
        expect(allData.latestSeq).toBe(3);
        expect(allData.nodes).toHaveLength(3);
        expect(allData.nodes[0]?.sourceRunId).toBe("run-active-1");

        const readFocus = yield* call(TREE_CHAT_READ_TOOL_NAME, { nodeId: child1Data.id });
        const focusData = readFocus.structuredContent as {
          ok: true;
          nodes: ReadonlyArray<{ id: string }>;
        };
        expect(focusData.nodes.map((node) => node.id)).toEqual([rootData.id, child1Data.id]);

        // React to a card (default active=true) and remove reaction (active=false).
        const reactAdd = yield* call(TREE_CHAT_REACT_TOOL_NAME, {
          nodeId: rootData.id,
          emoji: "👍",
        });
        expect(reactAdd.isError, JSON.stringify(reactAdd)).not.toBe(true);
        const reactAddData = reactAdd.structuredContent as {
          ok: true;
          id: string;
          reactions: ReadonlyArray<{ actor: string; emoji: string }>;
        };
        expect(reactAddData.reactions).toEqual([
          expect.objectContaining({ actor: "assistant", emoji: "👍" }),
        ]);

        const reactRemove = yield* call(TREE_CHAT_REACT_TOOL_NAME, {
          nodeId: rootData.id,
          emoji: "👍",
          active: false,
        });
        expect(reactRemove.isError, JSON.stringify(reactRemove)).not.toBe(true);
        const reactRemoveData = reactRemove.structuredContent as {
          ok: true;
          reactions: ReadonlyArray<{ actor: string; emoji: string }>;
        };
        expect(reactRemoveData.reactions).toEqual([]);

        // Edit an assistant card in place with updated text and an additional parent link.
        const editRes = yield* call(TREE_CHAT_EDIT_TOOL_NAME, {
          nodeId: child2Data.id,
          text: "Option 2 (consolidated): Stream live updates via PubSub",
          addParentIds: [child1Data.id],
        });
        expect(editRes.isError, JSON.stringify(editRes)).not.toBe(true);
        const editData = editRes.structuredContent as {
          ok: true;
          id: string;
          parents: ReadonlyArray<string>;
        };
        expect(editData.parents).toEqual([rootData.id, child1Data.id]);

        // Reject cyclic parent link cleanly.
        const cycleRes = yield* call(TREE_CHAT_EDIT_TOOL_NAME, {
          nodeId: rootData.id,
          addParentIds: [child2Data.id],
        });
        expect(cycleRes.isError).toBe(true);
      }),
    ).pipe(Effect.provide(makeToolkitLayer(true))),
);
