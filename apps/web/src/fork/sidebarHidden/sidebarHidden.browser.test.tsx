import appCss from "../../index.css?inline";
import { createMemoryHistory } from "@tanstack/react-router";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import {
  HIDDEN_THREAD_TAG,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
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
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { APP_VERSION } from "~/branding";
import "~/components/ChatView";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { act, render, stubGlobal } from "../../../test/render";
import { __setHiddenShelfEnabledForTests } from "./sidebarHidden";

const PROJECT_ID = ProjectId.make("project-hidden-test");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-12-13T10:00:00.000Z");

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
    label: "Hidden shelf test",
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
      cwd: "/workspace/hidden-test",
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
          checkedAt: "2026-12-13T10:00:00.000Z",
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
  title: "Hidden Project",
  workspaceRoot: "/workspace/hidden-test",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-12-13T10:00:00.000Z",
  updatedAt: "2026-12-13T10:00:00.000Z",
};

function makeThreadShell(
  id: string,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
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
    ...overrides,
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
      ...(shell.tags === undefined ? {} : { tags: shell.tags }),
      lineage: shell.lineage,
      forkedFrom: null,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: shell.createdAt,
      updatedAt: shell.updatedAt,
      archivedAt: shell.archivedAt,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      ...(shell.unsettledAt === undefined ? {} : { unsettledAt: shell.unsettledAt }),
      ...(shell.pinnedAt === undefined ? {} : { pinnedAt: shell.pinnedAt }),
      ...(shell.pinOrderKey === undefined ? {} : { pinOrderKey: shell.pinOrderKey }),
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

interface MockWsHarness {
  readonly envId: EnvironmentId;
  readonly dispatched: Array<OrchestrationV2Command>;
  readonly setThreads: (nextThreads: ReadonlyArray<OrchestrationV2ThreadShell>) => void;
  readonly dispose: () => void;
}

function installInProcessAppServer(
  envIdRaw: string,
  initialThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
): MockWsHarness {
  const { envId, encodedDescriptor, encodedServerConfig } = makeEnvFixtures(envIdRaw);
  let sequence = 1;
  let shells = [...initialThreads];
  const dispatched: Array<OrchestrationV2Command> = [];
  const sockets = new Set<FakeRpcWebSocket>();

  const setThreads = (nextThreads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
    shells = [...nextThreads];
    sequence += 1;
    dispatched.length = 0;
    const snapshotItem = encodeShellStreamItem({
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotSequence: sequence,
        projects: [project],
        threads: shells,
        archivedThreads: [],
      },
    });
    for (const socket of sockets) {
      if (socket.shellRequestId !== null) {
        socket.deliver({
          _tag: "Chunk",
          requestId: socket.shellRequestId,
          values: [snapshotItem, encodeShellStreamItem({ kind: "synchronized" })],
        });
      }
    }
  };

  const applyCommand = (command: OrchestrationV2Command): OrchestrationV2ThreadShell | null => {
    const now = DateTime.nowUnsafe();
    if (command.type === "thread.tag.set") {
      let updated: OrchestrationV2ThreadShell | null = null;
      shells = shells.map((thread) => {
        if (thread.id !== command.threadId) return thread;
        const nextTags =
          command.tag === HIDDEN_THREAD_TAG
            ? command.tagged
              ? withHiddenThreadTag(thread.tags)
              : withoutHiddenThreadTag(thread.tags)
            : command.tagged
              ? [...(thread.tags ?? []), command.tag]
              : (thread.tags ?? []).filter((tag) => tag !== command.tag);
        updated =
          command.tag === HIDDEN_THREAD_TAG && command.tagged
            ? {
                ...thread,
                tags: nextTags,
                pinnedAt: null,
                pinOrderKey: null,
                activeOrderKey: null,
                activeOrderAt: null,
                snoozedUntil: null,
                snoozedAt: null,
                updatedAt: now,
              }
            : command.tag === HIDDEN_THREAD_TAG && !command.tagged
              ? {
                  ...thread,
                  tags: nextTags,
                  ...(thread.settledOverride === "settled"
                    ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
                    : { unsettledAt: now }),
                  updatedAt: now,
                }
              : { ...thread, tags: nextTags };
        return updated;
      });
      return updated;
    }
    if (command.type === "thread.pin") {
      let updated: OrchestrationV2ThreadShell | null = null;
      shells = shells.map((thread) => {
        if (thread.id !== command.threadId) return thread;
        updated = {
          ...thread,
          tags: withoutHiddenThreadTag(thread.tags),
          pinnedAt: thread.pinnedAt ?? now,
          pinOrderKey: command.orderKey ?? thread.pinOrderKey ?? "a0",
          settledOverride: thread.settledOverride === "settled" ? "active" : thread.settledOverride,
          settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
          snoozedUntil: null,
          snoozedAt: null,
          updatedAt: now,
        };
        return updated;
      });
      return updated;
    }
    return null;
  };

  class FakeRpcWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = FakeRpcWebSocket.CONNECTING;
    private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
    shellRequestId: string | null = null;
    private readonly threadRequestIds = new Map<string, string>();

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
          this.threadRequestIds.set(found.id, id);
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
      if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
        const command = payload as unknown as OrchestrationV2Command;
        dispatched.push(command);
        sequence += 1;
        const updated = applyCommand(command);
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
            const threadSubId = socket.threadRequestIds.get(updated.id);
            if (threadSubId !== undefined) {
              socket.deliver({
                _tag: "Chunk",
                requestId: threadSubId,
                values: [
                  encodeThreadStreamItem({
                    kind: "snapshot",
                    snapshotSequence: sequence,
                    projection: makeProjection(updated),
                  }),
                ],
              });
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
    setThreads,
    dispose: () => {
      for (const socket of sockets) socket.close();
      wsStub[Symbol.dispose]();
      globalThis.fetch = realFetch;
    },
  };
}

