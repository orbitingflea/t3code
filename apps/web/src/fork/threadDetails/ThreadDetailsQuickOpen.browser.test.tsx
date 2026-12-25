import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectWriteFileInput } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  whiteboardOffered: true,
  treeChatOffered: true,
  canOperateTerminal: true,
  canReadFiles: true,
  canWriteFiles: true,
  launchedIds: [] as string[],
  focusedTerminalIds: [] as string[],
  linksFileDisk: null as string | null,
  linksFileCached: null as string | null,
  linksFileListeners: new Set<() => void>(),
  writeCalls: [] as ProjectWriteFileInput[],
  writeError: null as Error | null,
}));

vi.mock(import("../whiteboard/role"), () => ({
  useBoardOfferedFor: () => state.whiteboardOffered,
}));

vi.mock(import("../treeChat/treeChatCapabilityRead"), async (importOriginal) => ({
  ...(await importOriginal()),
  useTreeChatOfferedFor: () => state.treeChatOffered,
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const hasScope = (scope: unknown) => {
    if (scope === AuthTerminalOperateScope) return state.canOperateTerminal;
    if (scope === AuthFilesystemReadScope) return state.canReadFiles;
    if (scope === AuthFilesystemWriteScope) return state.canWriteFiles;
    return false;
  };
  return {
    ...actual,
    useEnvironmentScope: (_environmentId: unknown, scope: unknown) => hasScope(scope),
    readEnvironmentScope: (_environmentId: unknown, scope: unknown) => hasScope(scope),
  };
});

vi.mock(import("../../components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((
      _environmentId: unknown,
      _cwd: string,
      relativePath: string | null,
      enabled = true,
    ) => {
      const contents = useSyncExternalStore(
        (listener) => {
          state.linksFileListeners.add(listener);
          return () => state.linksFileListeners.delete(listener);
        },
        () => state.linksFileCached,
      );
      const refresh = () => {
        state.linksFileCached = state.linksFileDisk;
        for (const listener of state.linksFileListeners) listener();
      };
      const data =
        enabled && relativePath === ".t3/links.json" && contents !== null
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("../../state/projects"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: Atom.family(() =>
        Atom.make(() =>
          AsyncResult.success({
            relativePath: ".t3/links.json",
            contents: state.linksFileDisk ?? "",
            byteLength: 0,
            truncated: false,
            exists: state.linksFileDisk !== null,
          }),
        ),
      ) as never,
      writeFile: {
        ...actual.projectEnvironment.writeFile,
        run: (_registry: unknown, target: { readonly input: ProjectWriteFileInput }) => {
          state.writeCalls.push({ ...target.input });
          if (state.writeError !== null) {
            return Effect.fail(state.writeError);
          }
          if (target.input.relativePath === ".t3/links.json") {
            state.linksFileDisk = target.input.contents;
          }
          return Effect.succeed({ relativePath: target.input.relativePath });
        },
      } as never,
    },
  };
});

vi.mock(import("../../components/terminal/useThreadTerminalActions"), () => ({
  useThreadTerminalActions: (() => ({
    launchTerminal: (input: { readonly place: (terminalId: string) => void }) => {
      const id = `term-${state.launchedIds.length + 1}`;
      state.launchedIds.push(id);
      input.place(id);
      return { terminalId: id, result: Promise.resolve({ _tag: "Success" }) };
    },
  })) as never,
}));

vi.mock(import("../../lib/terminalFocus"), () => ({
  focusTerminal: (_ref: unknown, terminalId: string) => {
    state.focusedTerminalIds.push(terminalId);
  },
}));

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = () => ({
    id: "thread-1",
    environmentId: "env-1",
    projectId: "proj-1",
    worktreePath: "/work/repo",
    branch: null,
    runtime: null,
    pullRequests: [],
  });
  return {
    ...(await importOriginal()),
    useProject: (() => ({
      id: "proj-1",
      environmentId: "env-1",
      title: "repo",
      workspaceRoot: "/work/repo",
      scripts: [],
    })) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useServerConfigs: (() =>
      new Map([
        [
          EnvironmentId.make("env-1"),
          {
            scratchWorkspaceRoot: "/home/user/.t3/scratch",
            environment: { capabilities: { pullRequests: true } },
          },
        ],
      ])) as never,
    useServerConfigEnvironmentIds: () => new Set([EnvironmentId.make("env-1")]),
  };
});

vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: () => Atom.make(AsyncResult.initial()),
      refs: () => Atom.make(AsyncResult.initial()),
    } as never,
  };
});

import { render } from "../../../test/render";
import { ChatCanvasContext } from "../../components/chat/ChatCanvasContext";
import { resolveChatCanvasLayout } from "../../components/chat/chatCanvasLayout";
import { ThreadDetailsPanel } from "../../components/chat/ThreadDetailsPanel";
import { PopoverCreateHandle } from "../../components/ui/popover";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import {
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 600 } as const;

function setup(options?: {
  whiteboardOffered?: boolean;
  treeChatOffered?: boolean;
  canOperateTerminal?: boolean;
  canReadFiles?: boolean;
  canWriteFiles?: boolean;
  linksFile?: string | null;
  writeError?: Error | null;
  threadDetailsItems?: Record<string, boolean>;
}) {
  state.whiteboardOffered = options?.whiteboardOffered ?? true;
  state.treeChatOffered = options?.treeChatOffered ?? true;
  state.canOperateTerminal = options?.canOperateTerminal ?? true;
  state.canReadFiles = options?.canReadFiles ?? true;
  state.canWriteFiles = options?.canWriteFiles ?? true;
  state.launchedIds = [];
  state.focusedTerminalIds = [];
  state.linksFileDisk = options?.linksFile ?? null;
  state.linksFileCached = options?.linksFile ?? null;
  state.writeCalls = [];
  state.writeError = options?.writeError ?? null;
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
  });
  __resetClientSettingsPersistenceForTests();
  if (options?.threadDetailsItems) {
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: options.threadDetailsItems,
    });
  }
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      __resetClientSettingsPersistenceForTests();
      useRightPanelStore.setState({
        byThreadKey: {},
        threadPanelVisibilityByThreadKey: {},
        userActionRevisionByThreadKey: {},
      });
      anchor.remove();
    },
  };
}

function Panel({
  fixture,
  gitCwd = "/work/repo",
  workspaceMutationId = null,
}: {
  fixture: ReturnType<typeof setup>;
  gitCwd?: string | null;
  workspaceMutationId?: string | null;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        preferredDetailsCard: placement,
        detailsCardPlacement: placement,
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("proj-1")}
        composerDraftTarget={threadRef}
        worktreePath={gitCwd}
        isServerThread
        activeProjectName="repo"
        activeProjectScripts={[]}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd={gitCwd}
        workspaceMutationId={workspaceMutationId}
        isGitRepo={false}
        offersWorkspaceModes={false}
        envLocked
        availableEnvironments={[]}
        onEnvModeChange={noop}
        envMode="local"
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}

it("hides Add project script by default and shows Whiteboard, Taskboard, Tree, Terminal quick-open buttons in order", async () => {
  using fixture = setup({
    whiteboardOffered: true,
    treeChatOffered: true,
    canOperateTerminal: true,
  });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("button", { name: "Add project script" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Whiteboard" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Taskboard" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Tree" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Terminal" })).toBeVisible();

  const section = page.getByRole("region", { name: "Quick open" }).element();
  const labels = Array.from(section.querySelectorAll("button")).map((el) => el.textContent?.trim());
  expect(labels.slice(0, 4)).toEqual(["Whiteboard", "Taskboard", "Tree", "Terminal"]);
});

it("opens Whiteboard, Taskboard, Tree, and Terminal in the right panel and focuses an existing Terminal without duplicating it", async () => {
  using fixture = setup({
    whiteboardOffered: true,
    treeChatOffered: true,
    canOperateTerminal: true,
  });
  await using _screen = await render(<Panel fixture={fixture} />);

  await page.getByRole("button", { name: "Whiteboard" }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "whiteboard",
  });

  await page.getByRole("button", { name: "Taskboard" }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "taskboard",
  });

  await page.getByRole("button", { name: "Tree" }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "tree-chat",
  });

  // First click launches a new right-panel terminal tab.
  await page.getByRole("button", { name: "Terminal" }).click();
  expect(state.launchedIds).toEqual(["term-1"]);
  expect(state.focusedTerminalIds).toEqual(["term-1"]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "terminal:term-1",
  });

  // Switch away, close the panel, then click Terminal again: focuses the existing tab.
  useRightPanelStore.getState().open(threadRef, "whiteboard");
  useRightPanelStore.getState().close(threadRef);
  await page.getByRole("button", { name: "Terminal" }).click();
  expect(state.launchedIds).toEqual(["term-1"]);
  expect(state.focusedTerminalIds).toEqual(["term-1", "term-1"]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "terminal:term-1",
  });
});

