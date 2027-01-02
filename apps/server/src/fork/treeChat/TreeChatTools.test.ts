import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  TREE_CHAT_CONSOLIDATE_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_EXPAND_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
  TREE_CHAT_OUTLINE_TOOL_NAME,
  TREE_CHAT_REACT_TOOL_NAME,
  TREE_CHAT_READ_TOOL_NAME,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import { TREE_CHAT_DIRECT_TOOLS } from "@t3tools/provider-core/server/fork/directTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";

import { makeThread } from "../../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { emptyProjection } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { KnownWorkspaces } from "../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { TREE_CHAT_PANEL_ENV, treeChatPanelCapabilities } from "./treeChatCapability.ts";
import { CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS, treeChatThreadsOnly } from "./TreeChatMcpAccess.ts";
import * as TreeChatService from "./TreeChatService.ts";
import { ensureTreeChatSchema } from "./TreeChatStore.ts";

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

function makeToolkitLayer(
  enabled: boolean,
  project = "/tmp/t3-tree-mcp-test",
  worktreePath: string | null = null,
) {
  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: RunId.make("run-active-1") }),
    projectId,
    worktreePath,
  };
  const records = emptyProjection({
    payload: makeThread(threadId, shell.createdAt, { projectId, worktreePath }),
    occurredAt: shell.createdAt,
  });
  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(shell),
    getThreadRecords: () => Effect.succeed({ ...records, backgroundJobs: [] }),
    dispatchToThread: (input) =>
      Effect.succeed({
        dispatch: { sequence: 1, storedEvents: [] },
        mode: input.mode,
      }),
  });

  const sqliteLayer = Layer.effectDiscard(
    Effect.flatMap(SqlClient.SqlClient, ensureTreeChatSchema),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  const baseServices = Layer.mergeAll(
    sqliteLayer,
    Layer.mock(ProjectService)({
      getById: (id) =>
        Effect.succeedSome({
          id,
          title: id,
          workspaceRoot: project,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        }),
    }),
    threadManagementLayer,
    Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
      getByCommandId: () => Effect.succeedNone,
      prepareCommit: () => {
        throw new Error("unused in test");
      },
    }),
    ServerConfig.layerTest(project, { prefix: "t3-tree-mcp-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
    NodeCrypto.layer,
    NodeServices.layer,
  );
  const files = WorkspaceFileSystem.layer.pipe(
    Layer.provide(Layer.mock(KnownWorkspaces)({ assertContains: () => Effect.void })),
    Layer.provide(WorkspaceEntries.layer),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(baseServices),
  );
  const treeChatLayer = TreeChatService.layerWithOptions({ isEnabled: () => enabled }).pipe(
    Layer.provide(baseServices),
  );

  return Layer.mergeAll(
    NodeServices.layer,
    treeChatLayer,
    McpHttpServer.layerTreeChatToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.mergeAll(baseServices, treeChatLayer, files)),
    ),
  );
}

it.effect(
  "hides all nine Tree Chat tools via EnabledWhen when T3CODE_TREE_CHAT_PANEL is explicitly off",
  () =>
    withTreeChatEnv(
      "0",
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const expectedNames = new Set<string>(TREE_CHAT_DIRECT_TOOLS);
        const treeTools = mcp.tools.filter(({ tool }) => expectedNames.has(tool.name));
        expect(treeTools).toHaveLength(9);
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
        const exportTool = treeTools.find(({ tool }) => tool.name === TREE_CHAT_EXPORT_TOOL_NAME);
        expect(exportTool).toBeDefined();
        expect(Context.get(exportTool!.annotations, Tool.Readonly)).toBe(false);
        expect(Context.get(exportTool!.annotations, Tool.Destructive)).toBe(true);
        expect(Context.get(exportTool!.annotations, Tool.Idempotent)).toBe(false);

        const editTool = treeTools.find(({ tool }) => tool.name === TREE_CHAT_EDIT_TOOL_NAME);
        expect(editTool).toBeDefined();
        expect(Context.get(editTool!.annotations, Tool.Readonly)).toBe(false);
        expect(Context.get(editTool!.annotations, Tool.Destructive)).toBe(true);

        const deleteTool = treeTools.find(({ tool }) => tool.name === TREE_CHAT_DELETE_TOOL_NAME);
        expect(deleteTool).toBeDefined();
        expect(Context.get(deleteTool!.annotations, Tool.Readonly)).toBe(false);
        expect(Context.get(deleteTool!.annotations, Tool.Destructive)).toBe(true);

        expect(CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS).not.toContain(
          `mcp__t3-code__${TREE_CHAT_EDIT_TOOL_NAME}`,
        );
        expect(CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS).not.toContain(
          `mcp__t3-code__${TREE_CHAT_DELETE_TOOL_NAME}`,
        );
        expect(CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS).not.toContain(
          `mcp__t3-code__${TREE_CHAT_EXPORT_TOOL_NAME}`,
        );

        for (const disabledValue of ["0", "false", "no", "off", "n", " OFF "]) {
          const capsOff = yield* treeChatPanelCapabilities().pipe(
            Effect.provideService(HostProcess.Environment, {
              [TREE_CHAT_PANEL_ENV]: disabledValue,
            }),
          );
          expect(capsOff).toEqual({});
        }
      }),
    ).pipe(Effect.provide(makeToolkitLayer(false))),
);