const SHIFT_GUARD_DELAY_MS = 500;

function installShiftGuardClock() {
  const readNow = performance.now.bind(performance);
  let offsetMs = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => readNow() + offsetMs);
  return {
    advance: (ms: number) => {
      offsetMs += ms;
    },
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

async function dragBetweenElements(source: Element, target: Element) {
  await vi.waitFor(() => {
    expect(source.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(target.getBoundingClientRect().height).toBeGreaterThan(0);
  });
  const list = source.closest("ul");
  const from = source.getBoundingClientRect();
  const initialTo = target.getBoundingClientRect();
  const startX = Math.round(from.left + from.width / 2);
  const startY = Math.round(from.top + from.height / 2);
  const initialEndY = Math.round(initialTo.top + initialTo.height / 2);
  const common = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: 1,
  };
  await act(() => {
    source.dispatchEvent(
      new PointerEvent("pointerdown", { ...common, clientX: startX, clientY: startY }),
    );
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        ...common,
        clientX: startX,
        clientY: startY + (initialEndY >= startY ? 12 : -12),
      }),
    );
  });
  if (list) {
    await vi.waitFor(() => {
      expect(list.style.getPropertyValue("--sidebar-drag-reach")).not.toBe("");
    });
  }
  const to = target.getBoundingClientRect();
  const endX = Math.round(to.left + to.width / 2);
  const endY = Math.round(to.top + to.height / 2);
  await act(() => {
    document.dispatchEvent(
      new PointerEvent("pointermove", { ...common, clientX: endX, clientY: endY }),
    );
  });
  await act(() => {
    document.dispatchEvent(
      new PointerEvent("pointerup", { ...common, buttons: 0, clientX: endX, clientY: endY }),
    );
  });
}

async function waitForSidebarLocator() {
  const sidebarEl = await vi.waitFor(() => {
    const el = document.querySelector('[data-slot="sidebar"]');
    if (!el) throw new Error("sidebar not mounted");
    return el;
  });
  return page.elementLocator(sidebarEl);
}

