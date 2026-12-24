import appCss from "../../index.css?inline";
import { RegistryProvider } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { ANYTASK_WS_METHODS, type AnytaskSnapshot } from "@t3tools/contracts/fork/anytaskDashboard";
import {
  AuthOrchestrationReadScope,
  type AuthSessionState,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { APP_VERSION } from "~/branding";
import "~/components/ChatView";
import { SidebarThreadRow } from "~/components/sidebar/SidebarThreadRow";
import { resolveSidebarRowLayout } from "~/components/sidebar/sidebarRowLayout";
import { SidebarProvider } from "~/components/ui/sidebar";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { environmentSession } from "~/state/session";
import { act, render, stubGlobal } from "../../../test/render";
import { anytaskThreadRollupAtom } from "./anytaskState";
import { SidebarAnytaskRollupSync, SidebarThreadTaskStatusPrefix } from "./SidebarThreadTaskStatus";

const PROJECT_ID = ProjectId.make("project-task-status-test");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-12-15T10:00:00.000Z");

const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const encodeDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor);
const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeShellStreamItem = Schema.encodeSync(OrchestrationV2ShellStreamItem);
const encodeThreadStreamItem = Schema.encodeSync(OrchestrationV2ThreadStreamItem);

function makeEnvFixtures(envIdRaw: string) {
  const envId = EnvironmentId.make(envIdRaw);
  const descriptor = {
    environmentId: envId,
    label: "Task status test",
    platform: { os: "linux" as const, arch: "x64" as const },
    serverVersion: APP_VERSION,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      repositoryIdentity: true,
      sideChats: true,
      freshContext: true,
      fileAttachments: { maxUploadBytes: 10_000_000 },
    },
  };
  const encodedDescriptor = encodeDescriptor(decodeDescriptor(descriptor));
  const serverConfig = {
    ...decodeServerConfig({
      environment: descriptor,
      auth,
      cwd: "/workspace/task-status-test",
      keybindingsConfigPath: "/workspace/.t3/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [
        {
          instanceId: CODEX,
          driver: "codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-15T10:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        },
      ],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/workspace/.t3/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: {},
      threadSnapshotPagination: true,
      threadResumeCompletionMarker: true,
      shellResumeCompletionMarker: true,
    }),
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  };
  return {
    envId,
    encodedDescriptor,
    encodedServerConfig: encodeServerConfig(serverConfig),
  };
}

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Task Status Project",
  workspaceRoot: "/workspace/task-status-test",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-15T10:00:00.000Z",
};

function makeThreadShell(id: string, title: string): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: CODEX,
    modelSelection: MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
  };
}

function makeProjection(shell: OrchestrationV2ThreadShell): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: shell.createdAt,
      updatedAt: shell.updatedAt,
      archivedAt: shell.archivedAt,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: shell.lastVisitedAt ?? null,
      deletedAt: shell.deletedAt,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: shell.updatedAt,
  };
}