it.effect(
  "enables Tree Chat by default when T3CODE_TREE_CHAT_PANEL is unset and supports multiple cards and neighborhood reads",
  () =>
    withTreeChatEnv(
      undefined,
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;

        const enabled = yield* Effect.sync(() => treeChatThreadsOnly()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
        );
        expect(enabled).toBe(true);
        const capsDefault = yield* treeChatPanelCapabilities().pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(capsDefault).toEqual({ treeChatPanel: true });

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
        expect(
          (yield* call(TREE_CHAT_READ_TOOL_NAME, { nodeId: rootData.id, afterSeq: 0 })).isError,
        ).toBe(true);
        expect(
          (yield* call(TREE_CHAT_OUTLINE_TOOL_NAME, {
            branchRootId: rootData.id,
            viewportOnly: true,
          })).isError,
        ).toBe(true);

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

        // Edit an assistant card in place with updated text, quote, and parent links.
        const editRes = yield* call(TREE_CHAT_EDIT_TOOL_NAME, {
          nodeId: child2Data.id,
          text: "Option 2 (consolidated): Stream live updates via PubSub",
          quote: "Keep SQLite table",
          addParentIds: [child1Data.id],
        });
        expect(editRes.isError, JSON.stringify(editRes)).not.toBe(true);
        const editData = editRes.structuredContent as {
          ok: true;
          id: string;
          role: string;
          parents: ReadonlyArray<string>;
          quote: string | null;
        };
        expect(editData.role).toBe("assistant");
        expect(editData.parents).toEqual([rootData.id, child1Data.id]);
        expect(editData.quote).toBe("Keep SQLite table");

        // Remove parent link and clear quote on assistant card.
        const unlinkRes = yield* call(TREE_CHAT_EDIT_TOOL_NAME, {
          nodeId: child2Data.id,
          quote: "",
          removeParentIds: [rootData.id],
        });
        expect(unlinkRes.isError, JSON.stringify(unlinkRes)).not.toBe(true);
        const unlinkData = unlinkRes.structuredContent as {
          ok: true;
          parents: ReadonlyArray<string>;
          quote: string | null;
        };
        expect(unlinkData.parents).toEqual([child1Data.id]);
        expect(unlinkData.quote).toBeNull();

        // Agent can edit a user card (text, quote, parentIds including promoting to root []).
        const treeChat = yield* TreeChatService.TreeChatService;
        const userCard = yield* treeChat.postUserNode({
          threadId,
          parentIds: [TreeNodeId.make(child1Data.id)],
          text: "User note under option 1",
          quote: "SQLite table",
          clientRequestId: "mcp-user-1",
        });

        const editUserRes = yield* call(TREE_CHAT_EDIT_TOOL_NAME, {
          nodeId: userCard.node.id,
          text: "Refined user note promoted to root",
          quote: null,
          parentIds: [],
        });
        expect(editUserRes.isError, JSON.stringify(editUserRes)).not.toBe(true);
        const editUserData = editUserRes.structuredContent as {
          ok: true;
          role: string;
          parents: ReadonlyArray<string>;
          quote: string | null;
        };
        expect(editUserData.role).toBe("user");
        expect(editUserData.parents).toEqual([]);
        expect(editUserData.quote).toBeNull();

        // Delete middle card `child1` (default splice): `child2` splices to `rootData`.
        const deleteSpliceRes = yield* call(TREE_CHAT_DELETE_TOOL_NAME, {
          nodeId: child1Data.id,
        });
        expect(deleteSpliceRes.isError, JSON.stringify(deleteSpliceRes)).not.toBe(true);
        const deleteSpliceData = deleteSpliceRes.structuredContent as {
          ok: true;
          deletedIds: ReadonlyArray<string>;
          updatedNodes: ReadonlyArray<{ id: string; parents: ReadonlyArray<string> }>;
          latestSeq: number;
        };
        expect(deleteSpliceData.deletedIds).toEqual([child1Data.id]);
        expect(deleteSpliceData.updatedNodes).toEqual([
          { id: child2Data.id, parents: [rootData.id] },
        ]);
        // seq 1..3 (3 assistant replies) + seq 4..5 (2 content edits) + seq 6 (user card) + seq 7 (edit user card) + seq 8 (splice delete)
        expect(deleteSpliceData.latestSeq).toBe(8);

        // Cascade delete `rootData`: removes `rootData` and exclusive child `child2`, leaves root `userCard`.
        const deleteCascadeRes = yield* call(TREE_CHAT_DELETE_TOOL_NAME, {
          nodeIds: [rootData.id],
          cascade: true,
        });
        expect(deleteCascadeRes.isError, JSON.stringify(deleteCascadeRes)).not.toBe(true);
        const deleteCascadeData = deleteCascadeRes.structuredContent as {
          ok: true;
          deletedIds: ReadonlyArray<string>;
          latestSeq: number;
        };
        expect(deleteCascadeData.deletedIds).toEqual([rootData.id, child2Data.id]);
        expect(deleteCascadeData.latestSeq).toBe(9);

        // Reject delete with neither nodeId nor nodeIds.
        const emptyDeleteRes = yield* call(TREE_CHAT_DELETE_TOOL_NAME, {});
        expect(emptyDeleteRes.isError).toBe(true);

        const afterDeleteRead = yield* call(TREE_CHAT_READ_TOOL_NAME, {});
        const afterDeleteData = afterDeleteRead.structuredContent as {
          ok: true;
          latestSeq: number;
          nodes: ReadonlyArray<{ id: string }>;
        };
        expect(afterDeleteData.latestSeq).toBe(9);
        expect(afterDeleteData.nodes.map((node) => node.id)).toEqual([userCard.node.id]);
      }),
    ).pipe(Effect.provide(makeToolkitLayer(true))),
);