describe("sidebar unified Hidden shelf (real app, mock-free)", () => {
  it("supports unified Hidden shelf, right-click Hide/Unhide, banner Unhide, and drag-and-drop in default and Boring modes", async () => {
    using stack = new DisposableStack();
    using shiftGuardClock = installShiftGuardClock();
    const drag = (source: Element, target: Element) => {
      shiftGuardClock.advance(SHIFT_GUARD_DELAY_MS);
      return dragBetweenElements(source, target);
    };
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    __setHiddenShelfEnabledForTests(true);
    window.localStorage.removeItem("t3code:sidebar:settled-expanded");
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
      sidebarWorkingShelfEnabled: false,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    stack.defer(() => {
      __setHiddenShelfEnabledForTests(undefined);
      __setClientSettingsForTests(previousSettings);
      window.localStorage.removeItem("t3code:sidebar:settled-expanded");
      for (const menu of document.body.querySelectorAll("[data-context-menu]")) menu.remove();
    });

    const chatNormal = makeThreadShell("chat-normal", "Chat Normal", {
      tags: ["ops"],
    });
    const classicNormal = makeThreadShell("classic-normal", "Classic Normal");
    const agentHidden = makeThreadShell("agent-hidden", "Agent Hidden", {
      createdBy: "agent",
      tags: [HIDDEN_THREAD_TAG],
      status: "running",
    });
    const legacySettled = makeThreadShell("legacy-settled", "Legacy Settled", {
      settledOverride: "settled",
      settledAt: AT,
    });

    const server = installInProcessAppServer("environment-hidden-test", [
      chatNormal,
      classicNormal,
      agentHidden,
      legacySettled,
    ]);
    stack.defer(() => server.dispose());

    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${server.envId}/${chatNormal.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    // Both Chat and Classic appear in Normal; bottom shelf is labeled "Hidden" with count 2.
    const sidebar = await waitForSidebarLocator();
    await expect.element(sidebar.getByText("Chat Normal")).toBeVisible();
    await expect.element(sidebar.getByText("Classic Normal")).toBeVisible();
    const hiddenToggle = page.getByTestId("sidebar-settled-shelf-toggle");
    await expect.element(hiddenToggle).toBeVisible();
    await expect.element(hiddenToggle).toHaveTextContent("Hidden2");
    expect(document.querySelector('[data-testid="sidebar-workers-shelf-toggle"]')).toBeNull();

    // Right-click Classic Normal -> "Hide" moves it to Hidden via thread.tag.set.
    await userEvent.click(sidebar.getByText("Classic Normal"), { button: "right" });
    const hideMenuItem = page.getByRole("menuitem", { name: "Hide", exact: true });
    await expect.element(hideMenuItem).toBeVisible();
    await userEvent.click(hideMenuItem);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === classicNormal.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === true,
        ),
      ).toBe(true);
    });
    await expect.element(hiddenToggle).toHaveTextContent("Hidden3");

    // Expand Hidden -> Agent Hidden (running), Legacy Settled, and Classic Normal are all listed.
    await userEvent.click(hiddenToggle);
    await expect.element(sidebar.getByText("Agent Hidden")).toBeVisible();
    await expect.element(sidebar.getByText("Legacy Settled")).toBeVisible();
    await expect.element(sidebar.getByText("Classic Normal")).toBeVisible();

    // Right-click Legacy Settled -> "Unhide" dispatches thread.tag.set { tagged: false }.
    await userEvent.click(sidebar.getByText("Legacy Settled"), { button: "right" });
    const unhideMenuItem = page.getByRole("menuitem", { name: "Unhide", exact: true });
    await expect.element(unhideMenuItem).toBeVisible();
    await userEvent.click(unhideMenuItem);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === legacySettled.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === false,
        ),
      ).toBe(true);
    });
    await expect.element(hiddenToggle).toHaveTextContent("Hidden2");

    // Viewing Agent Hidden shows the "Hidden" status banner with an "Unhide" button.
    await userEvent.click(sidebar.getByText("Agent Hidden"));
    const unhideBannerButton = page.getByRole("button", { name: "Unhide", exact: true });
    await expect.element(unhideBannerButton).toBeVisible();
    await userEvent.click(unhideBannerButton);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === agentHidden.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === false,
        ),
      ).toBe(true);
    });

    // Drag Chat Normal onto the Hidden shelf header in default mode.
    const chatNormalRow = document.querySelector(
      `li[data-thread-item="${server.envId}:${chatNormal.id}"]`,
    );
    const hiddenHeader = document.querySelector('[data-testid="sidebar-settled-header"]');
    expect(chatNormalRow).not.toBeNull();
    expect(hiddenHeader).not.toBeNull();
    await drag(chatNormalRow!, hiddenHeader!);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === chatNormal.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === true,
        ),
      ).toBe(true);
    });

    // Drag Classic Normal from Hidden up onto Legacy Settled in Normal (default mode).
    const classicHiddenRow = document.querySelector(
      `li[data-thread-item="${server.envId}:${classicNormal.id}"]`,
    );
    const normalAnchorRow = document.querySelector(
      `li[data-thread-item="${server.envId}:${legacySettled.id}"]`,
    );
    expect(classicHiddenRow).not.toBeNull();
    expect(normalAnchorRow).not.toBeNull();
    await drag(classicHiddenRow!, normalAnchorRow!);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === classicNormal.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === false,
        ),
      ).toBe(true);
    });

    // Switch live to Boring mode and verify drag-and-drop between project folders and Hidden.
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      sidebarWorkingShelfEnabled: false,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const normalThread = makeThreadShell("boring-normal", "Boring Normal", {
      tags: ["ops"],
    });
    const anchorThread = makeThreadShell("boring-anchor", "Boring Anchor");
    const hiddenThread = makeThreadShell("boring-hidden", "Boring Hidden", {
      tags: [HIDDEN_THREAD_TAG],
    });
    server.setThreads([normalThread, anchorThread, hiddenThread]);

    await expect.element(sidebar.getByText("Boring Normal")).toBeVisible();
    await expect.element(sidebar.getByText("Boring Anchor")).toBeVisible();
    await expect.element(hiddenToggle).toHaveTextContent("Hidden1");

    // Drag Boring Normal from its project folder onto the Hidden shelf header.
    const normalRow = document.querySelector(
      `li[data-thread-item="${server.envId}:${normalThread.id}"]`,
    );
    const boringHiddenHeader = document.querySelector('[data-testid="sidebar-settled-header"]');
    expect(normalRow).not.toBeNull();
    expect(boringHiddenHeader).not.toBeNull();
    await drag(normalRow!, boringHiddenHeader!);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === normalThread.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === true,
        ),
      ).toBe(true);
    });
    await expect.element(hiddenToggle).toHaveTextContent("Hidden2");

    // Boring Hidden is visible in the already-expanded Hidden shelf; drag it up into Normal.
    await expect.element(sidebar.getByText("Boring Hidden")).toBeVisible();
    const hiddenRow = document.querySelector(
      `li[data-thread-item="${server.envId}:${hiddenThread.id}"]`,
    );
    const folderHeader = document.querySelector('[data-testid="sidebar-project-folder"]');
    expect(hiddenRow).not.toBeNull();
    expect(folderHeader).not.toBeNull();
    await drag(hiddenRow!, folderHeader!);

    await vi.waitFor(() => {
      expect(
        server.dispatched.some(
          (cmd) =>
            cmd.type === "thread.tag.set" &&
            cmd.threadId === hiddenThread.id &&
            cmd.tag === HIDDEN_THREAD_TAG &&
            cmd.tagged === false,
        ),
      ).toBe(true);
    });
    await expect.element(hiddenToggle).toHaveTextContent("Hidden1");
  });
});