function installInProcessAppServer(options: {
  readonly envIdRaw: string;
  readonly initialThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly initialBoard: AnytaskSnapshot | Record<string, unknown>;
}) {
  const { envId, encodedDescriptor, encodedServerConfig } = makeEnvFixtures(options.envIdRaw);
  let sequence = 1;
  let shells = [...options.initialThreads];
  let boardResponse: AnytaskSnapshot | Record<string, unknown> = options.initialBoard;
  const dispatched: Array<OrchestrationV2Command> = [];
  const sockets = new Set<FakeRpcWebSocket>();
  let getBoardCalls = 0;

  class FakeRpcWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = FakeRpcWebSocket.CONNECTING;
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
    shellRequestId: string | null = null;

    constructor(_url: string) {
      sockets.add(this);
      queueMicrotask(() => {
        if (this.readyState !== FakeRpcWebSocket.CONNECTING) return;
        this.readyState = FakeRpcWebSocket.OPEN;
        this.emit("open", { type: "open" });
      });
    }

    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener);
      this.listeners.set(type, set);
    }

    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.get(type)?.delete(listener);
    }

    close(code = 1000, reason = "") {
      if (this.readyState === FakeRpcWebSocket.CLOSED) return;
      this.readyState = FakeRpcWebSocket.CLOSED;
      sockets.delete(this);
      this.emit("close", { type: "close", code, reason });
    }

    send(raw: string | Uint8Array | ArrayBuffer) {
      const text =
        typeof raw === "string"
          ? raw
          : new TextDecoder().decode(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
      const parsed: unknown = JSON.parse(text);
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of messages) {
        this.handleMessage(
          item as {
            readonly _tag?: string;
            readonly id?: string;
            readonly tag?: string;
            readonly payload?: Record<string, unknown>;
          },
        );
      }
    }

    private handleMessage(message: {
      readonly _tag?: string;
      readonly id?: string;
      readonly tag?: string;
      readonly payload?: Record<string, unknown>;
    }) {
      if (message._tag === "Ping") {
        this.deliver({ _tag: "Pong" });
        return;
      }
      if (message._tag !== "Request" || message.id === undefined || message.tag === undefined) {
        return;
      }
      const { id, tag, payload } = message;
      if (tag === WS_METHODS.subscribeServerConfig) {
        this.deliver({
          _tag: "Chunk",
          requestId: id,
          values: [{ version: 1, type: "snapshot", config: encodedServerConfig }],
        });
        return;
      }
      if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
        this.shellRequestId = id;
        this.deliver({
          _tag: "Chunk",
          requestId: id,
          values: [
            encodeShellStreamItem({
              kind: "snapshot",
              snapshot: {
                schemaVersion: 1,
                snapshotSequence: sequence,
                projects: [project],
                threads: shells,
                archivedThreads: [],
              },
            }),
            encodeShellStreamItem({ kind: "synchronized" }),
          ],
        });
        return;
      }
      if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
        const threadId = payload?.threadId as string | undefined;
        const found = shells.find((candidate) => candidate.id === threadId);
        if (found) {
          this.deliver({
            _tag: "Chunk",
            requestId: id,
            values: [
              encodeThreadStreamItem({
                kind: "snapshot",
                snapshotSequence: sequence,
                projection: makeProjection(found),
              }),
              encodeThreadStreamItem({ kind: "synchronized" }),
            ],
          });
        }
        return;
      }
      if (tag === WS_METHODS.subscribeTerminalMetadata) {
        this.deliver({
          _tag: "Chunk",
          requestId: id,
          values: [{ type: "snapshot", terminals: [] }],
        });
        return;
      }
      if (tag === ANYTASK_WS_METHODS.getBoard) {
        getBoardCalls += 1;
        this.deliver({
          _tag: "Exit",
          requestId: id,
          exit: { _tag: "Success", value: boardResponse },
        });
        return;
      }
      if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
        const command = payload as unknown as OrchestrationV2Command;
        dispatched.push(command);
        sequence += 1;
        if (command.type === "thread.metadata.update" && command.title !== undefined) {
          const now = DateTime.nowUnsafe();
          let updated: OrchestrationV2ThreadShell | null = null;
          shells = shells.map((thread) => {
            if (thread.id !== command.threadId) return thread;
            updated = { ...thread, title: command.title!, updatedAt: now };
            return updated;
          });
          if (updated !== null) {
            const shellItem = encodeShellStreamItem({
              kind: "thread.updated",
              sequence,
              location: "active",
              thread: updated,
            });
            for (const socket of sockets) {
              if (socket.shellRequestId !== null) {
                socket.deliver({
                  _tag: "Chunk",
                  requestId: socket.shellRequestId,
                  values: [shellItem],
                });
              }
            }
          }
        }
        this.deliver({
          _tag: "Exit",
          requestId: id,
          exit: { _tag: "Success", value: { sequence } },
        });
      }
    }

    deliver(frame: unknown) {
      queueMicrotask(() => {
        if (this.readyState !== FakeRpcWebSocket.OPEN) return;
        this.emit("message", { type: "message", data: JSON.stringify(frame) });
      });
    }

    private emit(type: string, event: unknown) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }
  }

  const realFetch = globalThis.fetch;
  const wsStub = stubGlobal("WebSocket", FakeRpcWebSocket as unknown as typeof WebSocket);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        scopes: AuthStandardClientScopes,
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };

  return {
    envId,
    dispatched,
    getBoardCalls: () => getBoardCalls,
    setBoardResponse: (next: AnytaskSnapshot | Record<string, unknown>) => {
      boardResponse = next;
    },
    dispose: () => {
      for (const socket of sockets) socket.close(1000, "test-end");
      wsStub[Symbol.dispose]();
      globalThis.fetch = realFetch;
    },
  };
}