it.effect(
  "supports on-demand ordered outline with viewport awareness, lossless consolidate/expand, and two-file mechanical export",
  () =>
    withWorkspace((project) =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const treeChat = yield* TreeChatService.TreeChatService;
        const callOk = <T>(name: string, args: Record<string, unknown>) =>
          mcp.callTool({ name, arguments: args }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            Effect.map((r) => {
              expect(r.isError, JSON.stringify(r)).not.toBe(true);
              return r.structuredContent as T;
            }),
          );
        const post = (text: string, parentId?: string) =>
          callOk<{ id: string }>(
            TREE_CHAT_REPLY_TOOL_NAME,
            parentId ? { parentId, text } : { text },
          );
        const root = yield* post("**Design Root**\nMain architecture");
        const left = yield* post("Left Branch: Auth strategy", root.id);
        const leftLeaf = yield* post("Left Detail: Keep short-lived tokens", left.id);
        const right = yield* post("Right Branch: Cache invalidation", root.id);
        yield* treeChat.reportViewport({
          threadId,
          focusedNodeId: TreeNodeId.make(right.id),
          visibleNodeIds: [TreeNodeId.make(root.id), TreeNodeId.make(right.id)],
          viewMode: "read",
        });
        type Outline = {
          visibleCardCount: number;
          totalCardCount: number;
          consolidatedCount: number;
          viewport: {
            focusedNodeId: string | null;
            visibleNodeIds: ReadonlyArray<string>;
            viewMode: string;
          } | null;
          nodes: ReadonlyArray<{
            id: string;
            siblingIndex: number;
            focused: boolean;
            consolidatedCount: number;
          }>;
        };
        const out1 = yield* callOk<Outline>(TREE_CHAT_OUTLINE_TOOL_NAME, {});
        expect(out1.visibleCardCount).toBe(4);
        expect(out1.nodes.map((n) => n.id)).toEqual([root.id, left.id, leftLeaf.id, right.id]);
        expect(out1.nodes.find((n) => n.id === left.id)?.siblingIndex).toBe(0);
        expect(out1.nodes.find((n) => n.id === right.id)).toMatchObject({
          siblingIndex: 1,
          focused: true,
        });
        expect(out1.viewport).toMatchObject({
          focusedNodeId: right.id,
          visibleNodeIds: [root.id, right.id],
          viewMode: "read",
        });

        const cons = yield* callOk<{
          id: string;
          parents: ReadonlyArray<string>;
          hiddenIds: ReadonlyArray<string>;
        }>(TREE_CHAT_CONSOLIDATE_TOOL_NAME, {
          rootNodeId: left.id,
          text: "**Auth Settled**: Use short-lived tokens with automatic refresh.",
        });
        expect([cons.parents, cons.hiddenIds]).toEqual([[root.id], [left.id, leftLeaf.id]]);
        const out2 = yield* callOk<Outline>(TREE_CHAT_OUTLINE_TOOL_NAME, {});
        expect([out2.visibleCardCount, out2.totalCardCount, out2.consolidatedCount]).toEqual([
          3, 5, 1,
        ]);
        expect(out2.nodes.map((n) => n.id)).toEqual([root.id, cons.id, right.id]);
        expect(out2.nodes.find((n) => n.id === cons.id)).toMatchObject({
          siblingIndex: 0,
          consolidatedCount: 2,
        });
        const readCons = yield* callOk<{ nodes: ReadonlyArray<{ id: string }> }>(
          TREE_CHAT_READ_TOOL_NAME,
          { nodeId: cons.id },
        );
        expect(readCons.nodes.map((n) => n.id)).toEqual(
          expect.arrayContaining([left.id, leftLeaf.id]),
        );

        const fs = yield* FileSystem.FileSystem;
        const dir = (yield* Path.Path).join(project, "nested");
        const exp = yield* callOk<{
          visiblePath: string;
          appendixPath: string;
          visibleCardCount: number;
          rawCardCount: number;
          consolidatedCount: number;
        }>(TREE_CHAT_EXPORT_TOOL_NAME, { outputDir: dir, filePrefix: "spec-export" });
        expect([exp.visibleCardCount, exp.rawCardCount, exp.consolidatedCount]).toEqual([3, 4, 1]);
        const [visibleMd, appendixMd] = yield* Effect.all([
          fs.readFileString(exp.visiblePath),
          fs.readFileString(exp.appendixPath),
        ]);
        expect(visibleMd).toContain("Auth Settled");
        expect(visibleMd).toContain("spec-export.appendix.md");
        expect(visibleMd).not.toContain("Left Detail: Keep short-lived tokens");
        expect(appendixMd).toContain("Left Branch: Auth strategy");
        expect(appendixMd).toContain("Left Detail: Keep short-lived tokens");
        expect(appendixMd).toContain("Right Branch: Cache invalidation");
        expect(appendixMd).not.toContain("Auth Settled");

        const expanded = yield* callOk<{
          expandedNodeId: string;
          restoredIds: ReadonlyArray<string>;
        }>(TREE_CHAT_EXPAND_TOOL_NAME, { nodeId: cons.id });
        expect(expanded).toMatchObject({
          expandedNodeId: cons.id,
          restoredIds: [left.id, leftLeaf.id],
        });
        expect(
          (yield* callOk<Outline>(TREE_CHAT_OUTLINE_TOOL_NAME, {})).nodes.map((n) => n.id),
        ).toEqual([root.id, left.id, leftLeaf.id, right.id]);
      }),
    ),
);

