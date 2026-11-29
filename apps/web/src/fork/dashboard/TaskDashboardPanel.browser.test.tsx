import {
  AuthFilesystemReadScope,
  type DashboardTask,
  EnvironmentId,
  type TaskDashboardSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import ChatMarkdown from "../../components/ChatMarkdown";
import { hostRightPanel, selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { render } from "../../../test/render";
import { DashboardLinkScope, DashboardMarkdown } from "./dashboardMarkdown";
import { TaskDashboardBoard, TaskDashboardPanel } from "./TaskDashboardPanel";

const environmentId = EnvironmentId.make("task-dashboard-env");
const otherEnvironmentId = EnvironmentId.make("task-dashboard-other-env");
const threadRef = {
  environmentId,
  threadId: ThreadId.make("task-dashboard-thread"),
};

const sessionState = vi.hoisted(() => ({
  scopes: new Set<string>(["filesystem:read"]),
}));

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: (_envId, scope) => sessionState.scopes.has(scope),
    useEnvironmentScope: (_envId, scope) => sessionState.scopes.has(scope),
  };
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts");
  const configs = Atom.make(
    new Map([
      [
        EnvId.make("task-dashboard-env"),
        {
          environment: {
            capabilities: { taskDashboard: true },
          },
        } as never,
      ],
    ]),
  );
  return {
    ...actual,
    environmentServerConfigsAtom: configs as never,
  };
});

const makeTask = (
  overrides: Partial<DashboardTask> & Pick<DashboardTask, "id" | "title" | "state">,
): DashboardTask => ({
  projects: [],
  threadKey: null,
  status: null,
  ask: null,
  createdAt: "2026-11-29T01:00:00Z",
  updatedAt: "2026-11-29T02:00:00Z",
  body: "",
  ...overrides,
});

const selectTextIn = (element: HTMLElement, needle: string) => {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const start = node.textContent?.indexOf(needle) ?? -1;
    if (start < 0) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + needle.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }
  throw new Error(`Text ${JSON.stringify(needle)} not found`);
};

function withTestScopes(scopes: ReadonlyArray<string>): Disposable {
  const previous = sessionState.scopes;
  sessionState.scopes = new Set(scopes);
  return {
    [Symbol.dispose]() {
      sessionState.scopes = previous;
    },
  };
}