function rowElement(envId: EnvironmentId, threadId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `[data-sidebar-row="${CSS.escape(`${envId}:${threadId}`)}"]`,
  );
  if (row === null) throw new Error(`missing sidebar row for ${threadId}`);
  return row;
}

function taskStatusBadge(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>('[data-slot="sidebar-thread-task-status"]');
}

describe("SidebarThreadTaskStatus", () => {
  it("shows Discord emoji prefixes, keeps raw inline rename, gates visibility, and skips previews", async () => {
    using stack = new DisposableStack();
    await page.viewport(1280, 800);
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const prevSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    stack.defer(() => __setClientSettingsForTests(prevSettings));

    let visibilityState: DocumentVisibilityState = "visible";
    const visSpy = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibilityState);
    stack.defer(() => visSpy.mockRestore());

    const threads = [
      makeThreadShell("thread-blocked", "Fix deploy pipeline"),
      makeThreadShell("thread-progress", "Implement sidebar status"),
      makeThreadShell("thread-done", "Ship old completed work"),
      makeThreadShell("thread-todo", "Plan next quarter"),
      makeThreadShell("thread-unbound", "General chat"),
    ];
    const harness = installInProcessAppServer({
      envIdRaw: "env-sidebar-task-status-main",
      initialThreads: threads,
      initialBoard: {
        status: "ready",
        tasks: [],
        totalDoneCount: 300,
        threadRollup: {
          "thread-blocked": "blocked",
          "thread-progress": "in_progress",
          "thread-done": "done",
          "thread-todo": "todo",
        },
        message: null,
      },
    });
    stack.defer(() => harness.dispose());

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${harness.envId}/thread-blocked`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await vi.waitFor(
      () => {
        expect(taskStatusBadge(rowElement(harness.envId, "thread-blocked"))?.textContent).toBe(
          "\u{1f514} ",
        );
        expect(taskStatusBadge(rowElement(harness.envId, "thread-progress"))?.textContent).toBe(
          "\u23e9 ",
        );
        expect(taskStatusBadge(rowElement(harness.envId, "thread-done"))?.textContent).toBe(
          "\u2705 ",
        );
      },
      { timeout: 5_000 },
    );

    expect(taskStatusBadge(rowElement(harness.envId, "thread-todo"))).toBeNull();
    expect(taskStatusBadge(rowElement(harness.envId, "thread-unbound"))).toBeNull();

    // Double-click inline rename starts from raw thread.title and commits without any emoji prefix.
    await userEvent.dblClick(rowElement(harness.envId, "thread-blocked"));
    const renameInput = page.getByRole("textbox", { name: "Thread title" });
    await expect.element(renameInput).toHaveValue("Fix deploy pipeline");
    await userEvent.fill(renameInput, "Renamed deploy pipeline");
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      const cmd = harness.dispatched.find((item) => item.type === "thread.metadata.update");
      expect(cmd?.type === "thread.metadata.update" ? cmd.title : null).toBe(
        "Renamed deploy pipeline",
      );
    });
    await vi.waitFor(() => {
      expect(rowElement(harness.envId, "thread-blocked").textContent).toContain(
        "\u{1f514} Renamed deploy pipeline",
      );
    });

    // Hiding the document stops polling while retaining the last ready emojis; restoring visibility
    // revalidates and handles a legacy server payload omitting threadRollup.
    visibilityState = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const callsBeforeResume = harness.getBoardCalls();
    expect(taskStatusBadge(rowElement(harness.envId, "thread-blocked"))?.textContent).toBe(
      "\u{1f514} ",
    );

    harness.setBoardResponse({
      status: "ready",
      tasks: [
        {
          id: "t-1",
          title: "Legacy task",
          state: "in_progress",
          projects: ["t3code"],
          threadKey: "thread-unbound",
          status: null,
          ask: null,
          createdAt: "2026-12-15T10:00:00.000Z",
          updatedAt: "2026-12-15T10:00:00.000Z",
          hasBody: false,
        },
      ],
      totalDoneCount: 0,
      message: null,
    });
    visibilityState = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(
      () => {
        expect(harness.getBoardCalls()).toBeGreaterThan(callsBeforeResume);
        expect(taskStatusBadge(rowElement(harness.envId, "thread-unbound"))?.textContent).toBe(
          "\u23e9 ",
        );
        expect(taskStatusBadge(rowElement(harness.envId, "thread-blocked"))).toBeNull();
      },
      { timeout: 5_000 },
    );

    // Settings layout preview rows (preview={true}) never render live task status prefixes.
    const previewThread = {
      ...threads[4]!,
      environmentId: harness.envId,
      latestRun: null,
      pullRequests: [],
      linkedPullRequest: null,
      branchPullRequest: null,
      issues: [],
      providerInstanceHistory: [CODEX],
      runtime: null,
      goal: null,
      runningSubagentCount: 0,
      titleRegeneration: null,
      snoozedUntil: null,
      pinnedAt: null,
    };
    await using previewScreen = await render(
      <ul>
        <SidebarThreadRow
          preview
          thread={previewThread as never}
          variant="card"
          layout={resolveSidebarRowLayout({})}
          variantAction="settle"
          settlementSupported
          snoozeSupported
          pinningSupported
          multiplePullRequestsSupported={false}
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          snoozedUntil={null}
          wokeAt={null}
          isActive={false}
          isRouteThread={false}
          readOpensPullRequestsInRightPanel={() => false}
          jumpLabel={null}
          environmentLabel={null}
          environmentMachine="server"
          project={null}
          projectDisplayName="Task Status Project"
          providerEntryByInstanceId={new Map()}
          timestampFormat="24-hour"
          onThreadClick={() => {}}
          onThreadActivate={() => {}}
          onStartRename={() => {}}
          onRenameTitleChange={() => {}}
          onCommitRename={() => {}}
          onCancelRename={() => {}}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={() => {}}
          onSettle={() => {}}
          onActionSweepStart={() => {}}
          onUnsettle={() => {}}
          onSnooze={() => {}}
          onUnsnooze={() => {}}
          onUnpin={() => {}}
          onAcknowledgeWoke={() => {}}
        />
      </ul>,
    );
    expect(
      previewScreen.container.querySelector('[data-slot="sidebar-thread-task-status"]'),
    ).toBeNull();
  });

  it("hides prefixes and skips polling when filesystem:read is not granted", async () => {
    const envId = EnvironmentId.make("env-no-fs-read");
    const threadId = ThreadId.make("thread-gated");
    const restrictedSession: AuthSessionState = {
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      scopes: [AuthOrchestrationReadScope],
      permissions: [AuthOrchestrationReadScope],
      sessionMethod: "browser-session-cookie",
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
    };
    const initialValues = [
      [anytaskThreadRollupAtom(envId), { [threadId]: "blocked" as const }],
      [environmentSession.sessionStateAtom(envId), AsyncResult.success(restrictedSession)],
    ] as const;

    await using screen = await render(
      <RegistryProvider initialValues={initialValues}>
        <SidebarProvider defaultOpen>
          <SidebarAnytaskRollupSync />
          <div data-testid="prefix-wrap">
            <SidebarThreadTaskStatusPrefix environmentId={envId} threadId={threadId} />
            Gated thread
          </div>
        </SidebarProvider>
      </RegistryProvider>,
    );

    expect(screen.container.querySelector('[data-slot="sidebar-thread-task-status"]')).toBeNull();
    expect(screen.getByTestId("prefix-wrap").element().textContent).toBe("Gated thread");
  });
});