function withWorkspace<A, E, R>(
  run: (project: string, worktree: string) => Effect.Effect<A, E, R>,
  assigned = false,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "tree-chat-export-" });
    const project = path.join(temp, "project");
    const worktree = path.join(temp, "worktree");
    yield* fs.makeDirectory(project);
    yield* fs.makeDirectory(worktree);
    return yield* withTreeChatEnv("1", run(project, worktree)).pipe(
      Effect.provide(makeToolkitLayer(true, project, assigned ? worktree : null)),
    );
  }).pipe(Effect.provide(NodeServices.layer));
}

it.effect("only exports inside the assigned worktree, including through symlinks", () =>
  withWorkspace(
    (project, worktree) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mcp = yield* McpServer.McpServer;
        const write = (
          outputDir: string,
          scope: McpInvocationContext.McpInvocationScope = threadScope,
        ) =>
          mcp
            .callTool({
              name: TREE_CHAT_EXPORT_TOOL_NAME,
              arguments: { outputDir, filePrefix: "tree" },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, testMcpClient),
            );
        expect(
          (yield* write(worktree, {
            ...threadScope,
            client: { sessionId: "test", label: "test", access: "read-only" },
          })).isError,
        ).toBe(true);
        expect(yield* fs.readDirectory(worktree)).toEqual([]);
        expect((yield* write(project)).isError).toBe(true);
        expect(yield* fs.readDirectory(project)).toEqual([]);
        expect((yield* write(worktree)).isError).not.toBe(true);
        expect(yield* fs.exists(path.join(worktree, "tree.md"))).toBe(true);

        const visible = path.join(worktree, "tree.md");
        const appendix = path.join(worktree, "tree.appendix.md");

        // Replacing an existing UTF-8 BOM file keeps the BOM and reports the on-disk byte size.
        yield* fs.writeFileString(visible, "\uFEFFold visible");
        yield* fs.writeFileString(appendix, "\uFEFFold appendix");
        const bomRes = yield* write(worktree);
        expect(bomRes.isError, JSON.stringify(bomRes)).not.toBe(true);
        const bomData = bomRes.structuredContent as {
          visibleBytes: number;
          appendixBytes: number;
        };
        const [bomVisibleDisk, bomAppendixDisk] = yield* Effect.all([
          fs.readFile(visible),
          fs.readFile(appendix),
        ]);
        expect(bomData.visibleBytes).toBe(bomVisibleDisk.byteLength);
        expect(bomData.appendixBytes).toBe(bomAppendixDisk.byteLength);

        // Reject when both export paths hard-link to the same workspace file.
        yield* fs.writeFileString(visible, "Previous export");
        yield* fs.remove(appendix);
        yield* fs.link(visible, appendix);
        const hardLinkResult = yield* write(worktree);
        expect(hardLinkResult.isError).toBe(true);
        expect(JSON.stringify(hardLinkResult.content)).toContain("invalid_request");
        expect(yield* fs.readFileString(visible)).toBe("Previous export");

        if (symlinksSupported) {
          // Reject when both export paths resolve to the same workspace file via symlink.
          yield* fs.remove(appendix);
          yield* fs.symlink(visible, appendix);
          const sameFileLinkResult = yield* write(worktree);
          expect(sameFileLinkResult.isError).toBe(true);
          expect(JSON.stringify(sameFileLinkResult.content)).toContain("invalid_request");
          expect(yield* fs.readFileString(visible)).toBe("Previous export");

          const link = path.join(worktree, "link");
          yield* fs.symlink(project, link);
          expect((yield* write(path.join(link, "new"))).isError).toBe(true);
          const nested = path.join(worktree, "docs");
          yield* fs.makeDirectory(nested);
          yield* fs.symlink(path.join(project, "outside.md"), path.join(nested, "tree.md"));
          expect((yield* write(nested)).isError).toBe(true);
          expect(yield* fs.exists(path.join(nested, "tree.appendix.md"))).toBe(false);

          yield* fs.writeFileString(visible, "Previous export");
          yield* fs.remove(appendix);
          const outside = path.join(project, "outside.md");
          yield* fs.symlink(outside, appendix);
          expect((yield* write(worktree)).isError).toBe(true);
          expect(yield* fs.readFileString(visible)).toBe("Previous export");
          expect(yield* fs.readDirectory(project)).toEqual([]);

          yield* fs.writeFileString(outside, "Project file");
          expect((yield* write(worktree)).isError).toBe(true);
          expect(yield* fs.readFileString(visible)).toBe("Previous export");
          expect(yield* fs.readFileString(outside)).toBe("Project file");

          const gitDir = path.join(worktree, ".git");
          const config = path.join(gitDir, "config");
          yield* fs.makeDirectory(gitDir);
          yield* fs.writeFileString(config, "Git config");
          yield* fs.remove(appendix);
          yield* fs.symlink(config, appendix);
          expect((yield* write(worktree)).isError).toBe(true);
          expect(yield* fs.readFileString(visible)).toBe("Previous export");
          expect(yield* fs.readFileString(config)).toBe("Git config");

          // A symlink whose target traverses a regular file fails realpath with ENOTDIR
          // and must return invalid_request rather than orchestration_error.
          const blocker = path.join(worktree, "regular.txt");
          yield* fs.writeFileString(blocker, "not a directory");
          yield* fs.remove(appendix);
          yield* fs.symlink(path.join(blocker, "child.md"), appendix);
          const enotdirResult = yield* write(worktree);
          expect(enotdirResult.isError).toBe(true);
          expect(JSON.stringify(enotdirResult.content)).toContain("invalid_request");
        }
      }),
    true,
  ),
);