describe("TaskDashboardBoard", () => {
  it("shows a setup note when the server has no task folder configured", async () => {
    await using screen = await render(
      <TaskDashboardBoard
        threadRef={threadRef}
        dashboard={{ configured: false, tasks: [] }}
        onCite={() => true}
      />,
    );
    expect(screen.container.textContent).toContain("No tasks folder configured");
    expect(screen.container.textContent).toContain("T3CODE_TASK_BOARD_DIR");
    expect(screen.container.textContent).toContain("t-<n>.md");
  });

  it("groups tasks by priority, shows titles only until expanded, previews ask/status on hover, and caps Done at 10 collapsed by default", async () => {
    const doneTasks: DashboardTask[] = Array.from({ length: 12 }, (_, index) =>
      makeTask({
        id: `t-${index + 10}`,
        title: `Done task ${index + 1}`,
        state: "done",
        projects: index % 2 === 0 ? ["web"] : ["server"],
        updatedAt: `2026-11-29T03:${String(59 - index).padStart(2, "0")}:00Z`,
      }),
    );
    const snapshot: TaskDashboardSnapshot = {
      configured: true,
      tasks: [
        makeTask({
          id: "t-1",
          title: "Approve database rollout",
          state: "blocked",
          projects: ["server"],
          ask: "Confirm downtime window for migration",
          body: "See `/workspace/src/migrate.ts` and `src/relative.ts` for the steps.",
        }),
        makeTask({
          id: "t-2",
          title: "Refactor task board",
          state: "in_progress",
          projects: ["web"],
          status: "Implementing hover preview and project filter",
          body: "Full redesign notes.",
        }),
        makeTask({
          id: "t-3",
          title: "Audit mobile spacing",
          state: "todo",
          projects: ["web"],
        }),
        ...doneTasks,
      ],
    };

    await using screen = await render(
      <DashboardLinkScope value={{ threadRef, cwd: undefined }}>
        <TaskDashboardBoard threadRef={threadRef} dashboard={snapshot} onCite={() => true} />
      </DashboardLinkScope>,
    );

    const sections = [...screen.container.querySelectorAll<HTMLElement>("[data-state-section]")];
    expect(sections.map((section) => section.dataset.stateSection)).toEqual([
      "blocked",
      "in_progress",
      "todo",
      "done",
    ]);

    // Collapsed task rows display only titles — no ask/status/body inline before clicking.
    expect(screen.container.textContent).toContain("Approve database rollout");
    expect(screen.container.textContent).toContain("Refactor task board");
    expect(screen.container.textContent).toContain("Audit mobile spacing");
    expect(screen.container.textContent).not.toContain("Confirm downtime window for migration");
    expect(screen.container.textContent).not.toContain(
      "Implementing hover preview and project filter",
    );
    expect(screen.container.textContent).not.toContain("Full redesign notes.");

    // Done is collapsed by default and caps at 10 of 12.
    expect(screen.container.textContent).not.toContain("Done task 1");
    expect(sections[3]?.textContent).toContain("10 / 12");
    await page.getByRole("button", { name: /Done/ }).click();
    expect(screen.container.textContent).toContain("Done task 1");
    expect(screen.container.textContent).toContain("Done task 10");
    expect(screen.container.textContent).not.toContain("Done task 11");

    // Hovering a blocked task shows its ask; hovering an in-progress task shows its status.
    await userEvent.hover(page.getByRole("button", { name: "Approve database rollout" }));
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Confirm downtime window for migration"),
    );
    await userEvent.hover(page.getByRole("button", { name: "Refactor task board" }));
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Implementing hover preview and project filter"),
    );

    // Toggling a task expands its details inline without remounting the button or dropping
    // keyboard focus; absolute paths render as file chips while relative paths stay inline code.
    const rolloutButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-task-id="t-1"] > button',
    )!;
    rolloutButton.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(rolloutButton);
    expect(screen.container.textContent).toContain("Confirm downtime window for migration");
    const fileChips = [
      ...screen.container.querySelectorAll<HTMLAnchorElement>("a.chat-markdown-file-link"),
    ];
    expect(fileChips).toHaveLength(1);
    expect(fileChips[0]?.textContent).toContain("migrate.ts");
    const inlineCodes = [...screen.container.querySelectorAll("code")].map((el) => el.textContent);
    expect(inlineCodes).toContain("src/relative.ts");

    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(rolloutButton);
    expect(screen.container.textContent).not.toContain("Confirm downtime window for migration");
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(rolloutButton);

    // Filtering by project narrows all sections and clears on second click or All.
    const filterGroup = page.getByRole("group", { name: "Filter tasks by project" });
    await filterGroup.getByRole("button", { name: "web", exact: true }).click();
    expect(screen.container.textContent).not.toContain("Approve database rollout");
    expect(screen.container.textContent).toContain("Refactor task board");
    expect(screen.container.textContent).toContain("Audit mobile spacing");
    expect(sections[3]?.textContent).toContain("6");

    await filterGroup.getByRole("button", { name: "All", exact: true }).click();
    expect(screen.container.textContent).toContain("Approve database rollout");
  });

  it("lets the user cite selected text inside an expanded task", async () => {
    const onCite = vi.fn(() => true);
    const snapshot: TaskDashboardSnapshot = {
      configured: true,
      tasks: [
        makeTask({
          id: "t-5",
          title: "Pick deployment strategy",
          state: "blocked",
          ask: "Blue-green or rolling deploy?",
          body: "Compare rollback latency.",
        }),
      ],
    };

    await using screen = await render(
      <TaskDashboardBoard
        threadRef={threadRef}
        dashboard={snapshot}
        initialExpandedIds={["t-5"]}
        onCite={onCite}
      />,
    );

    const source = screen.container.querySelector<HTMLElement>(
      '[data-assistant-citation-source="dashboard-task-t-5"]',
    )!;
    selectTextIn(source, "Blue-green");
    const citeButton = page.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(citeButton).toBeVisible();
    await userEvent.click(citeButton);

    expect(onCite).toHaveBeenCalledWith(
      expect.objectContaining({
        ...threadRef,
        messageId: "dashboard-task-t-5",
        text: "Blue-green",
      }),
      expect.anything(),
    );
  });

  it("opens the Dashboard from standalone and same-environment hosted links, and blocks cross-environment or unscoped sessions", async () => {
    useRightPanelStore.setState(useRightPanelStore.getInitialState());
    using _scopes = withTestScopes([AuthFilesystemReadScope]);
    const sameEnvGuest = {
      environmentId,
      threadId: ThreadId.make("same-env-guest"),
    };
    const crossEnvHost = {
      environmentId: otherEnvironmentId,
      threadId: ThreadId.make("cross-env-host"),
    };
    const crossEnvGuest = {
      environmentId,
      threadId: ThreadId.make("cross-env-guest"),
    };
    const releaseSameEnv = hostRightPanel(sameEnvGuest, threadRef);
    const releaseCrossEnv = hostRightPanel(crossEnvGuest, crossEnvHost);

    try {
      await using _screen = await render(
        <>
          <ChatMarkdown
            cwd={undefined}
            threadRef={sameEnvGuest}
            text="Open [Same-env Dashboard](t3-dashboard:)."
          />
          <ChatMarkdown
            cwd={undefined}
            threadRef={crossEnvGuest}
            text="Open [Cross-env Dashboard](t3-dashboard:)."
          />
          <DashboardLinkScope value={{ threadRef, cwd: undefined }}>
            <DashboardMarkdown text="Already on [Dashboard](t3-dashboard:)." />
          </DashboardLinkScope>
        </>,
      );

      // Missing filesystem:read scope blocks opening the Dashboard.
      sessionState.scopes = new Set();
      await userEvent.click(page.getByRole("button", { name: /Same-env Dashboard/ }));
      expect(
        selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef),
      ).toBeNull();

      // With filesystem:read granted, a same-environment hosted thread opens in its host panel.
      sessionState.scopes = new Set([AuthFilesystemReadScope]);
      await userEvent.click(page.getByRole("button", { name: /Same-env Dashboard/ }));
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef)).toBe(
        "dashboard",
      );

      // A hosted thread targeting another environment does not open the host's Dashboard.
      await userEvent.click(page.getByRole("button", { name: /Cross-env Dashboard/ }));
      expect(
        selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, crossEnvHost),
      ).toBeNull();
    } finally {
      releaseSameEnv();
      releaseCrossEnv();
    }
  });

  it("gates TaskDashboardPanel when filesystem:read scope is missing", async () => {
    using _scopes = withTestScopes([]);
    await using screen = await render(
      <TaskDashboardPanel threadRef={threadRef} onCite={() => true} />,
    );
    expect(screen.container.textContent).toContain("filesystem read access");
  });
});
