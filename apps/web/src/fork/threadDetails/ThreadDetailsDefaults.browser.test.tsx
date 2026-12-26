import { type AuthSessionState, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("env-defaults");
const GiB = 1024 ** 3;

const state = vi.hoisted(() => ({
  presentationsAtom: Symbol("presentationsAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
  sample: {
    sampledAt: 1,
    cpuUtilization: 0.37,
    cpuCount: 8,
    totalMemoryBytes: 16 * 1024 ** 3,
    availableMemoryBytes: 8 * 1024 ** 3,
  } as HostResourcesSnapshot,
  pullRequests: [
    {
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: 27513,
      url: "https://github.com/pingdotgg/t3code/pull/27513",
      source: "manual",
      linkedAt: "2026-10-30T00:00:00.000Z",
      snapshot: null,
      stack: null,
    },
  ] as ThreadPullRequestLink[],
}));

vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: state.presentationsAtom as never,
    },
  };
});

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const configAtom = Atom.make({
    scratchWorkspaceRoot: "/home/user/.t3/scratch",
    environment: { capabilities: { pullRequests: true } },
    settings: {},
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => configAtom) as never,
      liveHostResources: (() => state.resourcesAtom) as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, select?: (value: unknown) => unknown) => {
      if (atom === state.resourcesAtom) {
        return { _tag: "Success", value: state.sample, waiting: false };
      }
      if (atom === state.presentationsAtom) {
        const presentations = new Map([
          [
            environmentId,
            {
              connection: { phase: "connected" },
              entry: {
                target: {
                  _tag: "PrimaryConnectionTarget",
                  label: "Local",
                  httpBaseUrl: "http://localhost:3773",
                },
                alternateRoutes: [],
              },
            },
          ],
        ]);
        return select ? select(presentations) : presentations;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    }) as typeof actual.useAtomValue,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const { createThreadDetailsEntitiesMock } = await import("./threadDetailsEntitiesMock");
  return createThreadDetailsEntitiesMock(await importOriginal(), {
    environmentId: "env-defaults",
    threadId: "thread-defaults",
    projectId: "proj-defaults",
    projectName: "plain",
    worktreePath: "/work/plain",
    getPullRequests: () => state.pullRequests,
  });
});

vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});

vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => notARepo) as never,
    },
  };
});

import { render } from "../../../test/render";
import { ThreadDetailsItemsMenuItems } from "../../components/chat/ThreadDetailsItemsMenu";
import { Menu, MenuPopup } from "../../components/ui/menu";
import { getClientSettings } from "../../hooks/useSettings";
import { createThreadDetailsFixture, ThreadDetailsPanelHarness } from "./threadDetailsTestHarness";

const threadRef: ScopedThreadRef = {
  environmentId,
  threadId: ThreadId.make("thread-defaults"),
};

function setup(threadDetailsItems?: Record<string, boolean>) {
  state.sample = {
    sampledAt: 1,
    cpuUtilization: 0.37,
    cpuCount: 8,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 8 * GiB,
  } as HostResourcesSnapshot;
  return createThreadDetailsFixture(threadDetailsItems ? { threadDetailsItems } : undefined);
}

function Panel({ fixture }: { fixture: ReturnType<typeof setup> }) {
  return (
    <ThreadDetailsPanelHarness
      fixture={fixture}
      threadRef={threadRef}
      projectId={ProjectId.make("proj-defaults")}
      activeProjectName="plain"
      gitCwd="/work/plain"
    />
  );
}

it("shows Machine load and hides Branch and Git actions by default in ThreadDetailsPanel", async () => {
  using fixture = setup();
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByText("37%")).toBeVisible();
  await expect.element(page.getByText("#27513")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("honors explicit user overrides for branch, gitActions, and machineLoad", async () => {
  using fixture = setup({ branch: true, gitActions: true, machineLoad: false });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByText("37%")).not.toBeInTheDocument();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("keeps ThreadDetailsItemsMenuItems overrides and Reset to default consistent with fork defaults", async () => {
  using _fixture = setup();
  await using _screen = await render(
    <Menu open>
      <MenuPopup>
        <ThreadDetailsItemsMenuItems />
      </MenuPopup>
    </Menu>,
  );

  const branchItem = page.getByRole("menuitemcheckbox", { name: "Branch and pull request" });
  const gitActionsItem = page.getByRole("menuitemcheckbox", { name: "Git actions" });
  const changesItem = page.getByRole("menuitemcheckbox", { name: "Changes" });
  const machineLoadItem = page.getByRole("menuitemcheckbox", { name: "Machine load" });
  const resetItem = page.getByRole("menuitem", { name: "Reset to default" });

  await expect.element(branchItem).toHaveAttribute("aria-checked", "false");
  await expect.element(gitActionsItem).toHaveAttribute("aria-checked", "false");
  await expect.element(changesItem).toHaveAttribute("aria-checked", "false");
  await expect.element(machineLoadItem).toHaveAttribute("aria-checked", "true");
  await expect.element(resetItem).toHaveAttribute("aria-disabled", "true");

  await branchItem.click();
  await machineLoadItem.click();
  expect(getClientSettings().threadDetailsItems).toEqual({ branch: true, machineLoad: false });
  await expect.element(branchItem).toHaveAttribute("aria-checked", "true");
  await expect.element(machineLoadItem).toHaveAttribute("aria-checked", "false");
  await expect.element(resetItem).not.toHaveAttribute("aria-disabled", "true");

  await resetItem.click();
  expect(getClientSettings().threadDetailsItems).toEqual({});
  await expect.element(branchItem).toHaveAttribute("aria-checked", "false");
  await expect.element(machineLoadItem).toHaveAttribute("aria-checked", "true");
  await expect.element(resetItem).toHaveAttribute("aria-disabled", "true");
});