it("omits Whiteboard and Tree when not offered and Terminal when permission is missing and no terminal exists", async () => {
  using fixture = setup({
    whiteboardOffered: false,
    treeChatOffered: false,
    canOperateTerminal: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByRole("button", { name: "Whiteboard" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Tree" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Terminal" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Taskboard" })).toBeVisible();

  // An already-open terminal tab remains focusable even without operate scope.
  useRightPanelStore.getState().openTerminal(threadRef, "existing-term");
  await expect.element(page.getByRole("button", { name: "Terminal" })).toBeVisible();
});

it("dismisses an open details popover when focusing an already-open right-panel tab", async () => {
  using fixture = setup({ whiteboardOffered: true, canOperateTerminal: true });
  useRightPanelStore.getState().open(threadRef, "whiteboard");
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  await using _screen = await render(<Panel fixture={fixture} />);

  await page.getByRole("button", { name: "Taskboard" }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "taskboard",
  });
  expect(
    selectThreadPanelOpen(
      useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
      threadRef,
      "popover",
    ),
  ).toBe(false);
});

it("renders file and safe web links from .t3/links.json below built-in shortcuts and ignores unsafe entries", async () => {
  using fixture = setup({
    linksFile: JSON.stringify({
      links: [
        { label: "Design doc", target: "docs/design.md" },
        { label: "App preview", target: "/port/3000/" },
        { label: "External docs", target: "https://example.com/docs" },
        { label: "Blocked XSS", target: "javascript:alert(1)" },
        { label: "Blocked Traversal", target: "../secret.txt" },
      ],
    }),
  });
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  await using _screen = await render(<Panel fixture={fixture} />);

  const fileButton = page.getByRole("button", { name: "Design doc" });
  const sameOriginLink = page.getByRole("link", { name: "App preview" });
  const externalLink = page.getByRole("link", { name: "External docs" });

  await expect.element(fileButton).toBeVisible();
  await expect.element(sameOriginLink).toHaveAttribute("href", "/port/3000/");
  await expect.element(sameOriginLink).toHaveAttribute("target", "_blank");
  await expect.element(sameOriginLink).toHaveAttribute("rel", "noopener noreferrer");
  await expect.element(externalLink).toHaveAttribute("href", "https://example.com/docs");
  await expect.element(externalLink).toHaveAttribute("target", "_blank");
  await expect.element(externalLink).toHaveAttribute("rel", "noopener noreferrer");
  await expect.element(page.getByText("Blocked XSS")).not.toBeInTheDocument();
  await expect.element(page.getByText("Blocked Traversal")).not.toBeInTheDocument();

  // Pinned links appear after Terminal in the Quick open section.
  const section = page.getByRole("region", { name: "Quick open" }).element();
  const labels = Array.from(section.querySelectorAll("button, a")).map((el) =>
    el.textContent?.trim(),
  );
  expect(labels.indexOf("Terminal")).toBeLessThan(labels.indexOf("Design doc"));
  expect(labels.indexOf("Design doc")).toBeLessThan(labels.indexOf("App preview"));

  // Clicking a file link opens FilePreviewPanel via rightPanelStore.openFile and closes popover.
  await fileButton.click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "file:docs/design.md",
  });
  expect(
    selectThreadPanelOpen(
      useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
      threadRef,
      "popover",
    ),
  ).toBe(false);

  // Clicking a web link dismisses the popover (prevent default navigation in test).
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  const stopNav = (event: Event) => event.preventDefault();
  sameOriginLink.element().addEventListener("click", stopNav);
  try {
    await sameOriginLink.click();
  } finally {
    sameOriginLink.element().removeEventListener("click", stopNav);
  }
  expect(
    selectThreadPanelOpen(
      useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
      threadRef,
      "popover",
    ),
  ).toBe(false);
});

it("adds, validates, and removes pinned links by writing .t3/links.json", async () => {
  using fixture = setup({ linksFile: null });
  await using _screen = await render(<Panel fixture={fixture} />);

  await page.getByRole("button", { name: "Add link" }).click();

  // Rejects unsafe schemes without writing.
  await page.getByRole("textbox", { name: "Path or URL" }).fill("javascript:alert(1)");
  await page.getByRole("button", { name: "Save" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Only file paths, /paths, or http(s) URLs are allowed.");
  expect(state.writeCalls).toHaveLength(0);

  // Saves a valid project file link with derived label when label is omitted.
  await page.getByRole("textbox", { name: "Path or URL" }).fill("./docs/guide.md");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.element(page.getByRole("button", { name: "guide.md" })).toBeVisible();
  expect(state.writeCalls).toHaveLength(1);
  expect(state.writeCalls[0]).toEqual({
    cwd: "/work/repo",
    relativePath: ".t3/links.json",
    contents: `${JSON.stringify({ links: [{ label: "guide.md", target: "docs/guide.md" }] }, null, 2)}\n`,
  });

  // Adds a second same-origin link with a custom label.
  await page.getByRole("button", { name: "Add link" }).click();
  await page.getByRole("textbox", { name: "Path or URL" }).fill("/port/5173/");
  await page.getByRole("textbox", { name: "Label" }).fill("Dev server");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.element(page.getByRole("link", { name: "Dev server" })).toBeVisible();

  // An entry that another program added after the last read stays.
  const agentEntry = { label: "Agent note", target: "notes/agent.md", icon: "robot" };
  const devServerEntry = { label: "Dev server", target: "/port/5173/" };
  state.linksFileDisk = JSON.stringify({
    links: [{ label: "guide.md", target: "docs/guide.md" }, devServerEntry, agentEntry],
  });
  const diskRevision = fileContentRevision(state.linksFileDisk);

  // Escape closes the inline add form cleanly.
  await page.getByRole("button", { name: "Add link" }).click();
  await expect.element(page.getByRole("textbox", { name: "Path or URL" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("textbox", { name: "Path or URL" })).not.toBeInTheDocument();

  // Removes the first link and persists the remaining link.
  await page.getByRole("button", { name: "Remove guide.md" }).click();
  await expect.element(page.getByRole("button", { name: "guide.md" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("link", { name: "Dev server" })).toBeVisible();
  expect(state.writeCalls.at(-1)).toEqual({
    cwd: "/work/repo",
    relativePath: ".t3/links.json",
    contents: `${JSON.stringify({ links: [devServerEntry, agentEntry] }, null, 2)}\n`,
    ifRevisions: [diskRevision],
  });
});

it("gates add and remove controls on AuthFilesystemWriteScope and handles invalid JSON safely", async () => {
  using readonlyFixture = setup({
    canWriteFiles: false,
    linksFile: JSON.stringify({ links: [{ label: "Spec", target: "docs/spec.md" }] }),
  });
  await using screen = await render(<Panel fixture={readonlyFixture} />);
  await expect.element(page.getByRole("button", { name: "Spec" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Add link" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Remove Spec" })).not.toBeInTheDocument();

  // Malformed .t3/links.json offers a recovery shortcut to open the file instead of overwriting it.
  state.canWriteFiles = true;
  state.linksFileDisk = "{broken";
  state.linksFileCached = "{broken";
  await screen.rerender(<Panel fixture={readonlyFixture} workspaceMutationId="rev-2" />);
  const fixButton = page.getByRole("button", { name: "Fix .t3/links.json" });
  await expect.element(fixButton).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Add link" })).not.toBeInTheDocument();

  await fixButton.click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "file:.t3/links.json",
  });
});

it("refreshes pinned links when an agent edits .t3/links.json and workspaceMutationId advances", async () => {
  using fixture = setup({ linksFile: null });
  await using screen = await render(<Panel fixture={fixture} workspaceMutationId="rev-1" />);
  await expect.element(page.getByRole("button", { name: "Agent note" })).not.toBeInTheDocument();

  state.linksFileDisk = JSON.stringify({
    links: [{ label: "Agent note", target: "notes/agent.md" }],
  });
  await screen.rerender(<Panel fixture={fixture} workspaceMutationId="rev-2" />);
  await expect.element(page.getByRole("button", { name: "Agent note" })).toBeVisible();
});

it("refreshes pinned links on window focus and clears them when .t3/links.json is deleted", async () => {
  using fixture = setup({ linksFile: null });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("button", { name: "External edit" })).not.toBeInTheDocument();

  state.linksFileDisk = JSON.stringify({
    links: [{ label: "External edit", target: "docs/external.md" }],
  });
  window.dispatchEvent(new Event("focus"));
  await expect.element(page.getByRole("button", { name: "External edit" })).toBeVisible();

  state.linksFileDisk = null;
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(page.getByRole("button", { name: "External edit" })).not.toBeInTheDocument();
});

it("renders Chinese controls when the active locale is zh", async () => {
  using fixture = setup({
    linksFile: JSON.stringify({ links: [{ label: "设计文档", target: "docs/design.md" }] }),
  });
  await using _screen = await render(<Panel fixture={fixture} />, { locale: "zh" });

  await expect.element(page.getByRole("button", { name: "移除 设计文档" })).toBeInTheDocument();
  await page.getByRole("button", { name: "添加链接" }).click();
  await expect.element(page.getByRole("textbox", { name: "路径或网址" })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "名称" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "保存" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "取消" })).toBeVisible();
});

it("opens added absolute host file paths in the right panel while keeping same-origin and http(s) URLs as external links", async () => {
  using fixture = setup({ linksFile: null });
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  await using _screen = await render(<Panel fixture={fixture} />);

  // External absolute host file path opens in the right panel as a file button, not a new browser window.
  await page.getByRole("button", { name: "Add link" }).click();
  await page.getByRole("textbox", { name: "Path or URL" }).fill("/home/user/notes.md");
  await page.getByRole("button", { name: "Save" }).click();

  const hostFileButton = page.getByRole("button", { name: "notes.md" });
  await expect.element(hostFileButton).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "/home/user/notes.md" }))
    .not.toBeInTheDocument();

  await hostFileButton.click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "file:/home/user/notes.md",
  });
  expect(
    selectThreadPanelOpen(
      useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
      threadRef,
      "popover",
    ),
  ).toBe(false);

  // Absolute path inside the current project cwd opens as a workspace-relative file in the right panel.
  await page.getByRole("button", { name: "Add link" }).click();
  await page.getByRole("textbox", { name: "Path or URL" }).fill("/work/repo/docs/design.md");
  await page.getByRole("button", { name: "Save" }).click();

  const projectFileButton = page.getByRole("button", { name: "design.md" });
  await expect.element(projectFileButton).toBeVisible();
  await projectFileButton.click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: "file:docs/design.md",
  });

  // Same-origin web paths (even with file-like extensions) and http(s) URLs continue opening in a new window.
  await page.getByRole("button", { name: "Add link" }).click();
  await page.getByRole("textbox", { name: "Path or URL" }).fill("/port/8080/index.html");
  await page.getByRole("textbox", { name: "Label" }).fill("Preview page");
  await page.getByRole("button", { name: "Save" }).click();

  const sameOriginLink = page.getByRole("link", { name: "Preview page" });
  await expect.element(sameOriginLink).toHaveAttribute("href", "/port/8080/index.html");
  await expect.element(sameOriginLink).toHaveAttribute("target", "_blank");
  await expect.element(sameOriginLink).toHaveAttribute("rel", "noopener noreferrer");

  await page.getByRole("button", { name: "Add link" }).click();
  await page.getByRole("textbox", { name: "Path or URL" }).fill("https://example.com/docs");
  await page.getByRole("textbox", { name: "Label" }).fill("External docs");
  await page.getByRole("button", { name: "Save" }).click();

  const externalLink = page.getByRole("link", { name: "External docs" });
  await expect.element(externalLink).toHaveAttribute("href", "https://example.com/docs");
  await expect.element(externalLink).toHaveAttribute("target", "_blank");
  await expect.element(externalLink).toHaveAttribute("rel", "noopener noreferrer");
});
