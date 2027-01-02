import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  INITIAL_NEW_TASK_FLOW_STATE,
  newTaskFlowKey,
  newTaskFlowStateAtom,
  pruneNewTaskFlowStates,
  readNewTaskFlowState,
  resolveRouteDraft,
  stampedEnvironmentProjectsLoading,
  updateNewTaskFlowState,
} from "./new-task-flow-state";
import { viewedThreadRouteEnvironmentId } from "./thread-route-state";
import {
  workspaceSelectionsIn,
  workspaceTabNavigationState,
} from "../layout/workspace/workspace-tab-navigation";

function draftRoute(key: string, draftId: string) {
  return { key, name: "Thread", params: { draft: { draftId } } };
}

describe("new task flow state", () => {
  it("keeps a covered draft route's flow while another draft route is pushed above it", () => {
    const routeA = draftRoute("route-a", "draft-a");
    const routeB = draftRoute("route-b", "draft-b");
    const flowA = newTaskFlowKey(routeA)!;
    const flowB = newTaskFlowKey(routeB)!;

    // The provider subscribes to A, writes its selection, then moves to B.
    const unmountA = appAtomRegistry.mount(newTaskFlowStateAtom(flowA));
    updateNewTaskFlowState(flowA, { projectKey: "env:project-a", draftKey: "draft-a" });
    unmountA();
    const unmountB = appAtomRegistry.mount(newTaskFlowStateAtom(flowB));
    pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }, routeA, routeB] });

    expect(readNewTaskFlowState(flowB)).toBe(INITIAL_NEW_TASK_FLOW_STATE);
    expect(appAtomRegistry.get(newTaskFlowStateAtom(flowA))).toMatchObject({
      projectKey: "env:project-a",
      draftKey: "draft-a",
    });

    // Popping B returns to A with its state intact.
    unmountB();
    pruneNewTaskFlowStates({ routes: [{ key: "home", name: "Home" }, routeA] });
    expect(readNewTaskFlowState(flowA).projectKey).toBe("env:project-a");
  });

  it("drops a flow when its route is popped or promoted to a live thread", () => {
    const routeA = draftRoute("route-a", "draft-a");
    const routeB = draftRoute("route-b", "draft-b");
    updateNewTaskFlowState(newTaskFlowKey(routeA)!, { projectKey: "env:project-a" });
    updateNewTaskFlowState(newTaskFlowKey(routeB)!, { projectKey: "env:project-b" });

    pruneNewTaskFlowStates({
      routes: [{ key: "route-a", name: "Thread", params: { environmentId: "env", threadId: "t" } }],
    });

    expect(readNewTaskFlowState(newTaskFlowKey(routeA)!)).toBe(INITIAL_NEW_TASK_FLOW_STATE);
    expect(readNewTaskFlowState(newTaskFlowKey(routeB)!)).toBe(INITIAL_NEW_TASK_FLOW_STATE);
  });
  it("keeps an unsent draft's flow across a round trip through another tab", () => {
    // A brand-new thread on iPad columns: its route carries no draftId, only the flow does.
    const route = { key: "route-new", name: "Thread", params: { draft: { requestId: "r1" } } };
    const flowKey = newTaskFlowKey(route)!;
    const chats = { routes: [{ key: "home", name: "Home" }, route] };
    const selections = workspaceSelectionsIn(chats.routes, {});
    updateNewTaskFlowState(flowKey, { projectKey: "env:project", draftKey: "new-task:draft-1" });
    pruneNewTaskFlowStates(chats);

    const columns = {
      columns: true,
      check: { thread: () => true, pullRequest: () => true, issue: () => true },
    };
    const usage = workspaceTabNavigationState(chats, "usage", selections, columns);
    pruneNewTaskFlowStates(usage);
    const back = workspaceTabNavigationState(usage, "threads", selections, columns);
    pruneNewTaskFlowStates(back);

    expect(back.routes.map((shown) => shown.key)).toContain("route-new");
    expect(readNewTaskFlowState(flowKey)).toMatchObject({
      projectKey: "env:project",
      draftKey: "new-task:draft-1",
    });
  });
});

