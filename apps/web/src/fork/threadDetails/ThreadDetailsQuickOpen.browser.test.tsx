import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  whiteboardOffered: true,
  canOperateTerminal: true,
  launchedIds: [] as string[],
  focusedTerminalIds: [] as string[],
}));

vi.mock(import("../whiteboard/role"), () => ({
  useBoardOfferedFor: () => state.whiteboardOffered,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.canOperateTerminal,
  readEnvironmentScope: () => state.canOperateTerminal,
}));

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
  canOperateTerminal?: boolean;
  threadDetailsItems?: Record<string, boolean>;
}) {
  state.whiteboardOffered = options?.whiteboardOffered ?? true;
  state.canOperateTerminal = options?.canOperateTerminal ?? true;
  state.launchedIds = [];
  state.focusedTerminalIds = [];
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

function Panel({ fixture }: { fixture: ReturnType<typeof setup> }) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        registerTimeline: noop,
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
        worktreePath="/work/repo"
        isServerThread
        activeProjectName="repo"
        activeProjectScripts={[]}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={[]}
        showOpenInPicker={false}
        openInShortcutEnabled={false}
        gitCwd="/work/repo"
        workspaceMutationId={null}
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

it("hides Add project script by default and shows Whiteboard, Taskboard, Terminal quick-open buttons", async () => {
  using fixture = setup({ whiteboardOffered: true, canOperateTerminal: true });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("button", { name: "Add project script" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Whiteboard" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Taskboard" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Terminal" })).toBeVisible();
});

it("opens Whiteboard, Taskboard, and Terminal in the right panel and focuses an existing Terminal without duplicating it", async () => {
  using fixture = setup({ whiteboardOffered: true, canOperateTerminal: true });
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

it("omits Whiteboard when not offered and Terminal when permission is missing and no terminal exists", async () => {
  using fixture = setup({ whiteboardOffered: false, canOperateTerminal: false });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByRole("button", { name: "Whiteboard" })).not.toBeInTheDocument();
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