describe("resolveRouteDraft", () => {
  const environmentId = EnvironmentId.make("env");
  const projectId = ProjectId.make("project");
  const stamp = { environmentId, projectId };
  const project = { environmentId, id: projectId };
  const base = {
    flow: INITIAL_NEW_TASK_FLOW_STATE,
    routeDraftId: "new-task:draft-1",
    draftsLoaded: true,
    stamp,
    projects: [project],
    stampedEnvironmentLoading: false,
  };

  it("binds the route's draft and its stamped project", () => {
    expect(resolveRouteDraft(base)).toEqual({
      kind: "open",
      flow: {
        ...INITIAL_NEW_TASK_FLOW_STATE,
        environmentId,
        projectKey: "env:project",
        draftKey: "new-task:draft-1",
      },
    });
  });

  it("waits for hydration, and for the stamped environment's projects", () => {
    expect(resolveRouteDraft({ ...base, draftsLoaded: false, stamp: undefined })).toEqual({
      kind: "pending",
    });
    // A draft this flow created is already in memory, so its project is checked before hydration.
    const created = { ...base, flow: { ...base.flow, draftKey: base.routeDraftId } };
    expect(resolveRouteDraft({ ...created, draftsLoaded: false }).kind).toBe("none");
    expect(resolveRouteDraft({ ...created, draftsLoaded: false, projects: [] }).kind).toBe(
      "pickProject",
    );
    expect(resolveRouteDraft({ ...base, projects: [], stampedEnvironmentLoading: true })).toEqual({
      kind: "pending",
    });
  });
});

describe("stampedEnvironmentProjectsLoading", () => {
  const settled = {
    connectionsReady: true,
    connectionState: "connected" as const,
    shellCacheRead: true,
    shellStatus: "live" as const,
    shellHasError: false,
  };

  it("waits while the environment is still delivering its first project list", () => {
    expect(stampedEnvironmentProjectsLoading({ ...settled, connectionsReady: false })).toBe(true);
    expect(stampedEnvironmentProjectsLoading({ ...settled, shellCacheRead: false })).toBe(true);
    expect(stampedEnvironmentProjectsLoading({ ...settled, connectionState: "connecting" })).toBe(
      true,
    );
    expect(stampedEnvironmentProjectsLoading({ ...settled, shellStatus: "synchronizing" })).toBe(
      true,
    );
  });

  it("settles once the list is live, or when nothing more will arrive", () => {
    expect(stampedEnvironmentProjectsLoading(settled)).toBe(false);
    expect(stampedEnvironmentProjectsLoading({ ...settled, connectionState: null })).toBe(false);
    expect(
      stampedEnvironmentProjectsLoading({
        ...settled,
        connectionState: "reconnecting",
        shellStatus: "synchronizing",
      }),
    ).toBe(false);
    expect(stampedEnvironmentProjectsLoading({ ...settled, shellHasError: true })).toBe(false);
  });
});

describe("viewedThreadRouteEnvironmentId", () => {
  const readDraft = (route: {
    readonly params?: { readonly draft?: { readonly environmentId?: unknown } };
  }) =>
    typeof route.params?.draft?.environmentId === "string"
      ? route.params.draft.environmentId
      : undefined;

  it("ignores non-thread routes that carry an environmentId, including environment settings", () => {
    for (const name of [
      "SettingsEnvironmentDetail",
      "SettingsEnvironmentRoute",
      "SettingsProvider",
      "PullRequest",
      "Issue",
      "WorkflowRun",
    ]) {
      expect(
        viewedThreadRouteEnvironmentId(
          { key: `${name}-1`, name, params: { environmentId: "env-1" } },
          readDraft,
        ),
      ).toBeUndefined();
    }
  });

  it("reports the environment for thread, linked thread, and draft routes", () => {
    expect(
      viewedThreadRouteEnvironmentId(
        { key: "t-1", name: "Thread", params: { environmentId: "env-1", threadId: "thread-1" } },
        readDraft,
      ),
    ).toBe("env-1");
    expect(
      viewedThreadRouteEnvironmentId(
        {
          key: "t-2",
          name: "ThreadTerminal",
          params: { environmentId: "env-1", threadId: "thread-1" },
        },
        readDraft,
      ),
    ).toBe("env-1");
    expect(
      viewedThreadRouteEnvironmentId(
        {
          key: "linked-1",
          name: "LinkedThread",
          params: { viaEnvironmentId: "env-via", environmentId: "env-2", threadId: "thread-1" },
        },
        readDraft,
      ),
    ).toBe("env-via");
    expect(
      viewedThreadRouteEnvironmentId(
        { key: "draft-1", name: "Thread", params: { draft: { environmentId: "env-draft" } } },
        readDraft,
      ),
    ).toBe("env-draft");
    expect(
      viewedThreadRouteEnvironmentId(
        { key: "files-1", name: "NewTaskFiles", params: { environmentId: "env-1" } },
        readDraft,
      ),
    ).toBe("env-1");
  });
});
